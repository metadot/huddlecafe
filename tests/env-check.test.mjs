import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readJournal, recordStep } from "../scripts/cli/journal.mjs";
import { CliError } from "../scripts/cli/codes.mjs";
import { keepLastGood, keepLastGoodOrWarn } from "../scripts/cli/env-file.mjs";
import { main } from "../scripts/cli/main.mjs";
import { newOpId } from "../scripts/cli/ops.mjs";

// `huddlecafe status --env-check` against a stand-in docker: the app comes up
// healthy unless the settings it was started with say BROKEN, and the mail test
// answers as the test asks. The files are real.

const COMMIT = "1111111111111111111111111111111111111111";
const GOOD = "APP_DOMAIN=office.example.com\nINSTANCE_ADMINS=ops@example.com, second@example.com\nSMTP_PASSWORD=a-good-smtp-password\n";

function server(t, { lastGood = GOOD, envCheckFails = false, mail = "accepted", rollbackFails = false, servedOk = true, livekitFails = false, restFails = 0, leftovers = () => "", rmFails = false } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-env-check-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const configDir = path.join(base, "etc");
  const installDir = path.join(base, "opt");
  for (const dir of [configDir, installDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(configDir, "install.conf"), `INSTALL_DIR=${installDir}\n`);
  writeFileSync(path.join(installDir, "VERSION"), `tag=v0.2.0\ncommit=${COMMIT}\napp_image=ghcr.io/metadot/app@sha256:${"1".repeat(64)}\n`);
  writeFileSync(path.join(installDir, "docker-compose.production.yml"), "compose\n");
  const envFile = path.join(installDir, ".env.production");
  writeFileSync(envFile, GOOD);
  if (lastGood !== null) writeFileSync(`${envFile}.last-good`, lastGood);
  const calls = [];
  // What the running app was started with.
  let started = GOOD;
  let ups = 0;
  const api = {};
  const run = (program, args) => {
    // Found in review: the program itself failing to run mid-`up` (runProgram throws, as on ENOBUFS).
    if (api.failUp && !api.failed && args.includes("up") && args.includes("--force-recreate")) {
      api.failed = true;
      throw new CliError("HC_COMPOSE_FAILED", "docker could not run: spawnSync docker ENOBUFS");
    }
    // The leftover check before each start (commands.mjs clearInterruptedRecreates): none here.
    if (args[0] === "ps" && args.includes("{{.ID}} {{.Names}} {{.State}}")) return { status: 0, stdout: leftovers(), stderr: "" };
    if (args[0] === "rm" && rmFails) return { status: 1, stdout: "", stderr: "Error response from daemon: removal of container is already in progress\n" };
    calls.push(args);
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    if (args.includes("config")) return ok("{}");
    if (args.includes("scripts/check-production-env.mjs")) {
      return envCheckFails || readFileSync(envFile, "utf8").includes("SMTP_PORT=bad") ? { status: 1, stdout: "", stderr: "PROD_ENV_SMTP_PORT: not a port\n" } : ok();
    }
    if (args.includes("up")) {
      if (!args.includes("app") && restFails > 0) { restFails -= 1; return { status: 1, stdout: "", stderr: "caddy: port is already allocated\n" }; }
      if (args.includes("app")) ups += 1;
      if (rollbackFails && ups > 1) return { status: 1, stdout: "", stderr: "daemon not responding\n" };
      started = readFileSync(envFile, "utf8");
      return ok();
    }
    if (args.includes("scripts/mail-test.mjs")) {
      return ok(`${JSON.stringify(mail === "accepted" ? { result: "accepted", reply: "250", status: "2.0.0" } : { result: "failed", reply: "535", status: "5.7.8", command: "AUTH" })}\n`);
    }
    throw new Error(`unexpected call: ${program} ${args.join(" ")}`);
  };
  let now = 0;
  const hooks = {
    now: () => now, sleep: async (ms) => { now += ms; },
    probe: async (url) => {
      if (started.includes("BROKEN")) return { error: "ECONNREFUSED" };
      if (url.startsWith("https:") && !servedOk) return { error: "CERT_HAS_EXPIRED" };
      if (url.includes("/twirp/") && livekitFails) return { error: "HTTP 401", status: 401 };
      return { ok: true, status: 200, body: { ok: true, commit: COMMIT } };
    },
  };
  const lines = { err: "" };
  const out = { line: (l) => { lines.err += `${l}\n`; }, error: (code, message, fix) => { lines.err += `error[${code}]: ${message}\n${fix ? `Fix: ${fix}\n` : ""}`; }, mark: { ok: "OK", fail: "FAIL", warn: "WARN" } };
  const check = async (args = [], { between = () => {} } = {}) => {
    const op = newOpId("status");
    const env = { HC_CONFIG_DIR: configDir };
    const stdout = { write: () => {} };
    const planned = await main(["status", "--env-check", ...(args.includes("--no-yes") ? args.filter((a) => a !== "--no-yes") : ["--yes", ...args]), "--phase", "plan", "--op", op], { env, run, out, stdout, hooks });
    if (planned !== 0) return planned;
    between();
    return main(["status", "--env-check", "--phase", "execute", "--op", op], { env, run, out, stdout, hooks });
  };
  return Object.assign(api, { configDir, installDir, envFile, calls, lines, check, edit: (text) => writeFileSync(envFile, text) });
}

const restarts = (s) => s.calls.filter((args) => args.includes("up") && args.includes("app")).length;

// Value: protects=edited settings that pass the deploy check restart the app, become the last good settings, and a
// test email goes to the first instance admin (or --email); fails_when=the app is not recreated, the last good copy
// is not kept, or the mail test goes elsewhere; why_new=manual mail repair (spec); seam=stand-in docker;
// no_claim=SMTP itself
test("status --env-check restarts the app with the edited settings and sends a test email", async (t) => {
  const s = server(t);
  const edited = `${GOOD}SMTP_PORT=587\n`;
  s.edit(edited);
  assert.equal(await s.check(), 0, s.lines.err);
  assert.ok(s.calls.some((args) => args.join(" ").includes("up -d --force-recreate app")));
  assert.ok(s.calls.some((args) => args.join(" ").endsWith("up -d")), "found in review: services whose settings changed are recreated too");
  assert.equal(readFileSync(`${s.envFile}.last-good`, "utf8"), edited);
  assert.equal(statSync(`${s.envFile}.last-good`).mode & 0o777, 0o600);
  const mail = s.calls.find((args) => args.includes("scripts/mail-test.mjs"));
  assert.equal(mail[mail.indexOf("--to") + 1], "ops@example.com");
  assert.match(s.lines.err, /OK The SMTP server accepted the message \(250 2\.0\.0\)\. Look for it at ops@example\.com/);
  assert.equal(readJournal(s.configDir), null);
  await s.check(["--email", "other@example.com"]);
  const second = s.calls.filter((args) => args.includes("scripts/mail-test.mjs")).at(-1);
  assert.equal(second[second.indexOf("--to") + 1], "other@example.com");
});

// Value: protects=settings the deploy check refuses change nothing (no restart), with the check's lines masked and
// a fix that names --env-check; another operation's journal refuses; fails_when=refused settings reach the app, or a
// secret is printed; why_new=manual mail repair; seam=stand-ins; no_claim=none
test("status --env-check refuses settings the deploy check refuses, before any restart", async (t) => {
  const s = server(t, { envCheckFails: true });
  assert.equal(await s.check(), 3);
  assert.match(s.lines.err, /error\[HC_ENV_CHECK\]: the deploy check refused the settings \(above\); nothing was changed\.\nFix: Correct \.env\.production as the lines above say, then run sudo huddlecafe status --env-check again/);
  assert.equal(restarts(s), 0);
  const busy = server(t);
  recordStep(busy.configDir, { op: "update", step: "validate" });
  assert.equal(await busy.check(), 11);
  assert.match(busy.lines.err, /an earlier update stopped at step validate/);
  assert.equal(restarts(busy), 0);
});

// Value: protects=settings the app does not come up with are replaced by the last good ones (the edited file kept as
// .env.production.failed-<time>), the app restarted with them, exit 10; with no earlier settings exit 6; a failed
// second start exits 11; fails_when=the app is left down with bad settings while good ones exist, or the edit is lost;
// why_new=manual mail repair (spec: rollback on failure); seam=stand-ins; no_claim=none
test("status --env-check puts the last good settings back when the app does not come up", async (t) => {
  const s = server(t);
  s.edit(`${GOOD}BROKEN=1\n`);
  assert.equal(await s.check(), 10, s.lines.err);
  assert.match(s.lines.err, /error\[HC_ENV_ROLLED_BACK\]: the app did not come up with the new settings .*; it runs again with the earlier ones\. Your edited file is kept as .*\.env\.production\.failed-\d{8}T\d{6}Z/);
  assert.equal(readFileSync(s.envFile, "utf8"), GOOD);
  const [failed] = readdirSync(s.installDir).filter((name) => name.startsWith(".env.production.failed-"));
  assert.equal(readFileSync(path.join(s.installDir, failed), "utf8"), `${GOOD}BROKEN=1\n`);
  assert.equal(restarts(s), 2);
  assert.equal(readJournal(s.configDir), null);
  assert.ok(!s.calls.some((args) => args.includes("scripts/mail-test.mjs")));

  const none = server(t, { lastGood: null });
  none.edit(`${GOOD}BROKEN=1\n`);
  assert.equal(await none.check(), 6);
  assert.match(none.lines.err, /error\[HC_START_FAILED\]: the app did not come up with these settings .*, and there are no earlier settings to go back to/);
  assert.equal(readJournal(none.configDir), null);

  const stuck = server(t, { rollbackFails: true });
  stuck.edit(`${GOOD}BROKEN=1\n`);
  assert.equal(await stuck.check(), 11);
  assert.match(stuck.lines.err, /error\[HC_ENV_ROLLBACK_FAILED\]/);
  assert.ok(existsSync(path.join(stuck.configDir, "journal")), "the record stays until a run succeeds");
  assert.ok(!stuck.lines.err.includes("a-good-smtp-password"));
});

// Value: protects=a test email the relay refuses is reported (exit 5) with the relay's codes, the app running with
// the new settings; fails_when=a refused test email reads as success; why_new=manual mail repair; seam=stand-in mail
// test; no_claim=none
test("status --env-check reports a refused test email (exit 5)", async (t) => {
  const s = server(t, { mail: "refused" });
  assert.equal(await s.check(), 5, s.lines.err);
  assert.match(s.lines.err, /error\[HC_ENV_MAIL\]: the app runs with the new settings, but the test email was not sent: The SMTP server refused the message \(535 5\.7\.8, at AUTH\)/);
  assert.equal(readJournal(s.configDir), null);
});

// Value: protects=settings the app runs with but people are not served with (the app host or LiveKit does not answer
// through Caddy) are reported (exit 7) and not kept as the settings to come back to; fails_when=a new domain no one
// reaches becomes last-good; why_new=found in review; seam=stand-in probes; no_claim=DNS and ACME
test("status --env-check keeps settings as good only when people are served with them", async (t) => {
  const s = server(t, { servedOk: false });
  s.edit(`${GOOD}APP_DOMAIN=new.example.com\n`);
  assert.equal(await s.check(), 7, s.lines.err);
  assert.match(s.lines.err, /error\[HC_ENV_NOT_SERVED\]: the app runs with the new settings, but https:\/\/new\.example\.com \(CERT_HAS_EXPIRED\) does not answer yet/);
  assert.equal(readFileSync(`${s.envFile}.last-good`, "utf8"), GOOD, "the earlier settings stay the ones to come back to");
});

// Value: protects=LiveKit not answering a signed request keeps the settings from becoming last-good (exit 7) even
// when the test email also fails; Caddy or LiveKit failing to start with the new settings rolls back like the app;
// a last-good copy that cannot be written leaves none rather than an older one; fails_when=LiveKit is unchecked, a
// mail failure hides the unserved outcome, a failed follow-up start keeps the bad settings, or a stale copy stays;
// why_new=found in review; seam=stand-ins and the real file helper; no_claim=LiveKit itself
test("status --env-check checks LiveKit, rolls back a failed Caddy or LiveKit start, and never keeps a stale copy", async (t) => {
  const withLivekit = `${GOOD}LIVEKIT_DOMAIN=rtc.example.com\nLIVEKIT_API_KEY=key1\nLIVEKIT_API_SECRET=a-livekit-secret-value\n`;
  const s = server(t, { lastGood: withLivekit, livekitFails: true, mail: "refused" });
  s.edit(`${withLivekit}SMTP_PORT=2525\n`);
  assert.equal(await s.check(), 7, s.lines.err);
  assert.match(s.lines.err, /error\[HC_ENV_NOT_SERVED\]: the app runs with the new settings, but the call server at https:\/\/rtc\.example\.com \(HTTP 401\) does not answer yet/);
  assert.match(s.lines.err, /error\[HC_ENV_MAIL\]/);
  assert.equal(readFileSync(`${s.envFile}.last-good`, "utf8"), withLivekit);

  const rest = server(t, { restFails: 1 });
  rest.edit(`${GOOD}SMTP_PORT=2525\n`);
  assert.equal(await rest.check(), 10, rest.lines.err);
  assert.match(rest.lines.err, /the other services could not be started: caddy: port is already allocated/);
  assert.equal(readFileSync(rest.envFile, "utf8"), GOOD);

  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-last-good-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, ".env.production.last-good"), "older settings\n");
  assert.equal(keepLastGood(path.join(dir, ".env.production")), false, "the settings file is missing: nothing to copy");
  assert.ok(!existsSync(path.join(dir, ".env.production.last-good")), "no older copy left to come back to");
  const said = [];
  const context = { log: null, out: { line: (l) => said.push(l), mark: { warn: "WARN" } } };
  assert.equal(keepLastGoodOrWarn(context, path.join(dir, ".env.production")), false);
  assert.match(said.join("\n"), /WARN .*\.env\.production\.last-good could not be written, so a failed status --env-check cannot go back/);
});

// Value: protects=a bad --email, no instance admin, and no yes (without a terminal) each stop before any restart; a
// huddlecafe command too old to run --env-check as an operation is named as the problem; fails_when=a refusal comes
// after a restart, or an older command gets a misleading usage error; why_new=found in the final review;
// seam=stand-ins; no_claim=none
test("status --env-check refuses a bad address, no admin and no yes before any restart", async (t) => {
  const s = server(t);
  assert.equal(await s.check(["--email", "not-an-address"]), 2);
  assert.match(s.lines.err, /--email takes the address to send the test email to/);
  const none = server(t);
  none.edit("APP_DOMAIN=office.example.com\n");
  assert.equal(await none.check(), 2);
  assert.match(none.lines.err, /INSTANCE_ADMINS names no address for the test email; pass --email <address>/);
  const unasked = server(t);
  assert.equal(await unasked.check(["--no-yes"]), 2);
  assert.match(unasked.lines.err, /error\[HC_NO_TTY\]/);
  for (const each of [s, none, unasked]) assert.equal(restarts(each), 0);

  const old = server(t);
  const code = await main(["status", "--env-check"], { env: { HC_CONFIG_DIR: old.configDir, HC_SHIM_VERSION: "1" }, run: () => ({ status: 0, stdout: "", stderr: "" }),
    out: { line: () => {}, error: (c, m) => { old.lines.err += `error[${c}]: ${m}\n`; }, mark: {} }, stdout: { write: () => {} } });
  assert.equal(code, 3);
  assert.match(old.lines.err, /error\[HC_SHIM_OLD\]: this huddlecafe command \(version 1\) runs status --env-check as a read-only command/);
});

// Value: protects=settings edited between the plan's check and the restart (while the operator answered or waited for
// the lock) are checked again under the lock, and refused before any restart; fails_when=unchecked settings reach the
// app; why_new=found in the PR review; seam=a file edited between the phases; no_claim=none
test("status --env-check checks the settings again under the lock", async (t) => {
  const s = server(t);
  assert.equal(await s.check([], { between: () => s.edit(`${GOOD}SMTP_PORT=bad\n`) }), 3, s.lines.err);
  assert.match(s.lines.err, /error\[HC_ENV_CHECK\]: the deploy check refused the settings \(above\); nothing was changed/);
  assert.equal(restarts(s), 0);
  assert.equal(readJournal(s.configDir), null);
});

// Value: protects=a started container under a temporary Compose name stops status --env-check under the lock before
// it restarts anything, and a start refused for one never replaces the operator's edited settings; fails_when=the
// refusal is treated as bad settings (the edit moved aside, the last good put back); why_new=found in review (final
// round); seam=a stand-in docker listing; no_claim=Compose's naming
test("status --env-check stops for a started leftover and keeps the edited settings", async (t) => {
  let listed = "";
  const s = server(t, { leftovers: () => listed });
  const edited = `${GOOD}SMTP_PORT=587\n`;
  s.edit(edited);
  assert.equal(await s.check([], { between: () => { listed = "aaa111 3f2a9c1b0d4e_huddlecafe-app-1 exited\n"; } }), 3, s.lines.err);
  assert.match(s.lines.err, /error\[HC_COMPOSE_LEFTOVER\]/);
  assert.equal(restarts(s), 0, "nothing was restarted");
  assert.equal(readFileSync(s.envFile, "utf8"), edited, "the edited settings stay");
  assert.equal(readJournal(s.configDir), null);

  // Found in review: one met only after the app restarted with the new settings goes through the rollback, and the
  // journal stays open, since the services may now run with different settings.
  let late;
  late = server(t, { leftovers: () => (late.calls.some((args) => args.includes("--force-recreate")) ? "aaa111 3f2a9c1b0d4e_huddlecafe-app-1 exited\n" : "") });
  late.edit(edited);
  assert.equal(await late.check(), 11, late.lines.err);
  assert.match(late.lines.err, /error\[HC_ENV_ROLLBACK_FAILED\]/);
  assert.equal(readJournal(late.configDir)?.op, "env-check", "the journal stays open");

  // Found in review: a leftover met only inside the first start, before it ran: one Docker will not remove, or a
  // started one on a retry of an interrupted --env-check. Neither replaces the settings, and the earlier record stays.
  let armed = 0;
  const arm = (text) => () => (armed > 0 && ++armed > 2 ? text : "");
  const stuck = server(t, { leftovers: arm("bbb222 3f2a9c1b0d4e_huddlecafe-app-1 created\n"), rmFails: true });
  stuck.edit(edited);
  assert.equal(await stuck.check([], { between: () => { armed = 1; } }), 1, stuck.lines.err);
  assert.match(stuck.lines.err, /error\[HC_COMPOSE_FAILED\]/);
  assert.equal(readFileSync(stuck.envFile, "utf8"), edited, "the edited settings stay");
  assert.equal(readJournal(stuck.configDir), null);
  armed = 0;
  const retry = server(t, { leftovers: arm("aaa111 3f2a9c1b0d4e_huddlecafe-app-1 exited\n") });
  recordStep(retry.configDir, { op: "env-check", step: "restart", install_dir: retry.installDir });
  retry.edit(edited);
  assert.equal(await retry.check([], { between: () => { armed = 1; } }), 3, retry.lines.err);
  assert.equal(restarts(retry), 0, "nothing was restarted");
  assert.equal(readJournal(retry.configDir)?.op, "env-check", "the earlier interrupted --env-check stays recorded");

  // Found in review: a failure of `up` itself (here the program could not run) is not "nothing started": it rolls back.
  const broken = server(t);
  broken.edit(edited);
  assert.notEqual(await broken.check([], { between: () => { broken.failUp = true; } }), 3, broken.lines.err);
  assert.match(broken.lines.err, /Putting back the settings the app last started with/, "it went through the rollback");
});
