import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import * as schema from "../src/lib/db/schema.ts";
import { seedDevelopmentData } from "../src/lib/db/seed.ts";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { startCheck } from "../scripts/check-production-env.mjs";
import { loader } from "./support/source-loader.mjs";
function mode(t, value) {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = value;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
}

function database(t) {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  sqlite.pragma("foreign_keys=ON");
  t.after(() => sqlite.close());
  return drizzle(sqlite, { schema });
}

function proxyKit() {
  const { proxy } = loader({
    "next/server": {
      NextResponse: {
        redirect: url => ({ location: String(url) }),
        next: options => {
          const written = [];
          return {
            next: true,
            forwarded: options?.request?.headers,
            cookies: { set: (...args) => written.push(args) },
            written,
          };
        },
      },
    },
  })("src/proxy.ts");
  return (pathname, cookies = {}, method = "GET", headers = {}) => {
    const url = new URL(pathname, "https://office.example.com");
    return proxy({
      url: url.href, nextUrl: url, method, headers: new Headers(headers),
      cookies: { get: name => cookies[name] ? { value: cookies[name] } : undefined },
    });
  };
}

// Value: protects=signed-in visitors retain safe destinations handed off by legacy bookmarks;
// fails_when=login discards a valid destination or follows an external redirect;
// why_new=the compatibility route now passes through login for signed-in users;
// seam=none; no_claim=database session validity (auth status is stubbed)
test("already-authenticated sign-in keeps safe return paths and rejects external destinations", async () => {
    for (const [destination, expected] of [
        ["/workspace/team/user-settings/profile?from=bookmark", "/workspace/team/user-settings/profile?from=bookmark"],
        ["//outside.example", "/"],
        ["https://outside.example", "/"],
        [null, "/"],
    ]) {
        const effects = [];
        const navigated = [];
        const { default: LoginPage } = loader({
            react: { ...React, useState: value => [value, () => {}], useEffect: effect => effects.push(effect) },
            "next/navigation": {
                useSearchParams: () => new URLSearchParams(destination === null ? {} : { redirect: destination }),
                useRouter: () => ({ replace: path => navigated.push(path) }),
            },
            "@/actions/auth": { checkAuthStatus: async () => ({ authenticated: true }) },
        })("src/app/login/page.tsx");
        const content = LoginPage().props.children;
        content.type(content.props);
        effects[0]();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(navigated, [expected], String(destination));
    }
});

// Added by /ship test coverage audit.
// Value: protects=an unauthenticated invite page sends visitors directly to sign-in with their invite;
// fails_when=the retired gate intercepts the invite before session routing;
// why_new=proxy tests admit the route but do not execute the invite page;
// seam=none; no_claim=browser navigation or authenticated invite acceptance (session and database are stubbed)
test("the invite page sends signed-out visitors directly to login without a site password", async (t) => {
    mode(t, "production");
    const previous = process.env.GATE_PASSWORD;
    process.env.GATE_PASSWORD = "leftover-upgrade-password";
    t.after(() => {
        if (previous === undefined) delete process.env.GATE_PASSWORD;
        else process.env.GATE_PASSWORD = previous;
    });
    const { default: page } = loader({
        "@/lib/auth": { getCurrentUser: async () => null },
        "@/lib/db": { db: { select: () => { throw new Error("must authenticate before reading an invite"); } } },
        "@/lib/access": {},
        "./join-form": {},
        "@/components/ui/button": {},
        "@/components/auth-shell": {},
        "next/headers": { cookies: async () => ({ get: () => undefined }) },
        "next/navigation": { redirect: destination => { throw Object.assign(new Error("redirect"), { destination }); } },
    })("src/app/join/[inviteCode]/page.tsx");
    for (const inviteCode of ["team-code", "expired-code"]) {
        await assert.rejects(page({ params: Promise.resolve({ inviteCode }) }), error => {
            assert.equal(error.destination, `/login?redirect=/join/${inviteCode}`);
            return true;
        });
    }
});

// Value: protects=removing the password does not remove session protection, lose deep links or admit lookalikes;
// fails_when=the old gate remains, a query is lost or a public-route prefix admits a private path;
// why_new=site-gate removal; seam=NextResponse only; no_claim=database session validation in pages/actions
test("production pages use sessions without a shared password and preserve return queries", async (t) => {
    mode(t, "production");
    const request = proxyKit();
    for (const path of ["/login", "/auth/verify", "/join/code", "/gate"]) {
        assert.equal((await request(path)).next, true, path);
    }
    for (const path of ["/workspace/team?view=chat", "/chat/x.y", "/login-lookalike", "/joinery", "/auth/verify-extra"]) {
        const result = await request(path);
        const url = new URL(result.location);
        assert.equal(url.pathname, "/login", path);
        assert.equal(url.searchParams.get("redirect"), path, path);
    }
    assert.equal((await request("/workspace/team", { session: "session-hint" })).next, true);
    assert.equal(new URL((await request("/admin", { site_gate: "old-cookie" })).location).pathname, "/login", "a retired gate cookie is no session");
});
// Value: protects=static assets and server themes retain their existing auth-safe behavior;
// fails_when=gate removal turns the proxy into a bypass or starts writing workspace cookies on actions;
// why_new=proxy branch removed; seam=NextResponse only; no_claim=the final page's membership lookup
test("proxy still protects dotted dynamic paths and sanitizes theme headers", async (t) => {
    mode(t, "production");
    const request = proxyKit();
    for (const asset of ["/sw.js", "/manifest.webmanifest", "/icon-192.png", "/room-extensions/stopwatch.svg"]) {
        assert.equal((await request(asset)).next, true, asset);
    }
    const login = await request("/login", {}, "GET", { "x-workspace-slug": "forged" });
    assert.equal(login.forwarded.get("x-workspace-slug"), null);
    const page = await request("/workspace/team", { session: "hint" });
    assert.equal(page.forwarded.get("x-workspace-slug"), "team");
    assert.equal(page.written.length, 1);
    const action = await request("/workspace/team", { session: "hint" }, "POST");
    assert.equal(action.written.length, 0);
});
// Value: protects=old bookmarks keep safe local destinations without reintroducing gate/login loops;
// fails_when=the old password page renders or an external destination is forwarded;
// why_new=one-release compatibility redirect; seam=Next redirect; no_claim=browser history behavior
test("legacy gate links redirect to sign-in with only a safe local next destination", async () => {
    const { default: page } = loader({ "next/navigation": { redirect: destination => { throw Object.assign(new Error("redirect"), { destination }); } } })("src/app/gate/page.tsx");
    for (const [next, expected] of [["/join/code?source=mail", "/join/code?source=mail"], ["/workspace/team/chat#last", "/workspace/team/chat#last"], [undefined, null], ["//outside.example", null], ["https://outside.example", null], ["/gate?next=/", null], ["/login?redirect=/gate", null], [["/join/a", "/join/b"], null]]) {
        let destination;
        try {
            await page({ searchParams: Promise.resolve({ next }) });
        }
        catch (error) {
            destination = error.destination;
        }
        assert.ok(destination, "the compatibility page must redirect");
        const url = new URL(destination, "https://office.example.com");
        assert.equal(url.pathname, "/login");
        assert.equal(url.searchParams.get("redirect"), expected, JSON.stringify(next));
    }
});
// Value: protects=the retired credential cannot block an upgrade or leak its value through diagnostics;
// fails_when=leftover/example GATE_PASSWORD is refused or silently accepted; why_new=compatibility notice;
// seam=none; no_claim=other production configuration requirements
const env = { INSTANCE_ADMINS: "admin@company.io", LIVEKIT_API_KEY: "production-key", LIVEKIT_API_SECRET: "production-secret-long-enough-to-be-safe",
  APP_URL: "https://office.company.io", LIVEKIT_URL: "wss://livekit.company.io" };
test("a leftover gate password is ignored with a value-free start notice", () => {
    for (const password of ["old-private-value", "replace-with-a-long-random-passphrase", "huddlecafe-dev"]) {
        const lines = [];
        assert.equal(startCheck({ ...env, GATE_PASSWORD: password }, line => lines.push(line)), true);
        assert.equal(lines.filter(line => line.startsWith("notice[GATE_PASSWORD_IGNORED]:")).length, 1);
        assert.ok(lines.every(line => !line.includes(password)));
    }
    const lines = [];
    assert.equal(startCheck(env, line => lines.push(line)), true);
    assert.equal(lines.length, 0);
});
test("Compose configuration checking also ignores the retired password and prints its notice", () => {
    const result = spawnSync(process.execPath, ["scripts/check-production-env.mjs"], { input: JSON.stringify({ services: { app: { environment: { ...env, GATE_PASSWORD: "replace-with-old-secret" } } } }), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /notice\[GATE_PASSWORD_IGNORED\]/);
    assert.doesNotMatch(result.stderr, /replace-with-old-secret/);
});
// Value: protects=fresh development has a usable instance admin and open local signup without changing production;
// fails_when=Admin gets no grant or local defaults remain closed; why_new=seed contract after gate removal;
// seam=none; no_claim=SMTP delivery
test("fresh development seed grants Admin instance administration", t => {
    mode(t, "development");
    const db = database(t);
    seedDevelopmentData(db);
    const user = id => db.select().from(schema.users).where(eq(schema.users.id, id)).get();
    assert.equal(user("dev-admin").instanceAdminSource, "granted");
    assert.equal(user("dev-alex").instanceAdminSource, null);
});
test("fresh development seeds open signup and creation, then preserve explicit local policy edits", t => {
    mode(t, "development");
    const db = database(t);
    seedDevelopmentData(db);
    const settings = () => db.select().from(schema.instanceSettings).get();
    assert.equal(settings().signupPolicy, "open");
    assert.equal(settings().workspaceCreation, "everyone");
    db.update(schema.instanceSettings).set({ signupPolicy: "invite_only", workspaceCreation: "admins" }).run();
    seedDevelopmentData(db);
    assert.equal(settings().signupPolicy, "invite_only");
    assert.equal(settings().workspaceCreation, "admins");
});
// Value: protects=every actual static file remains available without a session, while dotted dynamic routes
// still traverse authentication; fails_when=a public asset is missing from the explicit list or matcher skips dots;
// why_new=moved from retired gate tests, preserving session-routing coverage; seam=Next matcher helper; no_claim=page auth
test("all shipped static files are public while dotted dynamic paths still match the proxy", async (t) => {
    mode(t, "production");
    const request = proxyKit();
    const walk = (dir, prefix) => readdirSync(dir, { withFileTypes: true }).filter(e => !e.name.startsWith('.')).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name), `${prefix}${e.name}/`) : [prefix + e.name]);
    for (const file of [...walk('public', '/'), '/favicon.ico', '/apple-icon.png', '/manifest.webmanifest', '/apple-icon.png?hash=1'])
        assert.equal((await request(file)).next, true, file);
    for (const file of ['/workspace/x/sw.js', '/room-extensions/../chat/x.svg', '/room-extensions/a/b.svg', '/icon-192.png.json', '/chat/x.y'])
        assert.equal(new URL((await request(file)).location).pathname, '/login', file);
    const require = createRequire(import.meta.url);
    const { unstable_doesMiddlewareMatch } = require('next/experimental/testing/server');
    const { config } = loader({})('src/proxy.ts');
    for (const url of ['/chat/x.y', '/workspace/a.b', '/workspace/s/office/a.b', '/apix', '/sw.js', '/manifest.webmanifest'])
        assert.equal(unstable_doesMiddlewareMatch({ config, url }), true, url);
    for (const url of ['/_next/static/media/model.wasm', '/_next/static/chunks/app.js', '/_next/image?url=x', '/api/health', '/api'])
        assert.equal(unstable_doesMiddlewareMatch({ config, url }), false, url);
});
// Value: protects=seeding an already-configured development database preserves its chosen signup controls;
// fails_when=adding the demo workspace resets an operator's policy; why_new=seed initialization changes;
// seam=none; no_claim=production seeding (refused separately)
test("adding development seed data preserves an existing install's policy", t => {
    mode(t, "development");
    const db = database(t);
    db.insert(schema.users).values({ id: "existing", email: "existing@company.io", name: "Existing" }).run();
    db.update(schema.instanceSettings).set({ signupPolicy: "domains", allowedDomains: "company.io", workspaceCreation: "admins" }).run();
    seedDevelopmentData(db);
    const row = db.select().from(schema.instanceSettings).get();
    assert.equal(row.signupPolicy, "domains");
    assert.equal(row.allowedDomains, "company.io");
    assert.equal(row.workspaceCreation, "admins");
});
