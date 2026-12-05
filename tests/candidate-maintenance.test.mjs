import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { healthDetail } from "../scripts/health-detail.mjs";
import { createLoginLink, LINK_VALID_MS, LoginLinkError } from "../scripts/login-link.mjs";
import { loader } from "./support/source-loader.mjs";

const root = process.cwd();
const NOW = new Date(Date.UTC(2026, 10, 24, 12, 0, 0));

function migratedFile(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-candidate-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dbPath = path.join(directory, "huddlecafe.db");
  const sqlite = new Database(dbPath);
  applyMigrations(sqlite, path.resolve("drizzle"));
  sqlite.close();
  return dbPath;
}

// Value: protects=a candidate (HUDDLECAFE_CANDIDATE=1) starts neither the mail sender nor the workers that change
// data on their own: queued mail waits in the outbox for the version that is kept (the promoted one, or the old one
// after a rollback, whose restored database still holds it), so nothing is sent twice and a rolled-back candidate
// changed nothing; fails_when=the sender or a worker starts in candidate mode, or not outside it; why_new=update's
// candidate step, and the plan's decision that a candidate holds all mail; seam=stubbed workers; no_claim=Next.js
// calling register (the real-Docker job checks Mailpit receives nothing from a rolled-back candidate)
test("a candidate runs no mail sender and none of the data-changing workers", async (t) => {
  const started = [];
  const policies = [];
  const refusalDigestPolicy = () => {};
  const { register } = loader({
    "@/lib/db": { db: {} },
    "@/lib/mail/outbox": { startMailSender: (_store, _send, policy) => { started.push("mail"); policies.push(policy); } },
    "@/lib/mail/refusal-digest": { refusalDigestPolicy, startRefusalDigestWorker: () => started.push("digest") },
    "@/lib/email": { smtpTransport: async () => {} },
    "@/lib/livekit/eviction": { startCallAccessSweep: () => started.push("sweep") },
    "@/lib/livekit/workspace-effects": { startDeletedRoomRecovery: () => started.push("recovery") },
  })("src/instrumentation.ts");
  const saved = { runtime: process.env.NEXT_RUNTIME, candidate: process.env.HUDDLECAFE_CANDIDATE };
  t.after(() => {
    for (const [name, value] of [["NEXT_RUNTIME", saved.runtime], ["HUDDLECAFE_CANDIDATE", saved.candidate]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  t.mock.method(console, "log", () => {});
  process.env.NEXT_RUNTIME = "nodejs";
  process.env.HUDDLECAFE_CANDIDATE = "1";
  await register();
  assert.deepEqual(started, [], "a candidate sends no mail: queued mail waits for the version that is kept");
  started.length = 0;
  for (const value of ["", "0", "true"]) {
    process.env.HUDDLECAFE_CANDIDATE = value;
    await register();
    assert.deepEqual(started.sort(), ["digest", "mail", "recovery", "sweep"], `HUDDLECAFE_CANDIDATE=${JSON.stringify(value)} is not a candidate`);
    assert.equal(policies.pop(), refusalDigestPolicy);
    started.length = 0;
  }
});

// Value: protects=the operator and the CLI can read why the install is degraded, which /api/health leaves out,
// with the same rule the route applies; fails_when=the script and the route disagree, or a missing row reads as
// healthy; why_new=update reads the degraded reason; seam=a migrated database file; no_claim=the route's HTTP layer
test("health-detail names the degraded reason the public health answer leaves out", (t) => {
  const dbPath = migratedFile(t);
  assert.deepEqual(healthDetail(dbPath), { status: "ok" }, "the migrations seed the settings row");
  const sqlite = new Database(dbPath);
  sqlite.prepare("UPDATE instance_settings SET recreated_at = 1795000000").run();
  assert.equal(healthDetail(dbPath).reason, "INSTANCE_SETTINGS_RECREATED");
  assert.match(healthDetail(dbPath).fix, /Instance settings page/);
  sqlite.prepare("DELETE FROM instance_settings").run();
  assert.equal(healthDetail(dbPath).reason, "INSTANCE_SETTINGS_MISSING");
  sqlite.close();

  const run = (env) => spawnSync(process.execPath, [path.join(root, "scripts/health-detail.mjs")], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  const degraded = run({ DATABASE_PATH: dbPath });
  assert.equal(degraded.status, 0, degraded.stderr);
  assert.equal(JSON.parse(degraded.stdout).reason, "INSTANCE_SETTINGS_MISSING");
  // Found in review: a candidate flag left on after an update is visible.
  assert.equal(JSON.parse(run({ DATABASE_PATH: dbPath, HUDDLECAFE_CANDIDATE: "1" }).stdout).candidate, true);
  assert.equal(JSON.parse(degraded.stdout).candidate, undefined);
  assert.doesNotMatch(readFileSync(path.join(root, "src/app/api/health/route.ts"), "utf8"), /candidate/, "not on the public answer");
  const missing = run({ DATABASE_PATH: path.join(path.dirname(dbPath), "nothing.db") });
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).status, "unreadable");
  // The route reads its reason from the same module.
  assert.match(readFileSync(path.join(root, "src/app/api/health/route.ts"), "utf8"), /const reason = degradedReason\(settings\);/);
});

function redeemer(dbPath) {
  const schema = loader({})("src/lib/db/schema.ts");
  const redeem = loader({ "@/lib/db/schema": schema })("src/lib/auth/redeem.ts");
  const sqlite = new Database(dbPath);
  const db = drizzle(sqlite, { schema });
  return { run: (url, now, env) => redeem.redeemMagicLink(db, new URL(url).searchParams.get("token"), now, env), sqlite, schema };
}

// Value: protects=the login link signs an instance admin in once, through the same redemption as an emailed
// link: it expires after 15 minutes, creates a missing admin account once, refuses a deactivated admin, and
// only names INSTANCE_ADMINS addresses; fails_when=the link can be replayed, outlives its window, bypasses
// deactivation, or works for another address; why_new=login-link; seam=a migrated database file and the real
// redemption; no_claim=the /auth/verify page and its session cookie
test("a login link signs an instance admin in once, within 15 minutes", (t) => {
  const dbPath = migratedFile(t);
  const env = { INSTANCE_ADMINS: "ops@acme.io, second@acme.io", APP_URL: "https://office.acme.io/", DATABASE_PATH: dbPath };
  const { run, sqlite } = redeemer(dbPath);
  t.after(() => sqlite.close());
  const redeemEnv = { INSTANCE_ADMINS: env.INSTANCE_ADMINS };

  const first = createLoginLink({ env, now: NOW });
  assert.equal(first.email, "ops@acme.io", "the first admin when no address is given");
  assert.match(first.url, /^https:\/\/office\.acme\.io\/auth\/verify\?token=[\w-]{32}$/);
  assert.equal(first.expiresAt.getTime() - NOW.getTime(), LINK_VALID_MS);
  const signedIn = run(first.url, new Date(NOW.getTime() + 60_000), redeemEnv);
  assert.equal(signedIn.ok, true);
  assert.equal(signedIn.created, "env_admin", "no account yet: the first use creates it");
  assert.deepEqual(run(first.url, new Date(NOW.getTime() + 61_000), redeemEnv), { ok: false, code: "LINK_EXPIRED" }, "once only");

  const again = createLoginLink({ env, now: NOW });
  const second = run(again.url, new Date(NOW.getTime() + 60_000), redeemEnv);
  assert.equal(second.ok, true);
  assert.equal(second.created, null, "the account is created once");
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM users WHERE email = 'ops@acme.io'").get().n, 1);

  const late = createLoginLink({ env, now: NOW });
  assert.deepEqual(run(late.url, new Date(NOW.getTime() + LINK_VALID_MS + 1000), redeemEnv), { ok: false, code: "LINK_EXPIRED" });

  const other = createLoginLink({ email: " Second@ACME.io ", env, now: NOW });
  assert.equal(other.email, "second@acme.io");

  const refuse = (options, code, exit) => assert.throws(() => createLoginLink({ env, now: NOW, ...options }),
    (error) => error instanceof LoginLinkError && error.code === code && error.exit === exit, code);
  refuse({ email: "intruder@acme.io" }, "LOGIN_LINK_NOT_ADMIN", 2);
  refuse({ env: { ...env, INSTANCE_ADMINS: "" } }, "LOGIN_LINK_NO_ADMINS", 2);
  refuse({ env: { ...env, APP_URL: "" } }, "LOGIN_LINK_APP_URL", 2);
  refuse({ dbPath: path.join(path.dirname(dbPath), "nothing.db") }, "LOGIN_LINK_NO_DATABASE", 1);
  sqlite.prepare("UPDATE users SET status = 'deactivated' WHERE email = 'ops@acme.io'").run();
  refuse({}, "LOGIN_LINK_DEACTIVATED", 1);
  // A link written before the deactivation is refused at redemption too.
  const before = createLoginLink({ email: "second@acme.io", env, now: NOW });
  sqlite.prepare("UPDATE magic_links SET email = 'ops@acme.io' WHERE token = ?").run(new URL(before.url).searchParams.get("token"));
  assert.deepEqual(run(before.url, new Date(NOW.getTime() + 60_000), redeemEnv), { ok: false, code: "ACCOUNT_DEACTIVATED" });
});

// Value: protects=the link reaches stdout only, so a run log of stderr never holds the token, and refusals
// exit with their code without echoing arguments; fails_when=the token reaches stderr or an argument is
// echoed; why_new=login-link; seam=the CLI; no_claim=Docker's own log capture
test("login-link prints the link on stdout only", (t) => {
  const dbPath = migratedFile(t);
  const run = (args, env = {}) => spawnSync(process.execPath, [path.join(root, "scripts/login-link.mjs"), ...args], {
    env: { PATH: process.env.PATH, INSTANCE_ADMINS: "ops@acme.io", APP_URL: "https://office.acme.io", DATABASE_PATH: dbPath, ...env }, encoding: "utf8",
  });
  const printed = run([]);
  assert.equal(printed.status, 0, printed.stderr);
  const url = printed.stdout.trim();
  const token = new URL(url).searchParams.get("token");
  assert.match(printed.stderr, /^Sign-in link for ops@acme\.io, valid until \d\d:\d\d UTC, once\.$/m);
  assert.ok(!printed.stderr.includes(token), "the token is not on stderr");
  const json = JSON.parse(run(["--json"]).stdout);
  assert.deepEqual(Object.keys(json), ["url", "email", "expires_at"]);
  const stray = run(["--email", "ops@acme.io", "secret@acme.io"]);
  assert.equal(stray.status, 2);
  assert.doesNotMatch(stray.stderr, /secret@/);
  assert.equal(run(["--email", "someone@acme.io"]).status, 2);
});

const CADDY_IMAGE = JSON.parse(readFileSync(path.join(root, "release.base.json"), "utf8")).images.caddy;
const hasCaddy = spawnSync("docker", ["image", "inspect", CADDY_IMAGE], { stdio: "ignore" }).status === 0;

// Value: protects=the gate's wiring in the Caddyfile and Compose: the maintenance directory is mounted
// read-only, the operator 404 and the probe come before the gate, and the gate answers 503 with Retry-After;
// fails_when=the order changes, the mount goes, or the gate leaves the route; why_new=update's maintenance
// gate; seam=the files as text; no_claim=Caddy evaluating them (next test)
test("the app host's maintenance gate is wired in order, and only for the app host", () => {
  const caddyfile = readFileSync(path.join(root, "Caddyfile"), "utf8");
  const app = caddyfile.slice(caddyfile.indexOf("{$APP_DOMAIN} {"), caddyfile.indexOf("{$LIVEKIT_DOMAIN} {"));
  const livekit = caddyfile.slice(caddyfile.indexOf("{$LIVEKIT_DOMAIN} {"));
  const at = (text) => { const index = app.indexOf(text); assert.ok(index !== -1, text); return index; };
  assert.ok(at("route {") < at("respond @operator 404") && at("respond @operator 404") < at("handle @maintenance {")
    && at("handle @maintenance {") < at("handle @probe {") && at("handle @probe {") < at("handle @machine {")
    && at("handle @machine {") < at("\n\t\treverse_proxy app:3000\n"));
  // Found in review: a cookie (Caddy's error log redacts cookies, not other headers), read only inside the
  // gate, so a probe while no update runs reads no file and logs nothing.
  assert.match(app, /@probe expression `\{http\.request\.cookie\.hc_probe\} != "" && \{http\.request\.cookie\.hc_probe\} == ph\(req, "file\.\/srv\/maintenance\/bypass"\)`/);
  assert.ok(at("handle @maintenance {") < at("@probe expression"), "the bypass file is read only while the marker exists");
  assert.match(app, /header Retry-After 30/);
  assert.match(app, /"code":"HC_MAINTENANCE"/);
  assert.doesNotMatch(livekit, /maintenance/, "the LiveKit host keeps answering");
  const compose = readFileSync(path.join(root, "docker-compose.production.yml"), "utf8");
  assert.match(compose, /^      - \.\/maintenance:\/srv\/maintenance:ro$/m);
  // Found in review: a deploy that deleted maintenance/ would leave Caddy on a removed directory.
  const deploy = readFileSync(path.join(root, "scripts/deploy.sh"), "utf8");
  assert.match(deploy, /^EXCLUDES=\(.*--exclude '\/maintenance\/'\)$/m);
  assert.match(deploy, /^up_command="cd \$PROD_DIR && mkdir -p maintenance && /m, "created by the deploy user, not by Docker as root");
  assert.match(compose, /^      HUDDLECAFE_CANDIDATE: \$\{HUDDLECAFE_CANDIDATE:-\}$/m);
});

// Value: protects=with the marker, Caddy answers API calls, server actions and RSC fetches with a JSON problem
// and page loads with the updating page, a request with the operation's probe value reaches the app, a wrong
// or missing one does not, /api/admin stays 404, and without the marker everything passes; fails_when=Caddy
// stops evaluating a matcher as written (the file placeholder, CEL, the route order); why_new=update's gate;
// seam=the pinned Caddy image and a stand-in app (skipped where the image is not present locally);
// no_claim=TLS and real certificates
test("Caddy serves the maintenance gate as written", { skip: !hasCaddy && "the pinned Caddy image is not present", timeout: 60_000 }, (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-gate-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(path.join(directory, "maintenance"));
  mkdirSync(path.join(directory, "app"));
  writeFileSync(path.join(directory, "app", "Caddyfile"), ":3000 {\n\trespond \"app {path}\" 200\n}\n");
  const suffix = `${process.pid}-${Date.now()}`;
  const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
  docker("network", "create", `hc-gate-${suffix}`);
  t.after(() => {
    docker("rm", "-f", `hc-gate-app-${suffix}`, `hc-gate-caddy-${suffix}`);
    docker("network", "rm", `hc-gate-${suffix}`);
  });
  assert.equal(docker("run", "-d", "--name", `hc-gate-app-${suffix}`, "--network", `hc-gate-${suffix}`, "--network-alias", "app",
    "-v", `${path.join(directory, "app")}:/etc/caddy:ro`, CADDY_IMAGE).status, 0);
  assert.equal(docker("run", "-d", "--name", `hc-gate-caddy-${suffix}`, "--network", `hc-gate-${suffix}`, "-p", "127.0.0.1::8080", "-e", "APP_DOMAIN=:8080", "-e", "LIVEKIT_DOMAIN=:8081",
    "-v", `${path.join(root, "Caddyfile")}:/etc/caddy/Caddyfile:ro`, "-v", `${path.join(directory, "maintenance")}:/srv/maintenance:ro`, CADDY_IMAGE).status, 0);
  const port = docker("port", `hc-gate-caddy-${suffix}`, "8080/tcp").stdout.trim().split(":").pop();
  const get = (urlPath, headers = []) => {
    const result = spawnSync("curl", ["-s", "-D", "-", ...headers.flatMap((h) => ["-H", h]), `http://127.0.0.1:${port}${urlPath}`], { encoding: "utf8" });
    const [head, ...rest] = result.stdout.split("\r\n\r\n");
    return { status: Number((head.match(/^HTTP\/[\d.]+ (\d{3})/) ?? [])[1] ?? 0), body: rest.join("\r\n\r\n"), headers: head };
  };
  for (let i = 0; i < 50 && get("/").status !== 200; i++) spawnSync("sleep", ["0.2"]);
  assert.equal(get("/").body, "app /");
  assert.equal(get("/api/admin/x").status, 404);
  // Found in review: with no update running, a probe cookie reads no file, so it cannot fill the log.
  for (let i = 0; i < 5; i++) assert.equal(get("/", ["Cookie: hc_probe=anything"]).body, "app /");
  assert.doesNotMatch(docker("logs", `hc-gate-caddy-${suffix}`).stderr, /failed to read file/);

  writeFileSync(path.join(directory, "maintenance", "active"), "");
  writeFileSync(path.join(directory, "maintenance", "bypass"), "probe-token-1\n");
  const page = get("/office");
  assert.equal(page.status, 503);
  assert.match(page.body, /Huddle Cafe is updating/);
  assert.match(page.headers, /Retry-After: 30/i);
  for (const [urlPath, headers] of [["/api/health", []], ["/office", ["Next-Action: abc"]], ["/office", ["RSC: 1"]]]) {
    const problem = get(urlPath, headers);
    assert.equal(problem.status, 503, `${urlPath} ${headers}`);
    assert.equal(JSON.parse(problem.body).code, "HC_MAINTENANCE");
    assert.match(problem.headers, /Content-Type: application\/problem\+json/i);
  }
  assert.equal(get("/office", ["Cookie: hc_probe=probe-token-1"]).body, "app /office", "the operation's probe reaches the app");
  assert.equal(get("/office", ["Cookie: hc_probe=wrong"]).status, 503);
  assert.equal(get("/api/admin/x", ["Cookie: hc_probe=probe-token-1"]).status, 404);
  // Found in review: a probe that gets an error (the candidate still starting) leaves no secret in the log.
  docker("stop", `hc-gate-app-${suffix}`);
  assert.equal(get("/office", ["Cookie: hc_probe=probe-token-1"]).status, 502);
  assert.doesNotMatch(docker("logs", `hc-gate-caddy-${suffix}`).stderr, /probe-token-1/);
  rmSync(path.join(directory, "maintenance", "bypass"));
  assert.equal(get("/office", ["Cookie: hc_probe="]).status, 503, "no bypass file, no way past");
  rmSync(path.join(directory, "maintenance", "active"));
  assert.equal(get("/office").status, 502, "gate lifted: the request goes to the (stopped) app");
});
