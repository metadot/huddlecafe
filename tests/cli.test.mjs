import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CliError, CODES } from "../scripts/cli/codes.mjs";
import { applyEnvUpdates, asciiDomain, quoteValue, writeEnvUpdates } from "../scripts/cli/env-file.mjs";
import { assertNoUnfinished, finishJournal, readJournal, recordStep } from "../scripts/cli/journal.mjs";
import { main, parseArgs } from "../scripts/cli/main.mjs";
import { newOpId, OP_ID, readPlan, writePlan } from "../scripts/cli/ops.mjs";
import { ask, resultObject } from "../scripts/cli/output.mjs";
import { openRunLog, redact, RUN_LOGS_KEPT, secretValues } from "../scripts/cli/runlog.mjs";
import { spawnSync } from "node:child_process";
import { composeArgs, imageEnvironment, parseKeyValue, readInstall } from "../scripts/cli/state.mjs";
import { compose, parseComposePs } from "../scripts/cli/commands.mjs";
import { cliDoc } from "../scripts/cli/gen-docs.mjs";
import { parseEnvFile } from "../scripts/check-production-env.mjs";

const root = process.cwd();
const mode = (file) => statSync(file).mode & 0o777;

/** An install in a temporary directory: /etc/huddlecafe and /opt/huddlecafe stand-ins. */
function fixture(t, { conf = "", version = "tag=v0.2.0\ncommit=0123456789abcdef0123456789abcdef01234567\napp_image=ghcr.io/metadot/huddlecafe@sha256:aaa\ncli_image=ghcr.io/metadot/huddlecafe-cli@sha256:bbb\n", env = "APP_DOMAIN=office.acme.io\nLIVEKIT_DOMAIN=livekit.acme.io\nINSTANCE_ADMINS=ops@acme.io\nLIVEKIT_API_SECRET=s3cret-value-123456\n" } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-cli-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const configDir = path.join(base, "etc");
  const installDir = path.join(base, "opt");
  mkdirSync(configDir); mkdirSync(installDir);
  writeFileSync(path.join(configDir, "install.conf"), `INSTALL_DIR=${installDir}\n${conf}`);
  if (version !== null) writeFileSync(path.join(installDir, "VERSION"), version);
  writeFileSync(path.join(installDir, "docker-compose.production.yml"), "services: {}\n");
  writeFileSync(path.join(installDir, ".env.production"), env);
  return { base, configDir, installDir, env: { HC_CONFIG_DIR: configDir } };
}

/** A stand-in for docker: answers by subcommand, records every call. */
function fakeDocker(answers = {}) {
  const calls = [];
  const run = (program, args, options = {}) => {
    calls.push({ program, args, env: options.env });
    // compose calls answer by their subcommand; a direct docker call by "docker:<subcommand>".
    const sub = args[0] !== "compose" ? `docker:${args[0]}` : args[args.indexOf("-f") + 2] === "-f" ? args[args.indexOf("-f") + 4] : args[args.indexOf("-f") + 2];
    const answer = answers[sub] ?? { status: 0, stdout: "", stderr: "" };
    return typeof answer === "function" ? answer(args) : answer;
  };
  return { run, calls };
}

function capture() {
  const lines = { out: "", err: "" };
  return {
    lines,
    out: { line: (l) => { lines.err += `${l}\n`; }, error: (code, message) => { lines.err += `error[${code}]: ${message}\n`; }, mark: { ok: "OK", fail: "FAIL", warn: "WARN" } },
    stdout: { write: (text) => { lines.out += text; } },
  };
}

// Value: protects=state files are read as key=value without running them, and the install's images and Compose
// files come from VERSION and install.conf as the spec's precedence says (an override wins and is reported);
// fails_when=a quoted value keeps its quotes, an override is ignored or silent, or the override file is left out;
// why_new=CLI core; seam=temporary state directories; no_claim=Compose itself
test("install state: key=value files, image precedence and the Compose command", (t) => {
  assert.deepEqual(parseKeyValue("# comment\nA=1\n B = \"two words\" \nC='3'\nnot a pair\nD=x=y\n"), { A: "1", B: "two words", C: "3", D: "x=y" });
  const f = fixture(t, { conf: "HUDDLECAFE_CADDY_IMAGE=caddy:2-alpine\nCOMPOSE_PROJECT=office\n" });
  const install = readInstall({ env: f.env });
  assert.equal(install.installDir, f.installDir);
  assert.equal(install.project, "office");
  assert.deepEqual(imageEnvironment(install), {
    env: { HUDDLECAFE_APP_IMAGE: "ghcr.io/metadot/huddlecafe@sha256:aaa", HUDDLECAFE_CADDY_IMAGE: "caddy:2-alpine" },
    overridden: ["HUDDLECAFE_CADDY_IMAGE"],
  });
  assert.deepEqual(composeArgs(install), ["compose", "-p", "office", "--project-directory", f.installDir, "--env-file", path.join(f.installDir, ".env.production"), "-f", path.join(f.installDir, "docker-compose.production.yml")]);
  writeFileSync(path.join(f.installDir, "docker-compose.override.yml"), "services: {}\n");
  assert.deepEqual(composeArgs(install).slice(-2), ["-f", path.join(f.installDir, "docker-compose.override.yml")]);
  const none = fixture(t, { version: null });
  assert.throws(() => readInstall({ env: none.env }), (error) => error.code === "HC_NOT_INSTALLED" && error.exit === 3);
});

// Value: protects=.env.production edits keep every line the operator wrote (unknown keys, comments, order), quote
// values the way Compose reads them back, keep a .bak and mode 600, and refuse what cannot be written safely;
// fails_when=a line is lost or reordered, $ or a quote is mis-escaped, or a newline gets in; why_new=the env
// writer; seam=none; no_claim=Compose's own parser (the quoting follows its documented rules)
test("the env writer edits lines in place and quotes values as Compose reads them", (t) => {
  const before = "# Mail\nSMTP_HOST=smtp.old.example\nUNKNOWN_KEY=keep me\n\nexport SMTP_PORT=25\nSMTP_FROM=\"old@example.com\"\n";
  assert.equal(applyEnvUpdates(before, { SMTP_HOST: "smtp.new.example", SMTP_PORT: "587", SMTP_FROM: null, SMTP_SECURE: "starttls" }),
    "# Mail\nSMTP_HOST='smtp.new.example'\nUNKNOWN_KEY=keep me\n\nSMTP_PORT='587'\nSMTP_SECURE='starttls'\n");
  // Found in review: what is written reads back unchanged through the deploy check's parser.
  for (const value of ['pa"ss\\w$rd ${HOME}', "it's $5", "plain", "tail\\", "it's \"q\" x"]) {
    assert.equal(parseEnvFile(applyEnvUpdates("", { SMTP_PASSWORD: value })).SMTP_PASSWORD, value, value);
  }
  assert.equal(quoteValue("it's"), '"it\'s"');
  // Found in review: hand-written escapes read as Compose reads them; an unknown escape keeps its backslash.
  assert.equal(parseEnvFile('A="ab\\cd"\n').A, "ab\\cd");
  assert.equal(parseEnvFile('B="x\\$HOME"\n').B, "x$HOME");
  assert.equal(parseEnvFile('C="it\\\'s"\n').C, "it\\'s");
  assert.equal(parseEnvFile('D="a\\tb\\\\c\\"d"\n').D, 'a\tb\\c"d');
  // Found in review: a later duplicate would win, and a multi-line value must go whole.
  assert.equal(applyEnvUpdates("A=1\nB=keep\nA=2\n", { A: "3" }), "A='3'\nB=keep\n");
  assert.equal(applyEnvUpdates("A=1\nA=2\n", { A: null }), "");
  assert.equal(applyEnvUpdates('KEY="-----BEGIN\nabc\n-----END"\nB=keep\n', { KEY: "new" }), "KEY='new'\nB=keep\n");
  // Found in review: a line inside another variable's multi-line value is not an assignment of its own.
  assert.equal(applyEnvUpdates('K="line1\nSMTP_HOST=embedded\nend"\nSMTP_HOST=real\n', { SMTP_HOST: "new" }), 'K="line1\nSMTP_HOST=embedded\nend"\nSMTP_HOST=\'new\'\n');
  assert.throws(() => quoteValue("two\nlines"), (error) => error.code === "HC_ENV_VALUE");
  assert.throws(() => applyEnvUpdates("", { "BAD=KEY": "x" }), (error) => error.code === "HC_ENV_VALUE");
  assert.equal(asciiDomain(" Büro.Example "), "xn--bro-hoa.example");
  const f = fixture(t);
  const file = path.join(f.installDir, ".env.production");
  for (let i = 0; i < 7; i++) writeEnvUpdates(file, { SMTP_SECURE: "starttls" }, new Date(Date.UTC(2026, 10, 24, 12, 0, i)));
  assert.equal(mode(file), 0o600);
  const backups = readdirSync(f.installDir).filter((name) => name.startsWith(".env.production.bak-"));
  assert.equal(backups.length, 5, "timestamped backups, the newest five kept");
  assert.ok(backups.every((name) => mode(path.join(f.installDir, name)) === 0o600));
  assert.match(readFileSync(file, "utf8"), /^SMTP_SECURE='starttls'$/m);
  // Found in review: two writes in the same millisecond keep both backups, and a hand-named backup is never pruned.
  writeFileSync(`${file}.bak-mine`, "keep");
  const same = new Date(Date.UTC(2026, 10, 25));
  writeEnvUpdates(file, { A: "1" }, same);
  writeEnvUpdates(file, { A: "2" }, same);
  assert.ok(readdirSync(f.installDir).some((name) => name.endsWith("Z-1")), "a suffix, not an overwrite");
  assert.ok(existsSync(`${file}.bak-mine`));
});

// Value: protects=an operation that stopped part-way blocks every later change, an unreadable journal counts as
// unfinished, and the record is private; fails_when=a missing or corrupt journal reads as clean; why_new=the
// journal; seam=a temporary config dir; no_claim=a reboot itself
test("the journal records steps and blocks later changes until it is finished", (t) => {
  const f = fixture(t);
  assert.equal(readJournal(f.configDir), null);
  assertNoUnfinished(f.configDir);
  recordStep(f.configDir, { op: "update", step: "snapshot", from: "v0.2.0", to: "v0.2.1" });
  assert.equal(mode(path.join(f.configDir, "journal")), 0o600);
  assert.throws(() => assertNoUnfinished(f.configDir), (error) => error.code === "HC_JOURNAL_UNFINISHED" && error.exit === 11 && /update stopped at step snapshot/.test(error.message));
  writeFileSync(path.join(f.configDir, "journal"), "{not json");
  assert.deepEqual(readJournal(f.configDir), { op: "unknown", step: "unknown", unreadable: true });
  finishJournal(f.configDir);
  assertNoUnfinished(f.configDir);
});

// Value: protects=run logs and support output never hold a sign-in token, invite code, session or probe cookie,
// bearer token, a secret from .env.production or an email address; fails_when=a pattern is dropped; why_new=run
// logs; seam=none; no_claim=formats the app does not issue
test("run logs mask tokens, secrets and addresses", () => {
  const secrets = secretValues({ LIVEKIT_API_SECRET: "s3cret-value-123456", ADMIN_API_TOKEN: "t".repeat(40), SMTP_PASSWORD: "short", APP_DOMAIN: "office.acme.io" });
  assert.deepEqual(secrets, ["s3cret-value-123456", "t".repeat(40)], "secret-named values of 8+ characters only");
  const line = `GET https://office.acme.io/auth/verify?token=Abc_123-xyz&x=1 /join/inviteCode9 session=abc; hc_probe=zzz Bearer abc.def ops@acme.io key s3cret-value-123456 ${"t".repeat(40)}`;
  assert.equal(redact(line, secrets), "GET https://office.acme.io/auth/verify?token=<redacted>&x=1 /join/<redacted> session=<redacted>; hc_probe=<redacted> Bearer <redacted> <email> key <secret> <secret>");
});

// Value: protects=a question without a terminal exits 2 naming the flag, and any question in the execute phase
// is a bug that fails; fails_when=a prompt waits on a closed stdin or the execute phase can ask; why_new=the
// no-terminal rule; seam=injected terminal state; no_claim=the shim's -t/-i choice (tests/cli-shim.test.mjs)
test("questions need a terminal and never come in the execute phase", async () => {
  await assert.rejects(ask("Continue?", { flag: "--yes", phase: "plan", isTTY: false, read: async () => "y" }),
    (error) => error.code === "HC_NO_TTY" && error.exit === 2 && /pass --yes instead/.test(error.message));
  await assert.rejects(ask("Continue?", { flag: "--yes", phase: "execute", isTTY: true, read: async () => "y" }),
    (error) => error.code === "HC_PROMPT_IN_EXECUTE");
  assert.equal(await ask("Continue?", { flag: "--yes", phase: "plan", isTTY: true, read: async () => "y" }), "y");
});

// Value: protects=arguments never echo a value in an error, and --help/--version work without an install;
// fails_when=a stray value (an address, a password) is printed, or help needs state; why_new=CLI core; seam=none;
// no_claim=none
test("arguments, help and version", async () => {
  assert.deepEqual(parseArgs(["logs", "--tail", "50", "app", "--follow"]), { command: "logs", positional: ["app"], flags: { tail: "50", follow: true } });
  // Found in review: the old check passed while most of the value still printed.
  assert.throws(() => parseArgs(["status", "--password=hunter2secret"]), (error) => error instanceof CliError && /--password\.$/.test(error.message) && !/hunter|secret/.test(error.message));
  const c = capture();
  assert.equal(await main(["--version"], { env: { HC_CLI_VERSION: "v0.2.0" }, stdout: c.stdout, out: c.out }), 0);
  assert.equal(c.lines.out, "huddlecafe-cli v0.2.0\n");
  assert.equal(await main(["status", "--help"], { env: {}, stdout: c.stdout, out: c.out }), 0);
  assert.equal(await main(["nope"], { env: {}, stdout: c.stdout, out: c.out }), 2);
  assert.equal(await main([], { env: {}, stdout: c.stdout, out: c.out }), 2, "no command is a usage error");
  for (const line of cliDoc().split("\n").filter((l) => !l.startsWith("|") && !l.startsWith("<!--") && !l.startsWith("`huddlecafe`") && !l.startsWith("install") && !l.startsWith("stderr") && !l.startsWith("[") && !l.startsWith("One object") && !l.startsWith("`recovery`") && !l.startsWith("command"))) {
    assert.ok(line.length <= 80, `help fits 80 columns: ${line}`);
  }
});

const PS = `${JSON.stringify({ Service: "app", State: "running", Health: "healthy" })}\n${JSON.stringify({ Service: "caddy", State: "running", Health: "" })}\n${JSON.stringify({ Service: "livekit", State: "exited", Health: "" })}\n`;

// Value: protects=status reads Compose, DNS and certificates and reports an unfinished operation and image
// overrides, as text or as the --json object, and writes a private, redacted run log; fails_when=a part is
// missing, ps output in either format is misread, or the log leaks; why_new=status; seam=a fake docker,
// resolver and certificate check; no_claim=a live server
test("status summarises the install, as text or JSON", async (t) => {
  assert.deepEqual(parseComposePs(`[${PS.trim().split("\n").join(",")}]`), parseComposePs(PS), "an array or one object per line");
  const f = fixture(t, { conf: "PUBLIC_IP=203.0.113.4\nHUDDLECAFE_APP_IMAGE=huddlecafe-app:local\n" });
  recordStep(f.configDir, { op: "update", step: "candidate" });
  mkdirSync(path.join(f.installDir, "backups"));
  writeFileSync(path.join(f.installDir, "backups", "huddlecafe-20261124.tar"), "x");
  // Found in review: a backup still being written (or left by a killed run) is never the last backup.
  const partial = path.join(f.installDir, "backups", ".huddlecafe-20261125T033000Z.tar.gz.partial");
  writeFileSync(partial, "half");
  mkdirSync(path.join(f.configDir, "ops"), { recursive: true });
  writeFileSync(path.join(f.configDir, "ops", "current"), "login-link 2026-11-24T14:05:00.000Z login-link-20261124T140500Z-abcdef\n");
  const docker = fakeDocker({ ps: { status: 0, stdout: PS, stderr: "" }, "docker:ps": { status: 0, stdout: "abc123\n", stderr: "" } });
  const resolve = async (host) => (host === "office.acme.io" ? ["203.0.113.4"] : ["198.51.100.9"]);
  const certificate = async (host) => (host === "office.acme.io" ? { days: 60, reason: null } : { days: null, reason: "ECONNREFUSED" });
  const c = capture();
  assert.equal(await main(["status"], { env: f.env, run: docker.run, resolve, certificate, stdout: c.stdout, out: c.out }), 0);
  assert.match(c.lines.out, /^Huddle Cafe v0\.2\.0 \(0123456789ab\)$/m);
  assert.match(c.lines.out, /An earlier update stopped at step candidate/);
  assert.match(c.lines.out, /huddlecafe login-link is running \(since 14:05 UTC, unit huddlecafe-op-login-link-20261124T140500Z-abcdef\)/, "found in review: status shows a running operation");
  assert.match(c.lines.out, /WARN HUDDLECAFE_APP_IMAGE is overridden/);
  assert.match(c.lines.out, /^OK app: running \(healthy\)$/m);
  assert.match(c.lines.out, /^FAIL livekit: exited$/m);
  assert.match(c.lines.out, /^FAIL redis: not created$/m);
  assert.match(c.lines.out, /^OK office\.acme\.io -> 203\.0\.113\.4$/m);
  assert.match(c.lines.out, /^FAIL livekit\.acme\.io -> 198\.51\.100\.9 \(not 203\.0\.113\.4\)$/m);
  assert.match(c.lines.out, /livekit\.acme\.io certificate: ECONNREFUSED/);
  assert.match(c.lines.out, /^Last backup: huddlecafe-20261124\.tar/m);
  // Found in review: a backup directory the container cannot see is not "none yet".
  const elsewhere = fixture(t, { conf: "BACKUP_DIR=/nonexistent/backups\n" });
  const e = capture();
  await main(["status"], { env: elsewhere.env, run: docker.run, resolve, certificate, stdout: e.stdout, out: e.out });
  assert.match(e.lines.out, /^Last backup: unknown \(\/nonexistent\/backups is not there or not readable\)$/m);
  assert.doesNotMatch(c.lines.out, /test-harness/, "a real install says nothing about the CI harness");
  // The CI job's harness file is named loudly while it exists (scripts/cli/test-harness.mjs).
  writeFileSync(path.join(elsewhere.configDir, "test-harness"), "TLS=hostname-only\n", { mode: 0o600 });
  const h = capture();
  await main(["status"], { env: elsewhere.env, run: docker.run, resolve, certificate, stdout: h.stdout, out: h.out });
  assert.match(h.lines.out, /^FAIL .*\/test-harness is present: it is only for the project's CI job, never a real install\. Remove it\.$/m);
  assert.equal(docker.calls.find((call) => call.args[0] === "compose").env.HUDDLECAFE_APP_IMAGE, "huddlecafe-app:local", "the override reaches Compose");
  // Found in review: a marker whose execute container is gone (killed, a reboot) is not a running operation.
  const stale = fakeDocker({ ps: { status: 0, stdout: PS, stderr: "" }, "docker:ps": { status: 0, stdout: "", stderr: "" } });
  const st = capture();
  await main(["status", "--json"], { env: f.env, run: stale.run, resolve, certificate, stdout: st.stdout, out: st.out });
  assert.equal(JSON.parse(st.lines.out).data.running_operation, null);

  const j = capture();
  assert.equal(await main(["status", "--json"], { env: f.env, run: docker.run, resolve, certificate, stdout: j.stdout, out: j.out }), 0);
  const result = JSON.parse(j.lines.out);
  assert.deepEqual(Object.keys(result), ["operation", "stage", "result", "code", "fix", "recovery", "log", "data"]);
  assert.equal(result.result, "ok");
  assert.equal(result.data.services.length, 4, "found in review: a missing service is listed, not left out");
  assert.deepEqual(result.data.services.at(-1), { service: "redis", state: "not created", health: null });
  assert.equal(result.data.healthy, false);
  assert.equal(result.data.unfinished_operation.op, "update");
  const logs = readdirSync(path.join(f.installDir, "logs"));
  assert.ok(logs.every((name) => /^status-\d{8}T\d{6}Z\.log$/.test(name)));
  assert.equal(mode(path.join(f.installDir, "logs", logs[0])), 0o600);
});

// Value: protects=logs passes the tail, follow and services to Compose and refuses an unknown service or tail;
// fails_when=arguments are dropped or anything reaches Compose unchecked; why_new=logs; seam=a fake docker;
// no_claim=Compose's output
test("logs runs Compose logs with checked arguments", async (t) => {
  const f = fixture(t);
  const docker = fakeDocker();
  const c = capture();
  assert.equal(await main(["logs", "--tail", "20", "--follow", "app"], { env: f.env, run: docker.run, stdout: c.stdout, out: c.out }), 0);
  assert.deepEqual(docker.calls[0].args.slice(-5), ["logs", "--tail", "20", "--follow", "app"]);
  assert.equal(await main(["logs", "mysql"], { env: f.env, run: docker.run, stdout: c.stdout, out: c.out }), 2);
  assert.equal(await main(["logs", "--tail", "lots"], { env: f.env, run: docker.run, stdout: c.stdout, out: c.out }), 2);
  assert.equal(await main(["logs", "--json"], { env: f.env, run: docker.run, stdout: c.stdout, out: c.out }), 2, "no result object to mix with the logs");
});

// Value: protects=login-link runs as an operation: the plan checks the app is up and records the request, the
// execute phase runs the app's script and leaves the link only in the private secret file (never on stdout, in
// the result or in the log), a refusal carries its reason, an unfinished journal stops it, and it cannot run
// outside its phases; fails_when=the link leaks, a refusal reads as success, or the phases can be skipped;
// why_new=login-link and plan/execute; seam=a fake docker; no_claim=the app's script (tests/candidate-maintenance)
test("login-link plans, then executes, and leaves the link only in the secret file", async (t) => {
  const f = fixture(t);
  const opId = newOpId("login-link");
  assert.match(opId, OP_ID);
  const link = { url: "https://office.acme.io/auth/verify?token=SECRETTOKEN1234567890abcdefghij12", email: "ops@acme.io", expires_at: "2026-11-24T12:15:00.000Z" };
  const running = fakeDocker({
    ps: { status: 0, stdout: PS, stderr: "" },
    exec: { status: 0, stdout: `${JSON.stringify(link)}\n`, stderr: "" },
  });
  const c = capture();
  assert.equal(await main(["login-link"], { env: f.env, run: running.run, stdout: c.stdout, out: c.out }), 2, "not outside its phases");
  assert.equal(await main(["login-link", "--email", "ops@acme.io", "--phase", "plan", "--op", opId], { env: f.env, run: running.run, stdout: c.stdout, out: c.out }), 0);
  assert.deepEqual(readPlan(f.configDir, opId), { opId, op: "login-link", email: "ops@acme.io", toFile: false });
  assert.equal(mode(path.join(f.configDir, "ops", `${opId}.json`)), 0o600);
  assert.equal(await main(["login-link", "--json", "--phase", "execute", "--op", opId], { env: f.env, run: running.run, stdout: c.stdout, out: c.out }), 0);
  const execCall = running.calls.find((call) => call.args.includes("exec"));
  assert.deepEqual(execCall.args.slice(execCall.args.indexOf("exec")), ["exec", "-T", "app", "node", "scripts/login-link.mjs", "--json", "--email", "ops@acme.io"]);
  const secret = path.join(f.configDir, "ops", `${opId}.secret`);
  assert.equal(mode(secret), 0o600);
  assert.match(readFileSync(secret, "utf8"), /^https:\/\/office\.acme\.io\/auth\/verify\?token=SECRETTOKEN/);
  const result = readFileSync(path.join(f.configDir, "ops", `${opId}.result.json`), "utf8");
  for (const leak of [c.lines.out, c.lines.err, result, ...readdirSync(path.join(f.installDir, "logs")).map((name) => readFileSync(path.join(f.installDir, "logs", name), "utf8"))]) {
    assert.doesNotMatch(leak, /SECRETTOKEN/, "the link is only in the secret file");
  }
  assert.deepEqual(JSON.parse(result).data, { expires_at: link.expires_at });
  assert.ok(!existsSync(path.join(f.configDir, "ops", "current")), "the running marker is cleared");
  assert.ok(!existsSync(path.join(f.configDir, "ops", `${opId}.json`)), "the execute phase removes the plan it read");
  // Found in review: --to-file is in the plan, and the execute phase writes <config>/login-link itself (a dropped
  // SSH session cannot stop it arriving).
  const fileId = newOpId("login-link");
  assert.equal(await main(["login-link", "--to-file", "--phase", "plan", "--op", fileId], { env: f.env, run: running.run, stdout: c.stdout, out: c.out }), 0);
  assert.equal(readPlan(f.configDir, fileId).toFile, true);
  assert.equal(await main(["login-link", "--phase", "execute", "--op", fileId], { env: f.env, run: running.run, stdout: c.stdout, out: c.out }), 0);
  const linkFile = path.join(f.configDir, "login-link");
  // Found in a release rehearsal: a script reads the link from the first line alone (docs/TROUBLESHOOTING.md says so).
  const [firstLine, ...rest] = readFileSync(linkFile, "utf8").split("\n");
  assert.match(firstLine, /^https:\/\/office\.acme\.io\/auth\/verify\?token=SECRETTOKEN\S*$/);
  assert.ok(rest.every((line) => !line.includes("SECRETTOKEN")), "the link is on the first line only");
  assert.equal(mode(linkFile), 0o600);
  assert.ok(!existsSync(path.join(f.configDir, "ops", `${fileId}.secret`)), "no secret left for a shim that may be gone");

  const refusedId = newOpId("login-link");
  writePlan(f.configDir, refusedId, { op: "login-link", email: null });
  const refusing = fakeDocker({ exec: { status: 2, stdout: "", stderr: "error[LOGIN_LINK_NOT_ADMIN]: that address is not in INSTANCE_ADMINS (s3cret-value-123456).\n" } });
  const r = capture();
  assert.equal(await main(["login-link", "--phase", "execute", "--op", refusedId], { env: f.env, run: refusing.run, stdout: r.stdout, out: r.out }), 3);
  assert.match(r.lines.err, /error\[HC_LOGIN_LINK_REFUSED\]: error\[LOGIN_LINK_NOT_ADMIN\]/);
  assert.doesNotMatch(r.lines.err, /s3cret-value/, "found in review: error text is masked like the run log (it reaches journald)");
  assert.equal(JSON.parse(readFileSync(path.join(f.configDir, "ops", `${refusedId}.result.json`), "utf8")).code, "HC_LOGIN_LINK_REFUSED");

  // Found in review: a Compose or Node failure (no error[LOGIN_LINK_ line) is not a refusal.
  const brokenId = newOpId("login-link");
  writePlan(f.configDir, brokenId, { op: "login-link", email: null, toFile: true });
  const broken = fakeDocker({ exec: { status: 1, stdout: "", stderr: "service \"app\" is not running\n" } });
  assert.ok(existsSync(linkFile), "the link from the run above is still there");
  assert.equal(await main(["login-link", "--phase", "execute", "--op", brokenId], { env: f.env, run: broken.run, stdout: c.stdout, out: c.out }), 6);
  // Found in review: the old link is removed under the lock, by the run that would replace it, so it
  // never passes for this failed run's.
  assert.ok(!existsSync(linkFile), "a failed --to-file run leaves no old link behind");

  // Found in review: a parse failure never quotes the script's output (it holds the link).
  const garbledId = newOpId("login-link");
  writePlan(f.configDir, garbledId, { op: "login-link", email: null });
  const garbled = fakeDocker({ exec: { status: 0, stdout: "not json https://office.acme.io/auth/verify?token=LEAKME", stderr: "" } });
  const g = capture();
  assert.equal(await main(["login-link", "--phase", "execute", "--op", garbledId], { env: f.env, run: garbled.run, stdout: g.stdout, out: g.out }), 1);
  assert.doesNotMatch(g.lines.err + readFileSync(path.join(f.configDir, "ops", `${garbledId}.result.json`), "utf8"), /LEAKME/);

  const down = fakeDocker({ ps: { status: 0, stdout: `${JSON.stringify({ Service: "app", State: "exited" })}\n`, stderr: "" } });
  assert.equal(await main(["login-link", "--phase", "plan", "--op", newOpId("login-link")], { env: f.env, run: down.run, stdout: c.stdout, out: c.out }), 6);

  recordStep(f.configDir, { op: "update", step: "candidate" });
  assert.equal(await main(["login-link", "--phase", "plan", "--op", newOpId("login-link")], { env: f.env, run: running.run, stdout: c.stdout, out: c.out }), 11, "an unfinished operation blocks it");
});

// Value: protects=every code the CLI and the shim print has an entry in docs/TROUBLESHOOTING.md and every entry is
// a real code; fails_when=a code is added without docs or docs keep a removed code; why_new=the spec's code rule;
// seam=the files as text; no_claim=the wording
test("every HC_ code has a troubleshooting entry, and docs/CLI.md matches --help", () => {
  const doc = readFileSync(path.join(root, "docs/TROUBLESHOOTING.md"), "utf8");
  const headings = new Set([...doc.matchAll(/^### (HC_[A-Z_]+)$/gm)].map((m) => m[1]));
  // The shim's codes and the installer bootstrap's.
  const shim = readFileSync(path.join(root, "scripts/huddlecafe"), "utf8") + readFileSync(path.join(root, "scripts/release/install.sh"), "utf8");
  const used = new Set([...Object.keys(CODES), ...[...shim.matchAll(/\b(HC_[A-Z_]*[A-Z])\b/g)].map((m) => m[1]).filter((code) => !["HC_CONFIG_DIR", "HC_INSTALL_DIR", "HC_OS_RELEASE", "HC_MEMINFO", "HC_DOCKER_DIR", "HC_SYSCTL_DIR", "HC_SSH_DIR", "HC_SHIM_VERSION", "HC_SHIM_UPDATED", "HC_SHIM_PATH", "HC_SYSTEMD_DIR", "HC_LOCK_WAIT_SECONDS", "HC_DOCKER_LIBEXEC"].includes(code))]);
  assert.deepEqual([...used].filter((code) => !headings.has(code)), [], "every code has an entry");
  assert.deepEqual([...headings].filter((code) => !CODES[code]), [], "every entry is a code");
  assert.equal(readFileSync(path.join(root, "docs/CLI.md"), "utf8"), cliDoc(), "docs/CLI.md is generated: run make cli-docs");
  assert.deepEqual(resultObject({ operation: "status" }).recovery, null);
});

// Value: protects=the CLI image carries every module the CLI imports, so it runs with no npm install; fails_when=a
// new import is not copied by Dockerfile.cli; why_new=the CLI image; seam=the Dockerfile text; no_claim=a build
test("the CLI image copies everything the CLI imports", () => {
  const dockerfile = readFileSync(path.join(root, "Dockerfile.cli"), "utf8");
  const copied = [...dockerfile.matchAll(/^COPY (.+) (\S+)$/gm)].flatMap(([, sources]) => sources.split(" "));
  const covered = (file) => copied.some((source) => file === source || file.startsWith(`${source}/`));
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    assert.ok(covered(file), `${file} is imported by the CLI but not copied into the image`);
    for (const [, specifier] of readFileSync(path.join(root, file), "utf8").matchAll(/^import [^;]*?from "(\.{1,2}\/[^"]+)";/gms)) {
      visit(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
    }
    for (const [, bare] of readFileSync(path.join(root, file), "utf8").matchAll(/^import [^;]*?from "([^."][^"]*)";/gms)) {
      assert.ok(bare.startsWith("node:"), `${file} imports ${bare}, which the CLI image does not install`);
    }
  };
  visit("scripts/cli/main.mjs");
  assert.ok(seen.has("scripts/check-production-env.mjs"));
});

// Value: protects=every run (pull requests included) builds the CLI image and runs it once, and a change to it
// runs the check; fails_when=the job gets an event guard or loses its build or run; why_new=the CLI image;
// seam=the workflow text; no_claim=GitHub running it (publishing and its guard: tests/release.test.mjs)
test("every run builds the CLI image and runs it once as a check", () => {
  const workflow = readFileSync(path.join(root, ".github/workflows/release-image.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  cli:\n"), workflow.indexOf("\n  pins:\n"));
  assert.doesNotMatch(job, /^    if:/m);
  assert.match(job, /file: Dockerfile\.cli\n(?:\s+[^\n]+\n)*?\s+load: true/);
  assert.match(job, /docker run --rm huddlecafe-cli:check --help/);
  assert.match(workflow, /^      - Dockerfile\.cli$/m, "a change to it runs the check");
});

const hasCompose = spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0;

// Value: protects=Compose itself reads every value the env writer writes as written (a trailing backslash, both
// quote kinds, $ and ${...}); fails_when=a quoting rule produces a file Compose rejects or reads differently;
// why_new=found in review (a trailing backslash broke Compose); seam=docker compose config (skipped without it);
// no_claim=the app's own reading (Compose hands it the value)
test("Compose reads back every value the env writer writes", { skip: !hasCompose && "docker compose is not available" }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "compose.yml"), "services:\n  s:\n    image: busybox\n    environment:\n      X: ${X}\n");
  for (const value of ["tail\\", "it's \"q\" x", "C:\\dir\\", 'pa"ss\\w$rd ${HOME}', "plain", "a b", "x$y"]) {
    writeFileSync(path.join(dir, "env"), applyEnvUpdates("", { X: value }));
    const result = spawnSync("docker", ["compose", "--env-file", path.join(dir, "env"), "-f", path.join(dir, "compose.yml"), "config", "--format", "json"], { encoding: "utf8" });
    assert.equal(result.status, 0, `${value}: ${result.stderr}`);
    // config prints a Compose file, so it writes $ back as $$.
    assert.equal(JSON.parse(result.stdout).services.s.environment.X.replaceAll("$$", "$"), value);
  }
});

// Value: protects=run logs are pruned to the newest RUN_LOGS_KEPT per command; fails_when=pruning goes or reaches
// another command's logs; why_new=found in review (a status every minute filled the disk); seam=a temporary dir;
// no_claim=none
test("run logs keep the newest per command", (t) => {
  const f = fixture(t);
  const dir = path.join(f.installDir, "logs");
  mkdirSync(dir);
  for (let i = 0; i < RUN_LOGS_KEPT + 5; i++) writeFileSync(path.join(dir, `status-202611${String(10 + Math.floor(i / 24)).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}0000Z.log`), "");
  writeFileSync(path.join(dir, "login-link-20261101T000000Z.log"), "");
  openRunLog(f.installDir, "status", { now: new Date(Date.UTC(2026, 11, 1)) });
  assert.equal(readdirSync(dir).filter((name) => name.startsWith("status-")).length, RUN_LOGS_KEPT);
  assert.ok(existsSync(path.join(dir, "login-link-20261101T000000Z.log")), "another command's log is kept");
});

// Value: protects=a `docker compose up` killed part-way through a recreate (a reboot, a killed update unit) leaves
// a never-started container `<12 hex>_<project>-<service>-<n>`; every later start first removes such leftovers of
// this project, and only never-started ones, without -f and without -v (volumes it holds stay); a removal that does
// not happen, one that was started, or a failed listing stops the start with the reason; fails_when=a leftover
// survives into the next `up`, a started or real container or a volume is removed, or the start goes on regardless;
// why_new=found by the real-Docker job (a killed update's rollback left the app stopped) and in review;
// seam=stand-in docker; no_claim=Compose's own recreate (the real-Docker job kills an update while it creates
// the candidate)
test("a start first removes stopped containers an interrupted recreate left behind", (t) => {
  const f = fixture(t);
  const install = { project: "huddlecafe", installDir: f.installDir, envFile: path.join(f.installDir, ".env.production"), conf: {}, version: {} };
  const listed = [
    "aaa111 3f2a9c1b0d4e_huddlecafe-app-1 created", "bbb222 huddlecafe-app-1 running", "ccc333 9e8d7c6b5a41_huddlecafe-caddy-1 created",
    "ddd444 huddlecafe-redis-1 running", "eee555 3f2a9c1b0d4e_huddlecafe-app-1-extra created",
  ].join("\n");
  let listings = 0;
  const docker = fakeDocker({ "docker:ps": () => ({ status: 0, stdout: `${++listings === 1 ? listed : "bbb222 huddlecafe-app-1 running"}\n`, stderr: "" }), config: { status: 0, stdout: "{}", stderr: "" } });
  compose({ install, run: docker.run, env: f.env }, ["up", "-d", "--force-recreate"]);
  const ps = docker.calls.find((call) => call.args[0] === "ps");
  assert.ok(ps.args.includes("label=com.docker.compose.project=huddlecafe"), "only this project's containers are listed");
  assert.deepEqual(docker.calls.filter((call) => call.args[0] === "rm").map((call) => call.args), [["rm", "aaa111", "ccc333"]], "only the never-started leftovers, never -f or -v");
  assert.ok(docker.calls.at(-1).args.includes("up"), "then the start");

  const code = (fn) => { try { fn(); return null; } catch (error) { return error.code; } };
  const stuck = fakeDocker({ "docker:ps": { status: 0, stdout: "aaa111 3f2a9c1b0d4e_huddlecafe-app-1 created\n", stderr: "" }, "docker:rm": { status: 1, stdout: "", stderr: "Error: removal in progress\n" } });
  assert.equal(code(() => compose({ install, run: stuck.run, env: f.env }, ["up", "-d"])), "HC_COMPOSE_FAILED", "a leftover that stays stops the start");
  assert.ok(!stuck.calls.some((call) => call.args.includes("up")), "nothing started");
  for (const state of ["running", "exited", "paused"]) {
    const started = fakeDocker({ "docker:ps": { status: 0, stdout: `aaa111 3f2a9c1b0d4e_huddlecafe-app-1 ${state}\n`, stderr: "" } });
    assert.equal(code(() => compose({ install, run: started.run, env: f.env }, ["up", "-d"])), "HC_COMPOSE_LEFTOVER", `a ${state} one may hold data`);
    assert.ok(!started.calls.some((call) => call.args[0] === "rm" || call.args.includes("up")), `a ${state} one is never removed, and nothing starts`);
  }
  // Found in review: judged by ID after the removal; a container that appeared since is never named as one to remove.
  let relist = 0;
  const appeared = (state) => fakeDocker({ "docker:ps": () => ({ status: 0, stdout: ++relist % 2 === 1 ? "aaa111 3f2a9c1b0d4e_huddlecafe-app-1 created\n" : `fff666 7c7c7c7c7c7c_huddlecafe-redis-1 ${state}\n`, stderr: "" }), config: { status: 0, stdout: "{}", stderr: "" } });
  const created = appeared("created");
  compose({ install, run: created.run, env: f.env }, ["up", "-d"]);
  assert.ok(created.calls.at(-1).args.includes("up"), "the one removed is gone; a new never-started one is the next start's");
  const exited = appeared("exited");
  let thrown = null;
  try { compose({ install, run: exited.run, env: f.env }, ["up", "-d"]); } catch (error) { thrown = error; }
  assert.equal(thrown?.code, "HC_COMPOSE_LEFTOVER", "a started one that appeared is refused as such");
  assert.doesNotMatch(thrown.fix, /docker rm aaa111/, "never told to remove the one that is gone");
  const blind = fakeDocker({ "docker:ps": { status: 1, stdout: "", stderr: "Cannot connect to the Docker daemon\n" } });
  assert.equal(code(() => compose({ install, run: blind.run, env: f.env }, ["up", "-d"])), "HC_COMPOSE_FAILED", "a listing that fails stops the start");

  const reads = fakeDocker({ "docker:ps": { status: 0, stdout: `${listed}\n`, stderr: "" } });
  compose({ install, run: reads.run, env: f.env }, ["ps", "--all"]);
  compose({ install, run: reads.run, env: f.env }, ["config", "--format", "json"]);
  assert.equal(reads.calls.filter((call) => call.args[0] === "rm" || call.args[0] === "ps").length, 0, "a read never lists or removes anything");
});

// Value: protects=every start refuses Caddy's CI-only setting as Compose resolves it for that start (the candidate's
// environment included), so no path (a rollback, finishing an update, a restore) starts Caddy with it; fails_when=a
// start reaches `up` with it; why_new=found in review (the path that finishes an interrupted update skipped both
// earlier checks); seam=stand-in docker; no_claim=Compose's resolution
test("a start refuses Caddy's CI-only setting as Compose resolves it", (t) => {
  const f = fixture(t);
  const install = { project: "huddlecafe", installDir: f.installDir, envFile: path.join(f.installDir, ".env.production"), conf: {}, version: {} };
  const config = JSON.stringify({ services: { caddy: { environment: { HUDDLECAFE_CADDY_GLOBAL: "local_certs" } } } });
  const docker = fakeDocker({ "docker:ps": { status: 0, stdout: "", stderr: "" }, config: { status: 0, stdout: config, stderr: "" } });
  let code = null;
  try { compose({ install, run: docker.run, env: f.env }, ["up", "-d"], { env: { HUDDLECAFE_CANDIDATE: "1" } }); } catch (error) { code = error.code; }
  assert.equal(code, "HC_TEST_HARNESS");
  assert.ok(!docker.calls.some((call) => call.args.includes("up")), "nothing started");
  assert.equal(docker.calls.find((call) => call.args.includes("config")).env.HUDDLECAFE_CANDIDATE, "1", "resolved with that start's own environment");

  // Found in review: a start whose settings Compose cannot resolve does not go ahead unchecked.
  for (const answer of [{ status: 1, stdout: "", stderr: "yaml: line 3: did not find expected key\n" }, { status: 0, stdout: "not json", stderr: "" }]) {
    const unread = fakeDocker({ "docker:ps": { status: 0, stdout: "", stderr: "" }, config: answer });
    code = null;
    try { compose({ install, run: unread.run, env: f.env }, ["up", "-d"]); } catch (error) { code = error.code; }
    assert.equal(code, "HC_COMPOSE_FAILED", answer.stderr || answer.stdout);
    assert.ok(!unread.calls.some((call) => call.args.includes("up")), "nothing started");
  }
});

// Value: protects=status says when the nightly backup is not set up, has a BACKUP_AT not applied, failed, only its
// copy failed, never ran or stopped for more than 26 hours, or is off, from the records the huddlecafe command
// writes, line by line; fails_when=a missing, failing or stopped nightly backup reads as fine; why_new=10a
// visibility; seam=the record files and a fixed clock through main; no_claim=the timer firing (the real-Docker job)
test("status says how the nightly backup stands, from its schedule and its last run", async (t) => {
  const now = Date.parse("2026-11-28T12:00:00Z");
  const docker = fakeDocker({ ps: { status: 0, stdout: PS, stderr: "" }, "docker:ps": { status: 0, stdout: "abc123\n", stderr: "" } });
  const resolve = async () => ["203.0.113.4"];
  const certificate = async () => ({ days: 60, reason: null });
  const cases = [
    { name: "not set up", schedule: null, last: null, line: /^FAIL Nightly backup: not set up on this server; run sudo huddlecafe backup --schedule\.$/m },
    { name: "unapplied", conf: "BACKUP_AT=22:05\n", schedule: { at: "03:30", since: "2026-11-28T00:00:00Z" }, last: null, line: /^WARN Nightly backup: install\.conf says BACKUP_AT=22:05, but the timer still runs at 03:30; run sudo huddlecafe backup --schedule\.$/m },
    { name: "set, no run yet", schedule: { at: "03:30", since: "2026-11-28T09:00:00Z" }, last: null, line: /^Nightly backup: every day at 03:30, server local time \(no run yet\)\.$/m },
    { name: "set, never ran", schedule: { at: "03:30", since: "2026-11-26T09:00:00Z" }, last: null, line: /^WARN Nightly backup: no run since the timer was set \(2026-11-26T09:00:00Z\), more than 26 hours ago\.$/m },
    { name: "fine", schedule: { at: "03:30", since: "2026-11-20T00:00:00Z" }, last: { at: "2026-11-28T03:41:00Z", exit: 0, code: null, copy: "none", last_success: "2026-11-28T03:41:00Z" }, line: /^OK Nightly backup: every day at 03:30; the run at 2026-11-28T03:41:00Z succeeded\.$/m },
    { name: "failed", schedule: { at: "03:30", since: "2026-11-20T00:00:00Z" }, last: { at: "2026-11-28T03:41:00Z", exit: 13, code: "HC_LOCK_TIMEOUT", copy: "none", last_success: "2026-11-27T03:40:00Z" }, line: /^FAIL Nightly backup: the run at 2026-11-28T03:41:00Z failed \(HC_LOCK_TIMEOUT: docs\/TROUBLESHOOTING\.md#hc_lock_timeout\); last success 2026-11-27T03:40:00Z\.$/m },
    { name: "copy failed", schedule: { at: "03:30", since: "2026-11-20T00:00:00Z" }, last: { at: "2026-11-28T03:41:00Z", exit: 12, code: "HC_COPY_FAILED", copy: "failed", last_success: "2026-11-28T03:41:00Z" }, line: /^WARN Nightly backup: the run at 2026-11-28T03:41:00Z wrote its archive, but the copy to BACKUP_COPY_TO failed\.$/m },
    { name: "stopped", schedule: { at: "03:30", since: "2026-11-20T00:00:00Z" }, last: { at: "2026-11-26T03:41:00Z", exit: 0, code: null, copy: "none", last_success: "2026-11-26T03:41:00Z" }, line: /^WARN Nightly backup: no successful run since 2026-11-26T03:41:00Z \(more than 26 hours\)\.$/m },
    { name: "off", conf: "BACKUP_AT=off\n", schedule: { at: "off", since: "2026-11-20T00:00:00Z" }, last: null, line: /^WARN Nightly backup: off \(BACKUP_AT=off in .*install\.conf\)\.$/m },
    // Found in review: a timer that stopped after a run whose copy failed is said as stopped, not as that run.
    { name: "stopped after a copy failure", schedule: { at: "03:30", since: "2026-11-20T00:00:00Z" }, last: { at: "2026-11-26T03:41:00Z", exit: 12, code: "HC_COPY_FAILED", copy: "failed", last_success: "2026-11-26T03:41:00Z" }, line: /^WARN Nightly backup: no successful run since 2026-11-26T03:41:00Z \(more than 26 hours\)\.$/m },
    // Found in review: a backup made by hand after a failed nightly run is said beside the failure; one before it is not.
    { name: "failed, then backed up by hand", schedule: { at: "03:30", since: "2026-11-20T00:00:00Z" }, last: { at: "2026-11-28T03:41:00Z", exit: 13, code: "HC_LOCK_TIMEOUT", copy: "none", last_success: "2026-11-27T03:40:00Z" }, archive: "2026-11-28T09:00:00Z", line: /^WARN Nightly backup: the run at 2026-11-28T03:41:00Z failed \(HC_LOCK_TIMEOUT\); a later backup succeeded \(huddlecafe-20261128T090000Z\.tar\.gz\)\.$/m },
    { name: "backed up by hand, then failed", schedule: { at: "03:30", since: "2026-11-20T00:00:00Z" }, last: { at: "2026-11-28T03:41:00Z", exit: 13, code: "HC_LOCK_TIMEOUT", copy: "none", last_success: "2026-11-27T03:40:00Z" }, archive: "2026-11-28T01:00:00Z", line: /^FAIL Nightly backup: the run at 2026-11-28T03:41:00Z failed \(HC_LOCK_TIMEOUT: /m },
  ];
  for (const { name, conf = "", schedule, last, archive, line } of cases) {
    const f = fixture(t, { conf });
    if (schedule) writeFileSync(path.join(f.configDir, "backup-schedule"), JSON.stringify(schedule));
    if (last) writeFileSync(path.join(f.configDir, "backup-last.json"), JSON.stringify(last));
    if (archive) {
      const dir = path.join(f.installDir, "backups");
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `huddlecafe-${archive.replace(/[-:]/g, "").replace(/\.\d+/, "")}.tar.gz`);
      writeFileSync(file, "x");
      utimesSync(file, new Date(archive), new Date(archive));
    }
    const c = capture();
    await main(["status"], { env: f.env, run: docker.run, resolve, certificate, stdout: c.stdout, out: c.out, now: () => now });
    assert.match(c.lines.out, line, name);
  }
});

// Value: protects=an install keeps an operator's own BACKUP_AT (a time, or off) and fills the default only in its
// absence; fails_when=a provisioned server's opt-out is overwritten with 03:30; why_new=found in review (10a);
// seam=installConfUpdates; no_claim=the shim's timer
test("an install keeps an operator's BACKUP_AT and fills the default only when it is absent", async () => {
  const { installConfUpdates } = await import("../scripts/cli/install-checks.mjs");
  assert.equal(installConfUpdates({ installDir: "/opt/huddlecafe", publicIp: "203.0.113.4" }, "").BACKUP_AT, "03:30");
  assert.equal(installConfUpdates({ installDir: "/opt/huddlecafe", publicIp: "203.0.113.4" }, "BACKUP_AT=off\n").BACKUP_AT, undefined);
  assert.equal(installConfUpdates({ installDir: "/opt/huddlecafe", publicIp: "203.0.113.4" }, " BACKUP_AT = 22:05\n").BACKUP_AT, undefined);
});
