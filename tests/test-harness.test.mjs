import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { installHooks } from "../scripts/cli/install.mjs";
import { checkRelease } from "../scripts/cli/install-checks.mjs";
import { RELEASE_ORIGIN, releaseOrigin, testHarness } from "../scripts/cli/test-harness.mjs";
import { fetchRelease } from "../scripts/cli/update.mjs";

// The test harness (scripts/cli/test-harness.mjs): switches for the real-Docker CI job, which
// exist only while <config dir>/test-harness exists. Without the file, every switch is the
// production value; with a malformed one, the CLI refuses rather than guess.

function configDir(t, harness = null, mode = 0o600) {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-harness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (harness !== null) {
    writeFileSync(path.join(dir, "test-harness"), harness);
    chmodSync(path.join(dir, "test-harness"), mode);
  }
  return { HC_CONFIG_DIR: dir };
}

const code = (fn) => { try { fn(); return null; } catch (error) { return error.code; } };

// Value: protects=a real server (no test-harness file) downloads releases from GitHub and nothing else changes;
// the CI file's three settings are read; an unknown key, a disallowed origin or a file others can write is refused
// (HC_TEST_HARNESS) instead of half-applied; fails_when=the switches apply without the file, a typo is ignored, or a
// plain-http origin other than 127.0.0.1 is accepted; why_new=the CI job's switches; seam=temp config dir;
// no_claim=none beyond protects
test("without the harness file every switch is the production value; a bad file is refused", (t) => {
  const none = configDir(t);
  assert.equal(testHarness(none), null);
  assert.equal(releaseOrigin(none), RELEASE_ORIGIN);
  assert.equal(RELEASE_ORIGIN, "https://github.com/metadot/huddlecafe");

  const ci = configDir(t, "# CI only\nRELEASE_ORIGIN=http://127.0.0.1:8099/\nTLS=hostname-only\nCADDY=local_certs\n");
  assert.deepEqual({ ...testHarness(ci), file: null }, { file: null, origin: "http://127.0.0.1:8099", tls: "hostname-only", caddy: "local_certs" });
  assert.equal(releaseOrigin(ci), "http://127.0.0.1:8099");
  assert.equal(releaseOrigin(configDir(t, "TLS=hostname-only\n")), RELEASE_ORIGIN, "only the settings the file names change");

  // Release rehearsal (10e): the installed release's own origin, after the harness and before the default.
  const rehearsal = "https://github.com/example-owner/huddlecafe-rehearsal";
  assert.equal(releaseOrigin(none, rehearsal), rehearsal, "the installed release's origin");
  assert.equal(releaseOrigin(none, undefined), RELEASE_ORIGIN, "none recorded: the public repository");
  assert.equal(releaseOrigin(ci, rehearsal), "http://127.0.0.1:8099", "the harness's server comes first");
  for (const bad of ["http://github.com/a/b", "https://github.com.example/a/b", "https://github.com/a/b/c", "https://example.com/a/b", "https://github.com/a/b\nx"]) {
    assert.equal(code(() => releaseOrigin(none, bad)), "HC_RELEASE_ORIGIN", `${JSON.stringify(bad)} is refused, never followed`);
  }

  assert.equal(code(() => testHarness(configDir(t, "RELEASE_ORGIN=http://127.0.0.1:8099\n"))), "HC_TEST_HARNESS", "a misspelt key");
  assert.equal(code(() => testHarness(configDir(t, "RELEASE_ORIGIN=http://releases.example.org\n"))), "HC_TEST_HARNESS", "plain http off this host");
  assert.equal(code(() => testHarness(configDir(t, "TLS=off\n"))), "HC_TEST_HARNESS", "only hostname-only");
  assert.equal(code(() => testHarness(configDir(t, "CADDY=local_certs\n", 0o666))), "HC_TEST_HARNESS", "writable by others");
  assert.equal(code(() => testHarness(configDir(t, "RELEASE_ORIGIN=https://releases.example.org\n"))), "HC_TEST_HARNESS", "found in review: only this host serves releases");
  const linked = configDir(t);
  const target = path.join(configDir(t, "TLS=hostname-only\n").HC_CONFIG_DIR, "test-harness");
  symlinkSync(target, path.join(linked.HC_CONFIG_DIR, "test-harness"));
  assert.equal(code(() => testHarness(linked)), "HC_TEST_HARNESS", "found in review: a link to a file elsewhere is not the file");
  const owned = configDir(t, "TLS=hostname-only\n");
  const realUid = process.getuid;
  process.getuid = () => realUid.call(process) + 1;
  try { assert.equal(code(() => testHarness(owned)), "HC_TEST_HARNESS", "found in review: a file another user owns"); } finally { process.getuid = realUid; }
  const unreadable = configDir(t);
  mkdirSync(path.join(unreadable.HC_CONFIG_DIR, "test-harness"));
  assert.equal(code(() => testHarness(unreadable)), "HC_TEST_HARNESS", "there but not a readable file");
});

// Value: protects=an update downloads the release from the harness's local server in CI and from GitHub everywhere
// else; fails_when=update ignores the harness (CI cannot test it) or uses it without the file; why_new=the CI job's
// release origin; seam=fetchText stand-in that records URLs; no_claim=a real download
test("an update fetches its release from GitHub, or from the harness's local server", async (t) => {
  for (const [env, origin] of [[configDir(t), RELEASE_ORIGIN], [configDir(t, "RELEASE_ORIGIN=http://127.0.0.1:8099\n"), "http://127.0.0.1:8099"]]) {
    const urls = [];
    const context = { env, hooks: { fetchText: async (url) => { urls.push(url); return null; } } };
    await assert.rejects(fetchRelease(context, "v0.2.1"), (error) => error.code === "HC_UPDATE_RELEASE" && error.message.includes(origin));
    assert.deepEqual(urls, [`${origin}/releases/download/v0.2.1/SHA256SUMS`]);
  }
});

function certificate(t, name) {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-cert-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${name}`,
    "-addext", `subjectAltName=DNS:${name}`, "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  return { key: readFileSync(path.join(dir, "key.pem")), cert: readFileSync(path.join(dir, "cert.pem")) };
}

// Value: protects=the HTTPS checks keep full certificate verification on a real server; with TLS=hostname-only (CI,
// Caddy's own CA) they accept any issuer but still refuse a certificate for another name; fails_when=verification is
// loosened without the file, CI cannot pass the check, or a wrong-name certificate passes; why_new=the CI job's TLS
// switch; seam=a local HTTPS server with a self-signed certificate (openssl); no_claim=a public CA chain
test("the HTTPS probe verifies certificates, unless the harness asks for the name only", async (t) => {
  let requests = 0;
  const srv = https.createServer(certificate(t, "app.test"), (_request, response) => { requests += 1; response.end('{"ok":true}'); });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const { port } = srv.address();
  const saved = process.env.HC_CONFIG_DIR;
  t.after(() => { if (saved === undefined) delete process.env.HC_CONFIG_DIR; else process.env.HC_CONFIG_DIR = saved; });

  process.env.HC_CONFIG_DIR = configDir(t).HC_CONFIG_DIR;
  const strict = await installHooks.probe(`https://app.test:${port}/api/health`, { host: "app.test" });
  assert.equal(strict.error, "DEPTH_ZERO_SELF_SIGNED_CERT", "a real server refuses a certificate no CA signed");

  process.env.HC_CONFIG_DIR = configDir(t, "TLS=hostname-only\n").HC_CONFIG_DIR;
  assert.deepEqual(await installHooks.probe(`https://app.test:${port}/api/health`, { host: "app.test" }), { ok: true, status: 200, body: { ok: true } });
  const wrong = await installHooks.probe(`https://other.test:${port}/api/health`, { host: "other.test", cookie: "hc_probe=secret", token: "secret" });
  assert.equal(wrong.error, "ERR_TLS_CERT_ALTNAME_INVALID", "the name is still checked");
  assert.equal(requests, 1, "found in review: a certificate for another name never receives the request, its cookie or its token");
  // The caller's environment decides, not the process's (found in review).
  process.env.HC_CONFIG_DIR = configDir(t).HC_CONFIG_DIR;
  assert.deepEqual(await installHooks.probe(`https://app.test:${port}/api/health`, { host: "app.test", env: configDir(t, "TLS=hostname-only\n") }), { ok: true, status: 200, body: { ok: true } });
});

// Value: protects=Caddy's global options are empty unless the CI harness sets HUDDLECAFE_CADDY_GLOBAL, so a real install
// keeps automatic public certificates; a release may name images in a registry with a port (the CI job's local
// registry); fails_when=the Caddyfile hard-codes local_certs, Compose stops passing the variable or defaults it, or a
// port-qualified digest is refused; why_new=the CI job's Caddy and registry switches; seam=file text and checkRelease;
// no_claim=Caddy's parse of the block (checked with the pinned Caddy image when written: empty adapts to automatic
// HTTPS, local_certs to the internal issuer)
test("Caddy's global options come only from the harness variable, and images may come from a registry with a port", () => {
  const caddyfile = readFileSync("Caddyfile", "utf8");
  assert.match(caddyfile, /^(?:#[^\n]*\n)*\{\n\t\{\$HUDDLECAFE_CADDY_GLOBAL\}\n\}\n/, "the first block is the global options, filled only from the variable");
  const directives = caddyfile.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(directives, /local_certs|tls internal|acme_ca/, "nothing else changes how certificates are issued");
  const compose = readFileSync("docker-compose.production.yml", "utf8");
  assert.match(compose, /^ {6}HUDDLECAFE_CADDY_GLOBAL: \$\{HUDDLECAFE_CADDY_GLOBAL:-\}$/m, "passed through, empty by default");

  const digest = `sha256:${"a".repeat(64)}`;
  const release = (app) => ({ tag: "v0.2.0", commit: "0".repeat(40), images: { app, cli: `ghcr.io/metadot/huddlecafe-cli@${digest}`, livekit: `docker.io/livekit/livekit-server:v1.13.11@${digest}`, caddy: `docker.io/library/caddy@${digest}`, redis: `docker.io/library/redis@${digest}` } });
  assert.ok(checkRelease(release(`localhost:5000/huddlecafe@${digest}`)));
  assert.ok(checkRelease(release(`ghcr.io/metadot/huddlecafe@${digest}`)));
  assert.equal(code(() => checkRelease(release(`localhost:5000/huddlecafe:latest`))), "HC_NO_RELEASE", "still pinned by digest");
  assert.equal(code(() => checkRelease(release(`localhost:port/huddlecafe@${digest}`))), "HC_NO_RELEASE");
});

// Value: protects=HUDDLECAFE_CADDY_GLOBAL (free-form Caddy configuration) passes only with the CI harness's own value,
// judged on what Compose resolved, in both of Compose's environment shapes, so no env-file syntax or override gets
// it past; fails_when=a value Compose would pass to Caddy is read as unset, or a CI value passes on a real server;
// why_new=found in review (a KEY: value line and an override both got past an env-file parser); seam=checkResolvedCaddy;
// no_claim=Compose's own parsing (the CI job runs real Compose)
test("Caddy's CI setting passes only where the harness names it, as Compose resolved it", async (t) => {
  const { checkResolvedCaddy } = await import("../scripts/cli/test-harness.mjs");
  const real = configDir(t);
  const ci = configDir(t, "CADDY=local_certs\n");
  const config = (environment) => ({ services: { caddy: { environment } } });
  assert.equal(code(() => checkResolvedCaddy(config({ APP_DOMAIN: "x", HUDDLECAFE_CADDY_GLOBAL: "" }), "x", real)), null, "empty is a real install");
  assert.equal(code(() => checkResolvedCaddy(config({ APP_DOMAIN: "x" }), "x", real)), null);
  assert.equal(code(() => checkResolvedCaddy({ services: {} }, "x", real)), null);
  assert.equal(code(() => checkResolvedCaddy(config({ HUDDLECAFE_CADDY_GLOBAL: "local_certs" }), "x", ci)), null);
  assert.equal(code(() => checkResolvedCaddy(config({ HUDDLECAFE_CADDY_GLOBAL: "local_certs" }), "x", real)), "HC_TEST_HARNESS", "a CI backup restored on a real server");
  assert.equal(code(() => checkResolvedCaddy(config({ HUDDLECAFE_CADDY_GLOBAL: "admin 0.0.0.0:2019" }), "x", ci)), "HC_TEST_HARNESS", "only the harness's own value");
  assert.equal(code(() => checkResolvedCaddy(config(["APP_DOMAIN=x", "HUDDLECAFE_CADDY_GLOBAL=debug"]), "x", ci)), "HC_TEST_HARNESS", "the list form too");
  assert.equal(code(() => checkResolvedCaddy(config({ HUDDLECAFE_CADDY_GLOBAL: null }), "x", real)), "HC_TEST_HARNESS", "a value Compose left unresolved is not unset");
});

// Value: protects=a release download from the CI harness's local server never follows a redirect (one could move the
// checksums and the root-run command to another host), while downloads from GitHub still follow its redirects;
// fails_when=the harness origin's downloads follow redirects, or GitHub's stop working; why_new=found in review;
// seam=local HTTP servers and the real fetch; no_claim=GitHub's own redirect chain
test("a release download from the harness's server follows no redirect", async (t) => {
  const http = await import("node:http");
  const target = http.createServer((_q, r) => r.end("moved content"));
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  const source = http.createServer((_q, r) => { r.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/x` }); r.end(); });
  await new Promise((resolve) => source.listen(0, "127.0.0.1", resolve));
  t.after(() => { target.close(); source.close(); });
  const origin = `http://127.0.0.1:${source.address().port}`;
  const saved = process.env.HC_CONFIG_DIR;
  t.after(() => { if (saved === undefined) delete process.env.HC_CONFIG_DIR; else process.env.HC_CONFIG_DIR = saved; });
  process.env.HC_CONFIG_DIR = configDir(t, `RELEASE_ORIGIN=${origin}\n`).HC_CONFIG_DIR;
  assert.equal(await installHooks.fetchText(`${origin}/releases/download/v0.2.1/SHA256SUMS`), null, "the redirect is refused");
  process.env.HC_CONFIG_DIR = configDir(t).HC_CONFIG_DIR;
  assert.equal(await installHooks.fetchText(`${origin}/elsewhere`), "moved content", "other downloads still follow redirects");
});
