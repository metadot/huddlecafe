import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkComposeConfig, checkLegacyUrls, checkStartEnv, startCheck } from "../scripts/check-production-env.mjs";

const root = process.cwd();
const script = path.join(root, "scripts/check-production-env.mjs");
const exampleText = readFileSync(path.join(root, ".env.production.example"), "utf8");

// The example's own KEY=VALUE lines; commented entries are documentation, not values.
function exampleEnv() {
  const env = {};
  for (const line of exampleText.split("\n")) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (match) env[match[1]] = match[2];
  }
  return env;
}

// What `docker compose config --format json` hands the check: the domain
// variables reach Caddy, and the app gets the public URLs built from them; the
// LiveKit image is the livekit service's image, LiveKit's keys arrive joined into
// LIVEKIT_KEYS, and its config file is a bind mount whose source Compose resolved
// to an absolute host path. An APP_URL or LIVEKIT_URL in env stands for an
// override replacing the derived value.
function composeConfig(env, livekitConfig = path.join(root, "livekit.production.yaml")) {
  const { APP_DOMAIN, LIVEKIT_DOMAIN, LIVEKIT_IMAGE, ...app } = env;
  const bare = (value) => String(value ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
  return {
    name: "huddlecafe",
    services: {
      app: {
        environment: { APP_URL: `https://${bare(APP_DOMAIN)}`, LIVEKIT_URL: `wss://${bare(LIVEKIT_DOMAIN)}`, ...app },
        build: { args: { COMMIT: "unknown" } },
      },
      livekit: {
        image: LIVEKIT_IMAGE,
        environment: { LIVEKIT_KEYS: `${app.LIVEKIT_API_KEY}: ${app.LIVEKIT_API_SECRET}` },
        volumes: [{ type: "bind", source: livekitConfig, target: "/etc/livekit.yaml", read_only: true, bind: {} }],
      },
      redis: { image: "redis:7-alpine" },
      caddy: { image: "caddy:2-alpine", environment: { APP_DOMAIN, LIVEKIT_DOMAIN } },
    },
  };
}

const real = {
  APP_DOMAIN: "office.acme.io",
  LIVEKIT_DOMAIN: "livekit.acme.io",
  LIVEKIT_IMAGE: "livekit/livekit-server:v1.13.10",
  LIVEKIT_API_KEY: "APIq83Jd0aZ1",
  LIVEKIT_API_SECRET: "0f7c2e9d4b1a8c3e6f5d2b9a7c4e1f8d0b3a6c9e2f5d8b1a",
  SMTP_HOST: "smtp.resend.com",
  SMTP_PORT: "587",
  SMTP_SECURE: "starttls",
  SMTP_USER: "resend",
  SMTP_PASSWORD: "re_9f8e7d6c5b4a",
  SMTP_FROM: "noreply@acme.io",
  VAPID_PUBLIC_KEY: "",
  VAPID_PRIVATE_KEY: "",
  VAPID_SUBJECT: "",
  INSTANCE_ADMINS: "ops@acme.io",
  ROOM_EXTENSIONS_ENABLED: "true",
};

function runCheck(input) {
  return spawnSync(process.execPath, [script], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
  });
}

// Values in the example that are real defaults an operator may keep.
const KEEPABLE = new Set([
  "LIVEKIT_IMAGE",
  "SMTP_PORT",
  "SMTP_SECURE",
  "ROOM_EXTENSIONS_ENABLED",
  "GRAVATAR_ENABLED",
  "LIVEKIT_CONFIG",
]);

// Value: protects=a server started from the copied example never goes live with its
// placeholders; fails_when=a placeholder is added to the example that the check does not
// recognise, or the check stops reading a service; why_new=the check and the example are
// two files that must agree; seam=the example file itself; no_claim=Compose's own parsing
test("the example file is refused, naming every placeholder and printing none of them", () => {
  const env = exampleEnv();
  const result = runCheck(composeConfig(env));
  assert.notEqual(result.status, 0, result.stdout);

  const expected = Object.entries(env)
    .filter(([name, value]) => value !== "" && !KEEPABLE.has(name))
    .map(([name]) => name)
    .sort();
  const { placeholders } = checkComposeConfig(composeConfig(env));
  assert.deepEqual([...placeholders].sort(), expected,
    "every placeholder in .env.production.example must be refused, and nothing else");

  assert.equal(result.stderr.match(/^error\[PROD_ENV_PLACEHOLDER\]/gm)?.length, 1,
    `one message lists every variable:\n${result.stderr}`);
  assert.match(result.stderr, /^Fix: /m);
  for (const name of expected) assert.ok(result.stderr.includes(name), `${name} is named`);
  assert.match(result.stderr, /openssl rand/, "a credential's fix is a command that makes one");
  for (const [name, value] of Object.entries(env)) {
    if (/PASSWORD|SECRET|_KEY$/.test(name) && value) {
      assert.ok(!result.stderr.includes(value), `${name}'s value is never printed`);
    }
  }
});

test("the example pins LiveKit and documents the optional switches", () => {
  const env = exampleEnv();
  assert.match(env.LIVEKIT_IMAGE, /^livekit\/livekit-server:v\d+\.\d+\.\d+$/,
    "a pinned version, never CHANGE_ME or latest");
  assert.match(exampleText, /^# ?GRAVATAR_ENABLED=true$/m);
  assert.match(exampleText, /^# ?LIVEKIT_CONFIG=\.\/livekit\.production\.yaml$/m);
});

test("a real configuration passes", () => {
  const result = runCheck(composeConfig(real));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(checkComposeConfig(composeConfig(real)), { placeholders: [], mismatches: [], missingFiles: [], invalidUrls: [], invalid: [], notices: [] });
});

// Value: protects=the host comparison and the placeholder rules survive the ways a
// value really arrives (quotes kept by `docker run --env-file`, a file saved with CRLF,
// a URL written with a slash or the default port); fails_when=values are compared raw;
// why_new=new check; seam=none; no_claim=none
test("quotes, CRLF, a trailing slash and a port do not hide a value or invent a mismatch", () => {
  const config = composeConfig({
    ...real,
    APP_DOMAIN: "'office.acme.io'\r",
    APP_URL: '"https://office.acme.io/"',
    LIVEKIT_URL: "wss://livekit.acme.io:443/\r",
    SMTP_FROM: '"Huddle Cafe <noreply@acme.io>"',
  });
  assert.deepEqual(checkComposeConfig(config), { placeholders: [], mismatches: [], missingFiles: [], invalidUrls: [], invalid: [], notices: [] });

  const quotedPlaceholder = checkComposeConfig(composeConfig({
    ...real,
    SMTP_HOST: "'smtp.example.net'",
    LIVEKIT_API_SECRET: "CHANGE_ME\r",
  }));
  assert.deepEqual(quotedPlaceholder.placeholders.sort(), ["LIVEKIT_API_SECRET", "SMTP_HOST"]);
});

test("example.com and example.net are matched by host, not by text", () => {
  const passing = checkComposeConfig(composeConfig({
    ...real,
    APP_DOMAIN: "office.myexample.com",
    SMTP_HOST: "smtp.notexample.net",
    SMTP_FROM: "noreply@myexample.com",
    VAPID_SUBJECT: "mailto:ops@example.community",
  }));
  assert.deepEqual(passing, { placeholders: [], mismatches: [], missingFiles: [], invalidUrls: [], invalid: [], notices: [] });

  const refused = checkComposeConfig(composeConfig({
    ...real,
    APP_DOMAIN: "example.com",
    SMTP_HOST: "MAIL.Example.NET",
    SMTP_FROM: "Huddle Cafe <noreply@example.com>",
    VAPID_SUBJECT: "mailto:ops@example.net",
  }));
  assert.deepEqual(refused.placeholders.sort(),
    ["APP_DOMAIN", "SMTP_FROM", "SMTP_HOST", "VAPID_SUBJECT"],
    "the derived APP_URL is reported through APP_DOMAIN, the variable the operator sets");
});

test("a public URL overridden away from its domain is refused", () => {
  const config = composeConfig({
    ...real,
    APP_URL: "https://app.acme.io",
    LIVEKIT_URL: "wss://rtc.acme.io",
  });
  const result = runCheck(config);
  assert.notEqual(result.status, 0);
  assert.equal(result.stderr.match(/^error\[PROD_ENV_MISMATCH\]/gm)?.length, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /PROD_ENV_PLACEHOLDER/);
  for (const text of ["APP_URL", "APP_DOMAIN", "app.acme.io", "office.acme.io",
    "LIVEKIT_URL", "LIVEKIT_DOMAIN", "rtc.acme.io", "livekit.acme.io"]) {
    assert.ok(result.stderr.includes(text), `${text} is named:\n${result.stderr}`);
  }
  assert.match(result.stderr, /^Fix: /m);
});

test("placeholders and mismatches are both reported in one run", () => {
  const result = runCheck(composeConfig({ ...real, LIVEKIT_API_KEY: "replace-with-x", APP_URL: "https://elsewhere.io" }));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /^error\[PROD_ENV_PLACEHOLDER\].*LIVEKIT_API_KEY/m);
  assert.match(result.stderr, /^error\[PROD_ENV_MISMATCH\].*APP_URL/m);
});

// Value: protects=a LiveKit config that is missing on the server stops the deploy before
// anything is built, instead of Docker mounting an empty directory in its place and LiveKit
// restarting forever while /api/health (database only) still passes; fails_when=the check
// does not look at the bind mount's source, or accepts a directory; why_new=found in
// review; seam=real files in a temporary directory; no_claim=what the container can see
// (tests/deploy.test.mjs)
test("a LiveKit config that is not a file on the host is refused", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-livekit-config-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const present = path.join(directory, "livekit.local.yaml");
  writeFileSync(present, "port: 7880\n");
  assert.deepEqual(checkComposeConfig(composeConfig(real, present)), { placeholders: [], mismatches: [], missingFiles: [], invalidUrls: [], invalid: [], notices: [] });

  const missing = path.join(directory, "livekit.missing.yaml");
  // Docker leaves a directory behind after it mounts a missing source once.
  const directoryInstead = path.join(directory, "livekit.dir.yaml");
  mkdirSync(directoryInstead);
  for (const [source, what] of [[missing, "does not exist"], [directoryInstead, "is a directory"]]) {
    assert.deepEqual(checkComposeConfig(composeConfig(real, source)).missingFiles, [{ name: "LIVEKIT_CONFIG", path: source }]);
    const result = runCheck(composeConfig(real, source));
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(result.stderr.match(/^error\[PROD_ENV_MISSING_FILE\]: /gm)?.length, 1, result.stderr);
    assert.ok(result.stderr.includes(`LIVEKIT_CONFIG names ${source}, which ${what}`), result.stderr);
    assert.match(result.stderr, /Nothing was built or started; the running version is unchanged\./);
    assert.match(result.stderr, /^Fix: .*livekit\.production\.yaml.*LIVEKIT_CONFIG/m);
    assert.doesNotMatch(result.stderr, /PROD_ENV_PLACEHOLDER|PROD_ENV_MISMATCH/);
  }
});

test("input that is not a Compose configuration is refused, not passed", () => {
  for (const input of ["", "not json", "{}"]) {
    const result = runCheck(input);
    assert.notEqual(result.status, 0, `input ${JSON.stringify(input)} must fail`);
    assert.match(result.stderr, /^error\[PROD_ENV_UNREADABLE\]/m);
    assert.match(result.stderr, /^Fix: /m);
  }
});

// Value: protects=a container started with example credentials stops before it opens the
// database, and one with a real configuration starts even if some optional value is still
// an example; fails_when=start mode refuses more than credentials, or treats a variable the
// container never receives as an error; why_new=E8 start mode; seam=checkStartEnv;
// no_claim=the entrypoint calling it (tests/migrate-production.test.mjs)
test("at start only placeholder credentials are refused; the rest are warnings", () => {
  const { APP_DOMAIN, LIVEKIT_DOMAIN, LIVEKIT_IMAGE, ...appEnv } = exampleEnv();
  void APP_DOMAIN; void LIVEKIT_DOMAIN; void LIVEKIT_IMAGE;
  const fromExample = checkStartEnv(appEnv);
  assert.deepEqual(fromExample.refused.sort(), ["LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"]);
  assert.ok(fromExample.warned.includes("SMTP_HOST"));

  const { APP_DOMAIN: _a, LIVEKIT_DOMAIN: _l, LIVEKIT_IMAGE: _i, ...noDomains } = real;
  void _a; void _l; void _i;
  assert.deepEqual(checkStartEnv(noDomains), { refused: [], warned: [] },
    "variables the container does not receive are not errors");

  const shaped = checkStartEnv({ ...noDomains, LIVEKIT_API_KEY: "devkey",
    LIVEKIT_API_SECRET: "secretsecretsecretsecretsecretsecret" });
  assert.deepEqual(shaped.refused.sort(), ["LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"],
    "the development pair from livekit.yaml is as public as the example's");
});

// The development credentials, read from .env.example itself so the check cannot
// drift from the file every new checkout copies.
function developmentCredentials() {
  const text = readFileSync(path.join(root, ".env.example"), "utf8");
  const values = {};
  for (const name of ["LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"]) {
    const [, value] = text.match(new RegExp(`^${name}=(.+)$`, "m")) ?? [];
    assert.ok(value, `.env.example sets ${name}`);
    values[name] = value.trim();
  }
  return values;
}

// Value: protects=a server copied from a development .env never goes live with the LiveKit pair that anyone can read in .env.example; fails_when=a development
// value is missing from the check, or one mode checks it and the other does not;
// why_new=production must reject development credentials; seam=.env.example;
// no_claim=values a developer chose themselves
test("each development credential from .env.example is refused by both modes", () => {
  const appEnv = appEnvOf(real);
  for (const [name, value] of Object.entries(developmentCredentials())) {
    const config = composeConfig({ ...real, [name]: value });
    assert.deepEqual(checkComposeConfig(config).placeholders, [name], `${name}=${value} before up`);
    const result = runCheck(config);
    assert.notEqual(result.status, 0, `${name}: ${result.stderr}`);
    assert.match(result.stderr, new RegExp(`^error\\[PROD_ENV_PLACEHOLDER\\]: ${name} `, "m"));
    assert.ok(!result.stderr.includes(value), `${name}'s value is never printed`);

    assert.deepEqual(checkStartEnv({ ...appEnv, [name]: value }), { refused: [name], warned: [] }, `${name} at start`);
    const lines = [];
    assert.equal(startCheck({ ...appEnv, [name]: value }, (line) => lines.push(line)), false);
    assert.match(lines.join("\n"), new RegExp(`^error\\[PROD_ENV_PLACEHOLDER\\]: ${name} `, "m"));
  }
});

// Value: protects=the check reads what Compose itself resolves from a real env file, quotes
// and CRLF included, and the production Compose file's shape is what the check expects
// (domains on caddy); fails_when=the Compose file moves a variable the check reads, or
// Compose's JSON shape differs from the fixtures above; why_new=fixtures alone cannot
// catch that drift; seam=the docker CLI (skipped where it is missing); no_claim=a running daemon
test("the check refuses the example and accepts a real file through docker compose config", (t) => {
  const probe = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    t.skip("docker compose is not available");
    return;
  }
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-env-check-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const compose = (envFile) => spawnSync("docker", [
    "compose", "--project-directory", root, "--env-file", envFile,
    "-f", path.join(root, "docker-compose.production.yml"), "config", "--format", "json",
  ], { encoding: "utf8" });

  const fromExample = compose(path.join(root, ".env.production.example"));
  assert.equal(fromExample.status, 0, fromExample.stderr);
  const refused = runCheck(fromExample.stdout);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /^error\[PROD_ENV_PLACEHOLDER\]/m);
  assert.match(refused.stderr, /APP_DOMAIN/, "the domain variables are read from the caddy service");

  const envFile = path.join(directory, ".env.production");
  writeFileSync(envFile, Object.entries({ ...real, APP_DOMAIN: '"office.acme.io"' })
    .map(([name, value]) => `${name}=${value}`).join("\r\n") + "\r\n");
  const fromReal = compose(envFile);
  assert.equal(fromReal.status, 0, fromReal.stderr);
  const accepted = runCheck(fromReal.stdout);
  assert.equal(accepted.status, 0, accepted.stderr);
  // Added by a coverage audit.
  // Value: protects=the app container gets APP_URL and LIVEKIT_URL built from the domains, with the
  // right schemes; fails_when=the Compose file stops deriving them or uses http/ws, which the check
  // skips (no URL to compare) and the start check only catches once the container runs;
  // why_new=fixtures build these values themselves; seam=none; no_claim=a running daemon
  const { APP_URL, LIVEKIT_URL } = JSON.parse(fromReal.stdout).services.app.environment;
  assert.deepEqual({ APP_URL, LIVEKIT_URL }, { APP_URL: "https://office.acme.io", LIVEKIT_URL: "wss://livekit.acme.io" });
});

// Value: protects=an operator of a modified copy who sets SOURCE_CODE_URL gets a link that works,
// not a silent fall back to the upstream repository; fails_when=a value without http(s) (a bare
// host, an SSH remote) passes the check; why_new=found in review, the app quietly linked to
// upstream instead; seam=the compose-config check; no_claim=that the address serves the right code
test("a SOURCE_CODE_URL that is set but not an http(s) address is refused", () => {
  for (const ok of [undefined, "", "https://git.example.org/team/huddlecafe/tree/v1.2.0", "http://intranet/huddlecafe"]) {
    const env = ok === undefined ? real : { ...real, SOURCE_CODE_URL: ok };
    assert.deepEqual(checkComposeConfig(composeConfig(env)).invalidUrls, [], String(ok));
  }
  for (const bad of ["github.com/team/huddlecafe", "git@github.com:team/huddlecafe.git", "javascript:alert(1)"]) {
    const config = composeConfig({ ...real, SOURCE_CODE_URL: bad });
    assert.deepEqual(checkComposeConfig(config).invalidUrls, ["SOURCE_CODE_URL"], bad);
    const result = runCheck(config);
    assert.notEqual(result.status, 0, bad);
    assert.match(result.stderr, /error\[PROD_ENV_SOURCE_URL\]: SOURCE_CODE_URL is not an http\(s\) address without credentials/);
    assert.equal(result.stderr.includes(bad), false, "the value is not echoed");
  }
});

// Value: protects=a credential written into SOURCE_CODE_URL never reaches the public gate and
// sign-in pages, and a bad value is refused on a direct `docker compose up` as well as by
// `make deploy`; fails_when=userinfo passes either check, or the container's start check lets a
// set but invalid SOURCE_CODE_URL through; why_new=found in review; seam=checkComposeConfig and
// startCheck; no_claim=what the address serves
test("SOURCE_CODE_URL with credentials, or not http(s), is refused at deploy and at container start", () => {
  for (const bad of ["https://oauth2:secret@git.example.org/private/source", "https://user@git.example.org/x", "git@github.com:team/huddlecafe.git",
    "https://git.example.org/private/source?private_token=abc123", "https://files.example.org/src.tar.gz?X-Amz-Signature=abc", "https://git.example.org/src#access_token=abc", "https://git.example.org/src#access_token%3Dsecret", "https://git.example.org/src#ghp_abc123def456", "https://git.example.org/team/huddlecafe#readme"]) {
    assert.deepEqual(checkComposeConfig(composeConfig({ ...real, SOURCE_CODE_URL: bad })).invalidUrls, ["SOURCE_CODE_URL"], bad);
    const lines = [];
    assert.equal(startCheck({ ...appEnvOf(real), SOURCE_CODE_URL: bad }, (line) => lines.push(line)), false, bad);
    assert.match(lines.join("\n"), /error\[PROD_ENV_SOURCE_URL\]: SOURCE_CODE_URL is not an http\(s\) address without credentials/);
    assert.equal(lines.join("\n").includes(bad), false, "the value is not echoed");
  }
  for (const ok of [undefined, "", "https://git.example.org/team/huddlecafe/tree/v1.2.0"]) {
    const env = { ...appEnvOf(real) };
    if (ok !== undefined) env.SOURCE_CODE_URL = ok;
    assert.equal(startCheck(env, () => {}), true, String(ok));
  }
});

// What the app container receives: the domains reach only Caddy, and Compose
// hands the app the public URLs built from them.
function appEnvOf(env) {
  const { APP_DOMAIN, LIVEKIT_DOMAIN, LIVEKIT_IMAGE, ...app } = env;
  void LIVEKIT_IMAGE;
  return { APP_URL: `https://${APP_DOMAIN}`, LIVEKIT_URL: `wss://${LIVEKIT_DOMAIN}`, ...app, NODE_ENV: "production" };
}

// Value: protects=no install starts without someone who can run it, and a limit is a number; fails_when=an
// empty, non-address or example INSTANCE_ADMINS, or a zero or fractional limit, gets through either mode;
// why_new=instance admins and limits are new; seam=configProblems; no_claim=what admins can do in the app
test("INSTANCE_ADMINS must name real addresses and limits must be whole numbers, before up and at start", () => {
  const appEnv = appEnvOf(real);
  const cases = [
    [{ INSTANCE_ADMINS: "" }, "PROD_ENV_INSTANCE_ADMINS", /INSTANCE_ADMINS names nobody/],
    [{ INSTANCE_ADMINS: " , " }, "PROD_ENV_INSTANCE_ADMINS", /INSTANCE_ADMINS names nobody/],
    [{ INSTANCE_ADMINS: "ops@acme.io bea@acme.io" }, "PROD_ENV_INSTANCE_ADMINS", /not an email address/],
    [{ INSTANCE_ADMINS: "ops@acme..io" }, "PROD_ENV_INSTANCE_ADMINS", /not an email address sign-in accepts/],
    [{ INSTANCE_ADMINS: "ops@acme.io;" }, "PROD_ENV_INSTANCE_ADMINS", /not an email address sign-in accepts/],
    [{ INSTANCE_ADMINS: "admin@huddlecafe.local" }, "PROD_ENV_INSTANCE_ADMINS", /reserved domain/],
    [{ INSTANCE_ADMINS: "ops@acme.io, qa@staging.test" }, "PROD_ENV_INSTANCE_ADMINS", /reserved domain/],
    [{ INSTANCE_ADMINS: "admin@example.org" }, "PROD_ENV_INSTANCE_ADMINS", /reserved domain/],
    // Added by a coverage audit: a subdomain of a reserved domain is reserved too (example.org is not a placeholder, so only this rule refuses it).
    [{ INSTANCE_ADMINS: "ops@mail.example.org" }, "PROD_ENV_INSTANCE_ADMINS", /reserved domain/],
    [{ MAX_WORKSPACES_PER_ACCOUNT: "0" }, "PROD_ENV_LIMIT", /MAX_WORKSPACES_PER_ACCOUNT is not a whole number above zero \(leave it empty for no limit\)/],
    [{ MAX_WORKSPACES_PER_ACCOUNT: "2.5" }, "PROD_ENV_LIMIT", /MAX_WORKSPACES_PER_ACCOUNT/],
    [{ SIGNUP_DAILY_LIMIT: "-5" }, "PROD_ENV_LIMIT", /SIGNUP_DAILY_LIMIT is not a whole number above zero/],
    [{ REFUSAL_EMAIL_HOURLY_CAP: "lots" }, "PROD_ENV_LIMIT", /REFUSAL_EMAIL_HOURLY_CAP is not a whole number above zero \(leave it empty for the default of 100\)/],
    [{ EMAIL_HOURLY_BUDGET: "0" }, "PROD_ENV_LIMIT", /EMAIL_HOURLY_BUDGET is not a whole number above zero \(leave it empty for the default of 500\)/],
  ];
  for (const [change, code, message] of cases) {
    const result = runCheck(composeConfig({ ...real, ...change }));
    assert.notEqual(result.status, 0, JSON.stringify(change));
    assert.match(result.stderr, new RegExp(`^error\\[${code}\\]: `, "m"));
    assert.match(result.stderr, message);
    const lines = [];
    assert.equal(startCheck({ ...appEnv, ...change }, (line) => lines.push(line)), false, `at start: ${JSON.stringify(change)}`);
    assert.match(lines.join("\n"), new RegExp(`^error\\[${code}\\]: .*The database was not opened`, "m"));
  }
  const unset = { ...appEnv };
  delete unset.INSTANCE_ADMINS;
  assert.equal(startCheck(unset, () => {}), false, "unset at start, as Compose would also refuse");

  // The example's address is refused before up as a placeholder, and stops the start too.
  const example = exampleEnv().INSTANCE_ADMINS;
  assert.match(example, /@example\.com$/, "the example names an example.com address");
  assert.ok(checkComposeConfig(composeConfig({ ...real, INSTANCE_ADMINS: example })).placeholders.includes("INSTANCE_ADMINS"));
  const lines = [];
  assert.equal(startCheck({ ...appEnv, INSTANCE_ADMINS: example }, (line) => lines.push(line)), false);
  assert.match(lines.join("\n"), /^error\[PROD_ENV_INSTANCE_ADMINS\]: INSTANCE_ADMINS (still holds the example's address|names an address on a reserved domain)/m);
  assert.ok(!lines.some((line) => line.startsWith("warning[")), "and is not also a warning");

  // Added by a coverage audit.
  // Value: protects=an operator sees every reason the start was refused at once; fails_when=a config problem
  // hides an example credential (or the reverse), or either one alone lets the app start; why_new=each was
  // only checked alone; seam=startCheck; no_claim=the order of the lines
  const both = [];
  const credential = exampleEnv().LIVEKIT_API_SECRET;
  assert.equal(startCheck({ ...appEnv, LIVEKIT_API_SECRET: credential, INSTANCE_ADMINS: "", MAX_WORKSPACES_PER_ACCOUNT: "0" }, (line) => both.push(line)), false);
  const report = both.join("\n");
  assert.match(report, /^error\[PROD_ENV_INSTANCE_ADMINS\]: INSTANCE_ADMINS names nobody/m);
  assert.match(report, /^error\[PROD_ENV_LIMIT\]: MAX_WORKSPACES_PER_ACCOUNT /m);
  assert.match(report, /^error\[PROD_ENV_PLACEHOLDER\]: LIVEKIT_API_SECRET still holds an example credential/m);
  assert.match(report, /^Fix: set INSTANCE_ADMINS and MAX_WORKSPACES_PER_ACCOUNT in \.env\.production/m);
  assert.ok(!report.includes(credential), "the credential is never printed");

  // Several admins, any case and spacing, and a limit or none: all fine.
  for (const change of [{ INSTANCE_ADMINS: " Ops@Acme.io , bea@acme.io," }, { INSTANCE_ADMINS: '"ops@acme.io"' },
    { MAX_WORKSPACES_PER_ACCOUNT: "3" }, { MAX_WORKSPACES_PER_ACCOUNT: '"3"' }, { MAX_WORKSPACES_PER_ACCOUNT: "" }]) {
    assert.equal(runCheck(composeConfig({ ...real, ...change })).status, 0, JSON.stringify(change));
    assert.equal(startCheck({ ...appEnv, ...change }, () => {}), true, JSON.stringify(change));
  }

  // Added by a coverage audit.
  // Value: protects=a real admin domain that only looks like a reserved one still starts the install;
  // fails_when=the reserved check matches a suffix without its dot, or a label other than the last;
  // why_new=only refused addresses were listed; seam=none; no_claim=which domains take mail
  for (const admins of ["ops@myexample.com", "ops@test.io, it@local.dev", "ops@example.co", "ops@example.com.au"]) {
    assert.equal(runCheck(composeConfig({ ...real, INSTANCE_ADMINS: admins })).status, 0, admins);
    assert.equal(startCheck({ ...appEnv, INSTANCE_ADMINS: admins }, () => {}), true, admins);
  }
});

// Value: protects=a container started some other way than the production Compose file stops
// instead of sending sign-in and invite links to localhost; fails_when=the start check stops
// requiring the runtime URLs, or one missing URL hides the other problems; why_new=the URLs
// moved from build time to runtime; seam=startCheck; no_claim=Compose deriving them (the
// docker compose config test above)
test("at start, a missing APP_URL or LIVEKIT_URL is refused and other problems are still named", () => {
  for (const name of ["APP_URL", "LIVEKIT_URL"]) {
    const lines = [];
    const env = { ...appEnvOf(real), INSTANCE_ADMINS: "" };
    delete env[name];
    assert.equal(startCheck(env, (line) => lines.push(line)), false, name);
    assert.match(lines.join("\n"), new RegExp(`^error\\[PROD_ENV_PUBLIC_URL\\]: ${name} is not set`, "m"));
    assert.match(lines.join("\n"), /^error\[PROD_ENV_INSTANCE_ADMINS\]/m, "the other problem is reported too");
  }
  assert.equal(startCheck(appEnvOf(real), () => {}), true);
});

// Value: protects=an install upgraded from build-time URLs is told to delete the old lines, and one
// whose old URL named another host is stopped instead of silently moving its links to the domain;
// fails_when=leftover lines are ignored, or a mismatched one only gets a notice; why_new=the URLs
// are derived from the domains now; seam=the check run as the deploy runs it, with --raw-env;
// no_claim=Compose's own env parsing
test("a leftover NEXT_PUBLIC URL line gets a notice, and one naming another host is refused", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-legacy-url-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const envFile = path.join(directory, ".env.production");
  const run = (text) => {
    writeFileSync(envFile, text);
    return spawnSync(process.execPath, [script, "--raw-env", envFile], { input: JSON.stringify(composeConfig(real)), encoding: "utf8" });
  };

  const matching = run('APP_DOMAIN=office.acme.io\r\nNEXT_PUBLIC_APP_URL="https://office.acme.io/" # old\r\nNEXT_PUBLIC_LIVEKIT_URL=wss://livekit.acme.io\r\n');
  assert.equal(matching.status, 0, matching.stderr);
  assert.equal(matching.stderr.match(/^notice\[PUBLIC_URL_IGNORED\]/gm)?.length, 2, matching.stderr);
  assert.match(matching.stderr, /Fix: delete the NEXT_PUBLIC_APP_URL line/);
  // Added by a coverage audit.
  // Value: protects=a matching leftover line spelled the other ways .env files allow is only a
  // notice; fails_when=the parser keeps an unquoted trailing comment, an export prefix or single
  // quotes, reads no host and refuses the deploy; why_new=only a double-quoted line was checked;
  // seam=none; no_claim=every shell quoting form (escapes, multi-line values)
  const spelled = run("export NEXT_PUBLIC_APP_URL='https://office.acme.io'\nNEXT_PUBLIC_LIVEKIT_URL=wss://livekit.acme.io # old\n");
  assert.equal(spelled.status, 0, spelled.stderr);
  assert.equal(spelled.stderr.match(/^notice\[PUBLIC_URL_IGNORED\]/gm)?.length, 2, spelled.stderr);

  const elsewhere = run("NEXT_PUBLIC_APP_URL=https://app.acme.io\n");
  assert.notEqual(elsewhere.status, 0);
  assert.match(elsewhere.stderr, /^error\[PROD_ENV_LEGACY_URL\]: NEXT_PUBLIC_APP_URL in \.env\.production points at https:\/\/app\.acme\.io but the app now uses https:\/\/office\.acme\.io \(from APP_DOMAIN\)/m);
  assert.match(elsewhere.stderr, /^Fix: if people open app\.acme\.io, set APP_DOMAIN=app\.acme\.io/m);

  assert.deepEqual(checkLegacyUrls("# NEXT_PUBLIC_APP_URL=https://app.acme.io\nNEXT_PUBLIC_LIVEKIT_URL=\n", { APP_DOMAIN: "office.acme.io" }),
    { notices: [], mismatches: [] }, "a commented or empty line is no leftover");

  // Found in review: a line Compose used to resolve, and one on another port or scheme.
  const domains = { APP_DOMAIN: "office.acme.io", LIVEKIT_DOMAIN: "livekit.acme.io" };
  assert.deepEqual(checkLegacyUrls("NEXT_PUBLIC_APP_URL=https://${APP_DOMAIN}\nNEXT_PUBLIC_LIVEKIT_URL=wss://$LIVEKIT_DOMAIN:443\n", domains).mismatches, [],
    "a reference Compose resolved to the domain is still only a notice");
  const unresolvable = checkLegacyUrls("NEXT_PUBLIC_APP_URL=https://${OLD_HOST}\n", domains);
  assert.deepEqual(unresolvable.mismatches, []);
  assert.match(unresolvable.notices[0], /could not be compared with APP_DOMAIN/);
  const elsewherePort = checkLegacyUrls("NEXT_PUBLIC_LIVEKIT_URL=wss://livekit.acme.io:7443\nNEXT_PUBLIC_APP_URL=http://office.acme.io\n", domains);
  assert.deepEqual(elsewherePort.mismatches.map(({ name, origin, expected }) => [name, origin, expected]), [
    ["NEXT_PUBLIC_APP_URL", "http://office.acme.io", "https://office.acme.io"],
    ["NEXT_PUBLIC_LIVEKIT_URL", "wss://livekit.acme.io:7443", "wss://livekit.acme.io"],
  ], "another scheme or port is refused, because the app now uses the domain on the default port");
  const portRun = run("NEXT_PUBLIC_LIVEKIT_URL=wss://livekit.acme.io:7443\n");
  assert.notEqual(portRun.status, 0);
  assert.match(portRun.stderr, /^Fix: make wss:\/\/livekit\.acme\.io reach this install/m);

  // Found in review: .env.production may be a symlink to a file outside what the
  // check container sees. The leftover lines are advice, so only they are skipped.
  const linked = path.join(directory, "linked.env");
  symlinkSync(path.join(directory, "outside", ".env.production"), linked);
  const unreadable = spawnSync(process.execPath, [script, "--raw-env", linked], { input: JSON.stringify(composeConfig(real)), encoding: "utf8" });
  assert.equal(unreadable.status, 0, unreadable.stderr);
  assert.match(unreadable.stderr, /^warning\[PROD_ENV_RAW_ENV_UNREADABLE\]: .*were not checked; everything else was/m);
  // Carried from review: a path that names nothing is a typo in the command, not an unreadable file.
  const mistyped = spawnSync(process.execPath, [script, "--raw-env", path.join(directory, "missing")], { input: JSON.stringify(composeConfig(real)), encoding: "utf8" });
  assert.notEqual(mistyped.status, 0);
  assert.match(mistyped.stderr, /^error\[PROD_ENV_UNREADABLE\]: .*missing does not exist/m);
  // Found in review: a file that exists but cannot be reached (a permission) is unreadable, not missing.
  if (process.getuid?.() !== 0) {
    const locked = path.join(directory, "locked");
    mkdirSync(locked);
    writeFileSync(path.join(locked, ".env.production"), "NEXT_PUBLIC_APP_URL=https://office.acme.io\n");
    chmodSync(locked, 0o000);
    try {
      const denied = spawnSync(process.execPath, [script, "--raw-env", path.join(locked, ".env.production")], { input: JSON.stringify(composeConfig(real)), encoding: "utf8" });
      assert.equal(denied.status, 0, denied.stderr);
      assert.match(denied.stderr, /^warning\[PROD_ENV_RAW_ENV_UNREADABLE\]/m);
    } finally {
      chmodSync(locked, 0o755);
    }
  }
  const unreadableAndWrong = spawnSync(process.execPath, [script, "--raw-env", linked],
    { input: JSON.stringify(composeConfig({ ...real, LIVEKIT_API_KEY: "replace-with-x" })), encoding: "utf8" });
  assert.notEqual(unreadableAndWrong.status, 0, "the rest of the check still refuses");

  const bare = spawnSync(process.execPath, [script, "--raw-env"], { input: JSON.stringify(composeConfig(real)), encoding: "utf8" });
  assert.notEqual(bare.status, 0);
  assert.match(bare.stderr, /^error\[PROD_ENV_USAGE\]: --raw-env needs the path/m);
});

// Value: protects=a leftover line written with Compose references is compared with what Compose
// would have made of it, not with its raw text; fails_when=references resolve one level only,
// :+ / - / :? forms are misread, or single-quoted text is interpolated; why_new=found in review
// (nested references refused valid deploys); seam=none; no_claim=Compose's own parser (forms above only)
test("leftover lines resolve Compose references the way Compose does before they are compared", () => {
  const domains = { APP_DOMAIN: "office.acme.io", LIVEKIT_DOMAIN: "livekit.acme.io" };
  const verdict = (text) => {
    const { notices, mismatches } = checkLegacyUrls(text, domains);
    return mismatches.length ? `mismatch ${mismatches.map(({ origin }) => origin).join(" ")}` : notices.map((n) => /could not be compared/.test(n) ? "unknown" : "notice").join(" ");
  };
  assert.equal(verdict("PUBLIC_HOST=${APP_DOMAIN}\nNEXT_PUBLIC_APP_URL=https://${PUBLIC_HOST}\n"), "notice", "a chained reference");
  assert.equal(verdict("A=office\nB=${A}.acme.io\nNEXT_PUBLIC_APP_URL=https://$B\n"), "notice", "a reference built from an earlier one");
  assert.equal(verdict("URL=x\nNEXT_PUBLIC_APP_URL=${URL:+https://office.acme.io}\n"), "notice", ":+ gives the alternative when set");
  assert.equal(verdict("NEXT_PUBLIC_APP_URL=https://${NOPE:-${APP_DOMAIN}}\n"), "notice", "a default holding a reference");
  assert.equal(verdict("EMPTY=\nNEXT_PUBLIC_APP_URL=https://${EMPTY:-office.acme.io}\n"), "notice", ":- treats empty as unset");
  assert.equal(verdict("NEXT_PUBLIC_APP_URL=https://${NOPE:?required}\n"), "unknown", ":? on an unset name cannot be compared");
  assert.equal(verdict("NEXT_PUBLIC_APP_URL='https://${APP_DOMAIN}'\n"), "mismatch https://${app_domain}", "single quotes keep the text literal");
  assert.equal(verdict("HOST=elsewhere.io\nNEXT_PUBLIC_APP_URL=https://${HOST}\n"), "mismatch https://elsewhere.io", "a reference to another host is still refused");
  // Carried from review of the first change.
  assert.equal(verdict("BASE=${FROM_SHELL}\nNEXT_PUBLIC_APP_URL=https://${BASE:-old.co}\n"), "unknown",
    "an earlier line nothing resolves stays unresolved instead of picking the default");
  assert.equal(verdict("BASE=${FROM_SHELL}\nNEXT_PUBLIC_APP_URL=${BASE:+https://elsewhere.io}\n"), "unknown",
    "nor does it count as set for :+");
  // Added by a coverage audit.
  // Value: protects=a bare $NAME reference to an unresolved earlier line stays unresolved;
  // fails_when=the bare-reference null guard is dropped and the line reads as https://null;
  // why_new=the rows above cover only ${...} forms; seam=none; no_claim=none beyond protects
  assert.equal(verdict("BASE=${FROM_SHELL}\nNEXT_PUBLIC_APP_URL=https://$BASE\n"), "unknown",
    "nor does a bare $NAME reference to it");
  assert.equal(verdict("APP_DOMAIN=old.acme.io\nNEXT_PUBLIC_APP_URL=https://${APP_DOMAIN}\n"), "notice",
    "what Compose resolved for a domain (shell included) wins over the file's own line, as in Compose");
  assert.equal(verdict("NEXT_PUBLIC_LIVEKIT_URL=https://livekit.acme.io\n"), "notice", "the LiveKit client treats https:// as wss://");
  assert.equal(verdict("NEXT_PUBLIC_LIVEKIT_URL=http://livekit.acme.io\n"), "mismatch ws://livekit.acme.io", "but http:// is ws://, not wss://");
  // Found in review: a domain with a port is a PROD_ENV_DOMAIN error, so it gets a notice here, not a
  // second, contradictory error naming the port as the address.
  for (const url of ["https://office.acme.io:8443", "https://office.acme.io"]) {
    const ported = checkLegacyUrls(`NEXT_PUBLIC_APP_URL=${url}\n`, { APP_DOMAIN: "office.acme.io:8443" });
    assert.deepEqual([ported.mismatches, ported.notices.length], [[], 1], url);
  }
  // Found in review: a reference to a name an object inherits is unset, not the inherited property.
  assert.equal(verdict("NEXT_PUBLIC_APP_URL=https://${constructor}\n"), "unknown");
  // Value: protects=a domain written as a URL (already a PROD_ENV_DOMAIN error) gets a notice here, not an
  // error naming https://https; fails_when=the expected origin is built by prefixing a scheme to a URL;
  // why_new=found in review (a regression of the port fix); seam=none; no_claim=none beyond protects
  for (const domain of ["https://office.acme.io", "office.acme.io"]) {
    const asUrl = checkLegacyUrls("NEXT_PUBLIC_APP_URL=https://office.acme.io\n", { APP_DOMAIN: domain });
    assert.deepEqual([asUrl.mismatches, asUrl.notices.length], [[], 1], domain);
  }
});

// Value: protects=a domain written as a URL, or with a port Compose never publishes (Caddy serves 80 and
// 443 only), is named as the problem, instead of the app getting https://https://... or an unreachable
// address; fails_when=a scheme, path or port in APP_DOMAIN/LIVEKIT_DOMAIN passes or only reports the
// derived URL; why_new=found in review (the port: two adversarial reviewers); seam=checkComposeConfig;
// no_claim=Caddy's own site-address parsing
test("a domain holding a scheme, path or port is refused as the domain, not as the derived URL", () => {
  for (const [name, value] of [["APP_DOMAIN", "https://office.acme.io"], ["LIVEKIT_DOMAIN", "livekit.acme.io/rtc"],
    ["APP_DOMAIN", "office.acme.io:8443"], ["LIVEKIT_DOMAIN", "livekit.acme.io:7880"]]) {
    const result = checkComposeConfig(composeConfig({ ...real, [name]: value }));
    assert.deepEqual(result.invalid.filter(({ code }) => code === "PROD_ENV_DOMAIN").map(({ name: n }) => n), [name]);
    assert.deepEqual(result.mismatches, [], "no second, misleading report about the derived URL");
  }
});

// Value: protects=an SMTP_SECURE the sender would refuse stops the deploy and the container start instead
// of stopping all mail, and SMTP_SECURE=none is named as unencrypted; fails_when=the check stops reading
// SMTP_SECURE or reads it differently from the sender; why_new=the TLS modes; seam=checkComposeConfig and
// startCheck; no_claim=the relay's own TLS support
test("SMTP_SECURE must be a mode the sender takes, and none is named as unencrypted", () => {
  for (const value of ["tls", "starttls", "none", "true", "false", "STARTTLS"]) {
    assert.deepEqual(checkComposeConfig(composeConfig({ ...real, SMTP_SECURE: value })).invalid, [], value);
  }
  for (const value of ["ssl", "TRUE", "False"]) {
    const typo = checkComposeConfig(composeConfig({ ...real, SMTP_SECURE: value }));
    assert.deepEqual(typo.invalid.map(({ code }) => code), ["PROD_ENV_SMTP_SECURE"], value);
  }
  const warnings = (env) => checkComposeConfig(composeConfig({ ...real, ...env })).notices.filter((line) => line.startsWith("warning[SMTP_")).map((line) => line.match(/^warning\[(\w+)\]/)[1]);
  assert.deepEqual(warnings({ SMTP_SECURE: "none" }), ["SMTP_NO_TLS"]);
  assert.deepEqual(warnings({ SMTP_PORT: "465", SMTP_SECURE: "false" }), ["SMTP_TLS_OPTIONAL", "SMTP_PORT_MODE"]);
  assert.deepEqual(warnings({ SMTP_PORT: "587", SMTP_SECURE: "starttls" }), []);
  assert.deepEqual(checkComposeConfig(composeConfig({ ...real, SMTP_PORT: "smtp" })).invalid.map(({ code }) => code), ["PROD_ENV_SMTP_PORT"]);
  // Found in review: the check reads the settings the way the sender does. A value that reaches the app
  // with literal quotes, or a user without a password, passes neither.
  assert.deepEqual(checkComposeConfig(composeConfig({ ...real, SMTP_SECURE: '"starttls"' })).invalid.map(({ code }) => code), ["PROD_ENV_SMTP_SECURE"]);
  const noPassword = checkComposeConfig(composeConfig({ ...real, SMTP_PASSWORD: "" })).invalid;
  assert.deepEqual(noPassword.map(({ name, code }) => [name, code]), [["SMTP_PASSWORD", "PROD_ENV_SMTP_AUTH"]]);
  // Found in review: at container start a bad setting only warns, so an update that skipped the deploy
  // check loses mail, not the whole app.
  const lines = [];
  assert.equal(startCheck({ ...real, APP_URL: "https://office.acme.io", LIVEKIT_URL: "wss://livekit.acme.io", SMTP_SECURE: "ssl" }, (line) => lines.push(line)), true, lines.join("\n"));
  assert.ok(lines.some((line) => /^warning\[PROD_ENV_SMTP_SECURE\]: SMTP_SECURE .*cannot send mail/.test(line)), lines.join("\n"));
});

// Value: protects=a candidate flag left in .env.production stops the deploy instead of running production
// without the call-access sweep; fails_when=the check stops reading HUDDLECAFE_CANDIDATE; why_new=found in
// review; seam=checkComposeConfig; no_claim=the update CLI, which sets the flag only for its candidate
test("the deploy check refuses a candidate flag left behind", () => {
  assert.deepEqual(checkComposeConfig(composeConfig({ ...real, HUDDLECAFE_CANDIDATE: "1" })).invalid.map(({ code }) => code), ["PROD_ENV_CANDIDATE"]);
  assert.deepEqual(checkComposeConfig(composeConfig({ ...real, HUDDLECAFE_CANDIDATE: "" })).invalid, []);
});

// Value: protects=the maintainer's deploy (scripts/deploy.sh, no CI harness) refuses Caddy's CI-only setting, which
// becomes Caddy configuration, while the CLI's own check (which judges it against the harness itself) is unchanged;
// fails_when=a deploy starts production with it, or the CLI's check starts refusing it in CI; why_new=found in
// review (round 3 of the real-Docker job's pull request); seam=checkComposeConfig and deploy.sh's text;
// no_claim=the deploy over SSH
test("the maintainer's deploy refuses Caddy's CI-only setting", () => {
  const withCaddy = (value) => { const config = composeConfig(real); config.services.caddy = { environment: { APP_DOMAIN: "office.acme.io", HUDDLECAFE_CADDY_GLOBAL: value } }; return config; };
  assert.deepEqual(checkComposeConfig(withCaddy("local_certs"), { refuseCaddyGlobal: true }).invalid.map(({ code }) => code), ["PROD_ENV_CADDY_GLOBAL"]);
  assert.deepEqual(checkComposeConfig(withCaddy(""), { refuseCaddyGlobal: true }).invalid, []);
  assert.deepEqual(checkComposeConfig(withCaddy("local_certs")).invalid, [], "the CLI's check leaves it to the CLI");
  assert.match(readFileSync("scripts/deploy.sh", "utf8"), /check-production-env\.mjs --raw-env \$PROD_DIR\/\.env\.production --refuse-caddy-global"/);
});
