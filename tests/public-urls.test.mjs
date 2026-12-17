import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { loader } from "./support/source-loader.mjs";
import { digestFixture } from "./support/refusal-digest-fixture.mjs";

const root = process.cwd();
const NAMES = ["APP_URL", "LIVEKIT_URL", "NEXT_PUBLIC_APP_URL", "NEXT_PUBLIC_LIVEKIT_URL", "NODE_ENV"];

/** Run `fn` with exactly these of NAMES set, restoring the environment afterwards. */
function withEnv(t, values, fn) {
  const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  for (const name of NAMES) delete process.env[name];
  Object.assign(process.env, values);
  return fn(loader({})("src/lib/public-urls.ts"));
}

// Value: protects=one image serves every domain: links and calls use the address the install runs
// at, read when first needed; fails_when=the helper reads a build-time constant, keeps a trailing
// slash that doubles in links, or falls back to localhost in production; why_new=the URLs moved
// from build time to runtime; seam=process.env; no_claim=Compose deriving the values (production-env)
test("the public URLs come from the runtime environment, and production refuses to guess", (t) => {
  withEnv(t, { APP_URL: "https://office.acme.io/", LIVEKIT_URL: "wss://livekit.acme.io", NODE_ENV: "production" }, (urls) => {
    assert.equal(urls.appUrl(), "https://office.acme.io");
    assert.equal(urls.liveKitUrl(), "wss://livekit.acme.io");
  });
  withEnv(t, { NODE_ENV: "production", NEXT_PUBLIC_APP_URL: "https://office.acme.io" }, (urls) => {
    assert.throws(() => urls.appUrl(), (error) => error.name === "MissingPublicUrlError" && error.variable === "APP_URL",
      "production never falls back, not even to the old name");
    assert.throws(() => urls.liveKitUrl(), /LIVEKIT_URL is not set/);
    assert.throws(() => urls.appUrl(), /For next start on your own machine, set APP_URL in \.env\.local/, "a local production run is told what to do");
  });
});

// Value: protects=an existing development checkout keeps working for one release; fails_when=the
// old .env.local names stop being read in development, or win over the new ones; why_new=the
// rename; seam=process.env; no_claim=removal in 0.3.0
test("development reads the new names, then the old ones for one release, then localhost", (t) => {
  withEnv(t, { APP_URL: "http://localhost:3001", NEXT_PUBLIC_APP_URL: "http://old:3000" }, (urls) => {
    assert.equal(urls.appUrl(), "http://localhost:3001", "the new name wins");
  });
  withEnv(t, { NEXT_PUBLIC_APP_URL: "http://old:3000/", NEXT_PUBLIC_LIVEKIT_URL: "ws://old:7880" }, (urls) => {
    assert.equal(urls.appUrl(), "http://old:3000");
    assert.equal(urls.liveKitUrl(), "ws://old:7880");
  });
  // Found in review: the old example set LIVEKIT_URL to the default beside the
  // NEXT_PUBLIC_LIVEKIT_URL developers edited for calls from another device.
  withEnv(t, { LIVEKIT_URL: "ws://localhost:7880", NEXT_PUBLIC_LIVEKIT_URL: "ws://192.168.1.20:7880" }, (urls) => {
    assert.equal(urls.liveKitUrl(), "ws://192.168.1.20:7880", "an edited old line beats a new name left at its default");
  });
  withEnv(t, { LIVEKIT_URL: "ws://192.168.1.30:7880", NEXT_PUBLIC_LIVEKIT_URL: "ws://localhost:7880" }, (urls) => {
    assert.equal(urls.liveKitUrl(), "ws://192.168.1.30:7880", "an edited new name beats an old line at the default");
  });
  withEnv(t, {}, (urls) => {
    assert.equal(urls.appUrl(), "http://localhost:3000");
    assert.equal(urls.liveKitUrl(), "ws://localhost:7880");
  });
});

// Value: protects=invite and join links rendered on the server carry the install's address, not an
// empty origin; fails_when=the server snapshot drops the configured origin; why_new=the client
// components can no longer read a build-time URL; seam=the real provider and hook under
// renderToStaticMarkup; no_claim=the browser, where window.location.origin is used
test("server-rendered links use the origin the layout hands down", () => {
  const { AppOriginProvider, useAppOrigin } = loader({})("src/components/app-origin.tsx");
  function Link() {
    return React.createElement("a", { href: `${useAppOrigin()}/join/abc` });
  }
  const html = renderToStaticMarkup(React.createElement(AppOriginProvider, { origin: "https://office.acme.io" }, React.createElement(Link)));
  assert.equal(html, '<a href="https://office.acme.io/join/abc"></a>');
});

// Value: protects=the layout is where the runtime values enter the browser tree, and every
// component that builds a link takes the shared origin; fails_when=the layout stops passing
// them or a component goes back to its own fallback; why_new=new wiring; seam=source text;
// no_claim=rendering the layout (it needs a session and the database)
// The code a file compiles to, comments removed, so a commented-out line cannot satisfy a match.
function code(file) {
  return ts.transpileModule(readFileSync(path.join(root, file), "utf8"), {
    compilerOptions: { removeComments: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  }).outputText;
}

test("the (main) layout hands down both runtime URLs, and the link builders use the shared origin", () => {
  const layout = code("src/app/(main)/layout.tsx");
  assert.match(layout, /<AppOriginProvider origin=\{appUrl\(\)\}>/);
  assert.match(layout, /<CallProvider liveKitUrl=\{liveKitUrl\(\)\} radioPilot=\{radioPilotEnabled\(\)\}>/);
  for (const file of ["invite-people.tsx", "access-settings-form.tsx", "onboarding-provider.tsx"]) {
    const source = code(`src/components/workspace/${file}`);
    assert.match(source, /useAppOrigin\(\)/, file);
    assert.doesNotMatch(source, /window\.location\.origin/, `${file} has no fallback of its own`);
  }
});

// Added by a coverage audit.
// Value: protects=the sign-in mail and the owner's refusal digest link to the address the install
// runs at; fails_when=either mail builder stops going through appUrl() (its own variable, a
// constant, or a doubled slash); why_new=only invite and room links were checked against APP_URL;
// the sweep test only catches the old names; seam=none; no_claim=delivery (fake queue, controlled
// transport) and the browser opening the link
test("the sign-in mail and the refusal digest link to the install's address", async (t) => {
  const saved = process.env.APP_URL;
  t.after(() => { if (saved === undefined) delete process.env.APP_URL; else process.env.APP_URL = saved; });
  process.env.APP_URL = "https://office.acme.io/";

  const queued = [];
  const queue = { insert: () => ({ values: (row) => ({ run: () => queued.push(row) }) }) };
  const email = loader({ "@/lib/db": { db: queue }, "./smtp.mjs": { sendSmtpMail: async () => {} } })("src/lib/email/index.ts");
  email.queueMagicLinkEmail({ email: "me@acme.io", token: "t0k3n" }, queue);
  assert.equal(queued.length, 1);
  assert.match(queued[0].textBody, /^https:\/\/office\.acme\.io\/auth\/verify\?token=t0k3n$/m);
  assert.match(queued[0].htmlBody, /href="https:\/\/office\.acme\.io\/auth\/verify\?token=t0k3n"/);

  const f = digestFixture(t);
  f.add("event");
  await f.tick();
  await f.drain();
  assert.equal(f.delivered.length, 1);
  assert.match(f.delivered[0].text, /Manage access: https:\/\/office\.acme\.io\/workspace\/team\/settings\/access/);
});

function* files(directory) {
  for (const name of readdirSync(directory)) {
    const full = path.join(directory, name);
    if (statSync(full).isDirectory()) yield* files(full);
    else yield full;
  }
}

// Value: protects=no build-time copy of the public URLs comes back, which would bake one domain
// into the image; fails_when=any source, script, Makefile, Dockerfile or Compose file reads
// NEXT_PUBLIC_APP_URL or NEXT_PUBLIC_LIVEKIT_URL outside the two named exemptions; why_new=the
// rename; seam=the files as committed; no_claim=docs, which may describe the old names
test("only the development fallback and the leftover-line notice name the old URL variables", () => {
  const exempt = new Set(["src/lib/public-urls.ts", "scripts/check-production-env.mjs"]);
  const scanned = [
    ...files(path.join(root, "src")),
    ...files(path.join(root, "scripts")),
    ...["Makefile", "Dockerfile", "docker-compose.yml", "docker-compose.production.yml", ".env.example", ".env.production.example"]
      .map((name) => path.join(root, name)),
  ];
  const offenders = scanned
    .map((file) => path.relative(root, file))
    .filter((file) => !exempt.has(file))
    .filter((file) => /NEXT_PUBLIC_(APP|LIVEKIT)_URL/.test(readFileSync(path.join(root, file), "utf8")));
  assert.deepEqual(offenders, []);
});
