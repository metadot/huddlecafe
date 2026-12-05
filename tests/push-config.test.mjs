import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

function loadSource(relativePath, dependencies = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name), sourceModule, sourceModule.exports,
  );
  return sourceModule.exports;
}

const KEYS = ["NODE_ENV", "DATABASE_PATH", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT", "SMTP_FROM"];

/** A fresh module and data directory, with the environment restored afterwards. */
function setup(t, env) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "huddlecafe-vapid-"));
  const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  Object.assign(process.env, { DATABASE_PATH: path.join(directory, "dropin.db"), ...env });
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { directory, file: path.join(directory, "vapid.json"), load: () => loadSource("src/lib/push/config.ts") };
}

// Value: protects=production gets working, stable push keys with no manual step; fails_when=a deploy has push off, or a restart makes a new pair and silently ends every subscription; why_new=keys were manual; seam=temporary data directory; no_claim=volume backups
test("production generates a key pair once, keeps it private on the data volume, and reuses it", (t) => {
  const s = setup(t, { NODE_ENV: "production", SMTP_FROM: "Huddle Cafe <noreply@example.com>" });
  const first = s.load().getPushConfig();
  assert.match(first.publicKey, /^[A-Za-z0-9_-]{87}$/);
  assert.match(first.privateKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first.subject, "mailto:noreply@example.com");
  assert.equal(statSync(s.file).mode & 0o777, 0o600, "the private key is readable by the app alone");
  const again = s.load().getPushConfig();
  assert.deepEqual(again, first, "a restart (a fresh module) reads the same pair back");
  assert.deepEqual(JSON.parse(readFileSync(s.file, "utf8")), { publicKey: first.publicKey, privateKey: first.privateKey });
});

test("environment keys override the stored pair, and half a pair turns push off", (t) => {
  const s = setup(t, { NODE_ENV: "production", VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv" });
  assert.deepEqual(s.load().getPushConfig(), { publicKey: "pub", privateKey: "priv", subject: "mailto:noreply@huddlecafe.local" });
  assert.throws(() => statSync(s.file), /ENOENT/, "nothing is generated when the environment supplies the pair");
  delete process.env.VAPID_PRIVATE_KEY;
  assert.equal(s.load().getPushConfig(), null, "never completes half a configured pair");
  assert.throws(() => statSync(s.file), /ENOENT/);
});

test("development keeps its committed pair and writes nothing", (t) => {
  const s = setup(t, { NODE_ENV: "development" });
  assert.equal(s.load().getPushConfig().publicKey, "BEAfLUF4HE5mt-yvFbF2Xylx3z2azf8pgbAFi-WwSbzvNEctV8W10CZUnMavxa87W6iw95dGKdnseVxBjvpfU3k");
  assert.throws(() => statSync(s.file), /ENOENT/);
});

test("a damaged key file turns push off instead of replacing the pair", (t) => {
  const s = setup(t, { NODE_ENV: "production" });
  writeFileSync(s.file, "{ not json");
  const errors = t.mock.method(console, "error", () => {});
  assert.equal(s.load().getPushConfig(), null);
  assert.equal(readFileSync(s.file, "utf8"), "{ not json", "a new pair would silently end every subscription");
  assert.equal(errors.mock.callCount(), 1);
});

// Value: protects=a key file that cannot sign pushes turns push off loudly instead of failing every send; fails_when=garbage or a mismatched pair is cached as working; why_new=found in review of key generation; seam=temporary data directory; no_claim=none
test("a key file that is not a real matching pair turns push off and is kept", (t) => {
  const s = setup(t, { NODE_ENV: "production" });
  const good = s.load().getPushConfig();
  const other = (() => { const o = setup(t, { NODE_ENV: "production" }); return o.load().getPushConfig(); })();
  for (const pair of [
    { publicKey: "", privateKey: "" },
    { publicKey: "not-a-key", privateKey: good.privateKey },
    { publicKey: good.publicKey, privateKey: other.privateKey },
  ]) {
    process.env.DATABASE_PATH = path.join(s.directory, "dropin.db");
    writeFileSync(s.file, JSON.stringify(pair));
    const errors = t.mock.method(console, "error", () => {});
    assert.equal(s.load().getPushConfig(), null, JSON.stringify(pair).slice(0, 60));
    assert.equal(errors.mock.callCount(), 1);
    errors.mock.restore();
    assert.deepEqual(JSON.parse(readFileSync(s.file, "utf8")), pair, "never replaced");
  }
});

