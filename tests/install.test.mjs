import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CliError } from "../scripts/cli/codes.mjs";
import { hostConfig, mergeDaemonConfig } from "../scripts/cli/host.mjs";
import {
  checkAdminEmail, checkPublicIp, classifyRecord, isCloudflare, livekitCredentials, normalizeDomain, presetSettings, renderEnvFile, renderVersionFile, checkRelease, SMTP_PRESETS,
} from "../scripts/cli/install-checks.mjs";
import { lookupHosts, readiness, waitForDns } from "../scripts/cli/install.mjs";
import { readJournal, recordStep } from "../scripts/cli/journal.mjs";
import { main } from "../scripts/cli/main.mjs";
import { newOpId, readPlan } from "../scripts/cli/ops.mjs";
import { createOutput } from "../scripts/cli/output.mjs";
import { createPrompter } from "../scripts/cli/prompt.mjs";
import { COMMANDS } from "../scripts/cli/registry.mjs";
import { parseKeyValue } from "../scripts/cli/state.mjs";
import { parseEnvFile } from "../scripts/check-production-env.mjs";

const root = process.cwd();
const mode = (file) => statSync(file).mode & 0o777;
const IP = "203.0.113.7";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const RELEASE = {
  schema: 1, version: "0.2.0", tag: "v0.2.0", commit: COMMIT,
  images: Object.fromEntries(["app", "cli", "livekit", "caddy", "redis"].map((name, i) => [name, `ghcr.io/metadot/${name}@sha256:${String(i).repeat(64)}`])),
};
const PASSWORD = "re_smtp_password_value_1234";

// Value: protects=what people type becomes a host name the install can serve, and addresses, IPs and presets are
// refused or filled the way the spec says; fails_when=a URL, port, IP, wildcard or reserved address gets through, or
// a preset names the wrong host; why_new=install; seam=none; no_claim=a real DNS name existing
test("domains, addresses and mail presets are checked before anything is asked further", () => {
  assert.equal(normalizeDomain("https://Office.Example.com/login/", "--app-domain"), "office.example.com");
  assert.equal(normalizeDomain("bücher.example.", "--app-domain"), "xn--bcher-kva.example");
  for (const bad of ["192.0.2.1", "*.example.com", "office.example.com:8443", "localhost", "[2001:db8::1]", ""]) {
    assert.throws(() => normalizeDomain(bad, "--app-domain"), (error) => error.code === "HC_USAGE" && error.message.startsWith("--app-domain"), bad);
  }
  assert.equal(checkAdminEmail(" Ops@Acme.io "), "ops@acme.io");
  assert.throws(() => checkAdminEmail("ops@example.com"), /reserved domain/);
  assert.throws(() => checkAdminEmail("not an address"), /--admin-email/);
  assert.equal(checkPublicIp(IP), IP);
  for (const bad of ["10.0.0.4", "192.168.1.2", "100.64.0.1", "127.0.0.1"]) assert.throws(() => checkPublicIp(bad), (error) => error.code === "HC_NO_PUBLIC_IP", bad);
  assert.throws(() => checkPublicIp("2001:db8::1"), (error) => error.code === "HC_USAGE");

  assert.equal(presetSettings("resend").host, "smtp.resend.com");
  assert.deepEqual([SMTP_PRESETS.resend.port, SMTP_PRESETS.resend.secure], ["587", "starttls"]);
  // Some hosting providers block outbound 25 and 465 on new servers; a preset on either fails its test email there.
  for (const name of Object.keys(SMTP_PRESETS)) assert.ok(!["25", "465"].includes(SMTP_PRESETS[name].port), name);
  assert.equal(presetSettings("mailgun", { region: "eu" }).host, "smtp.eu.mailgun.org");
  assert.equal(presetSettings("mailgun").host, "smtp.mailgun.org");
  assert.equal(presetSettings("ses").needsRegion, true);
  assert.equal(presetSettings("ses", { region: "eu-west-1" }).host, "email-smtp.eu-west-1.amazonaws.com");
  assert.throws(() => presetSettings("ses", { region: "eu-west-1; rm" }), /--smtp-region/);
  assert.throws(() => presetSettings("mailgun", { region: "ap" }), /one of us, eu/);
  assert.throws(() => presetSettings("gmail"), /--smtp-preset takes one of/);
});

// Value: protects=each DNS state the spec names is told apart (missing, AAAA only, CDN proxy, wrong address, a stray
// AAAA, ok); fails_when=a proxied or stale record reads as ok; why_new=the DNS wait; seam=none; no_claim=resolvers
test("DNS answers are classified against this server's address", () => {
  assert.equal(classifyRecord({}, IP).state, "missing");
  assert.equal(classifyRecord({ aaaa: ["2001:db8::1"] }, IP).state, "aaaa-only");
  assert.equal(isCloudflare("104.18.1.1"), true);
  assert.equal(isCloudflare(IP), false);
  assert.match(classifyRecord({ a: ["104.18.1.1"] }, IP).detail, /turn off the proxy \(DNS only\)/);
  assert.match(classifyRecord({ a: ["198.51.100.9"] }, IP).detail, /points at 198\.51\.100\.9, not 203\.0\.113\.7/);
  assert.equal(classifyRecord({ a: [IP, "198.51.100.9"] }, IP).state, "wrong", "a stale second record still fails");
  assert.equal(classifyRecord({ a: [IP], aaaa: ["2001:db8::1"] }, IP).state, "aaaa");
  assert.equal(classifyRecord({ a: [IP] }, IP).state, "ok");
});

// Value: protects=the .env.production and VERSION an install writes read back as written (Compose's quoting, a $ and a
// quote in a password), and LiveKit's secret is long enough; fails_when=a value changes on the way back, an image
// is missing from VERSION, or the secret is short; why_new=install; seam=none; no_claim=Compose itself (cli.test)
test("the files an install writes read back as written", () => {
  const answers = { appDomain: "office.acme.io", livekitDomain: "livekit.office.acme.io", adminEmail: "ops@acme.io", livekit: livekitCredentials(),
    smtp: { host: "smtp.resend.com", port: "587", secure: "starttls", user: "resend", password: `pa$$'"w\\rd`, from: "noreply@acme.io" } };
  const values = parseEnvFile(renderEnvFile(answers));
  assert.equal(values.SMTP_PASSWORD, answers.smtp.password);
  assert.equal(values.APP_DOMAIN, "office.acme.io");
  assert.equal(values.INSTANCE_ADMINS, "ops@acme.io");
  assert.ok(answers.livekit.secret.length >= 32 && /^API[0-9a-f]{18}$/.test(answers.livekit.key));
  assert.deepEqual(parseKeyValue(renderVersionFile(RELEASE)), { tag: "v0.2.0", commit: COMMIT, app_image: RELEASE.images.app, cli_image: RELEASE.images.cli,
    livekit_image: RELEASE.images.livekit, caddy_image: RELEASE.images.caddy, redis_image: RELEASE.images.redis });
  // Release rehearsal (10e): a release's origin is kept in VERSION, so update and restore follow it; a staged
  // release.json naming anything but a GitHub repository's address is refused.
  const origin = "https://github.com/example-owner/huddlecafe-rehearsal";
  assert.equal(parseKeyValue(renderVersionFile({ ...RELEASE, origin })).origin, origin);
  assert.ok(checkRelease({ ...RELEASE, origin }));
  for (const bad of ["https://example.com/a/b", "http://github.com/a/b", ""]) {
    assert.throws(() => checkRelease({ ...RELEASE, origin: bad }), (error) => error.code === "HC_NO_RELEASE", JSON.stringify(bad));
  }
});

// Value: protects=daemon.json keeps the operator's own keys, changes only ours, says which, and a file that is not a
// JSON object is never overwritten; fails_when=keys are dropped, an unchanged file is rewritten, or bad JSON is
// replaced; why_new=install's host settings; seam=temporary directories; no_claim=dockerd reading it
test("daemon.json is merged, never replaced, and a broken one is left alone", (t) => {
  const merged = mergeDaemonConfig('{"dns":["1.1.1.1"],"log-driver":"json-file"}');
  assert.deepEqual(merged.changed, ["userland-proxy", "log-driver", "log-opts"]);
  assert.deepEqual(merged.config.dns, ["1.1.1.1"]);
  assert.deepEqual(mergeDaemonConfig(JSON.stringify(merged.config)).changed, []);
  assert.throws(() => mergeDaemonConfig("{ nope"), (error) => error.code === "HC_HOST_DAEMON_JSON");
  assert.throws(() => mergeDaemonConfig("[1]"), (error) => error.code === "HC_HOST_DAEMON_JSON");

  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-host-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = { HC_HOST_DOCKER_DIR: path.join(base, "docker"), HC_CONFIG_DIR: path.join(base, "etc") };
  mkdirSync(env.HC_HOST_DOCKER_DIR);
  const lines = { out: "", err: "" };
  const out = { line: (l) => { lines.err += `${l}\n`; }, error: (code, message) => { lines.err += `error[${code}]: ${message}\n`; } };
  assert.equal(hostConfig(["daemon"], { env, stdout: { write: (text) => { lines.out += text; } }, out }), 0);
  assert.equal(lines.out, "userland-proxy\nlog-driver\nlog-opts\n");
  const proposed = path.join(env.HC_CONFIG_DIR, "ops", "daemon.json.proposed");
  assert.deepEqual(JSON.parse(readFileSync(proposed, "utf8"))["log-opts"], { "max-size": "20m", "max-file": "5" });
  assert.equal(mode(proposed), 0o600);
  writeFileSync(path.join(env.HC_HOST_DOCKER_DIR, "daemon.json"), readFileSync(proposed));
  lines.out = "";
  assert.equal(hostConfig(["daemon"], { env, stdout: { write: (text) => { lines.out += text; } }, out }), 0);
  assert.equal(lines.out, "", "nothing to change");
  assert.ok(!existsSync(proposed));
  writeFileSync(path.join(env.HC_HOST_DOCKER_DIR, "daemon.json"), "{ nope");
  assert.equal(hostConfig(["daemon"], { env, stdout: { write: () => {} }, out }), 3);
  assert.match(lines.err, /error\[HC_HOST_DAEMON_JSON\]/);
});

// Value: protects=a question without a terminal names the flag that answers it, a question in an execute phase is a
// bug, a bad answer is asked again, and a secret is never echoed; fails_when=a prompt hangs or proceeds without a
// terminal, or the secret is printed; why_new=install asks questions; seam=an injected reader; no_claim=a real TTY
test("questions need a terminal, name their flag, and hide secrets", async () => {
  await assert.rejects(createPrompter({ phase: "plan", isTTY: false }).text("Your email", { flag: "--admin-email" }),
    (error) => error.code === "HC_NO_TTY" && /pass --admin-email/.test(error.message) && error.exit === 2);
  await assert.rejects(createPrompter({ phase: "execute", isTTY: true }).text("Your email", { flag: "--admin-email" }), (error) => error.code === "HC_PROMPT_IN_EXECUTE");
  const answers = ["not an address", "", "ops@acme.io"];
  let written = "";
  const output = { write: (text) => { written += text; } };
  const prompt = createPrompter({ phase: "plan", isTTY: true, output, read: async () => answers.shift() });
  assert.equal(await prompt.text("Your email", { flag: "--admin-email", check: checkAdminEmail }), "ops@acme.io");
  assert.match(written, /That takes the email address/);
  assert.equal(await createPrompter({ phase: "plan", isTTY: true, output, read: async () => "" }).text("Name", { fallback: "x" }), "x");
  assert.equal(await createPrompter({ phase: "plan", isTTY: true, output, read: async () => "S" }).choose("Then", ["retry", "change", "skip"]), "skip");
  let hidden = null;
  written = "";
  const secret = await createPrompter({ phase: "plan", isTTY: true, output, read: async (_q, options) => { hidden = options?.hidden; return PASSWORD; } }).secret("API key", { flag: "--smtp-password-file" });
  assert.equal(secret, PASSWORD);
  assert.equal(hidden, true);
  assert.match(written, /ending …1234/);
  assert.ok(!written.includes(PASSWORD));
});

/** A host where the bootstrap staged a release; `opt` is where the install goes. */
function server(t, { stage = true } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-install-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const configDir = path.join(base, "etc");
  const installDir = path.join(base, "opt");
  const release = path.join(configDir, "release");
  mkdirSync(release, { recursive: true });
  if (stage) {
    const files = {
      "docker-compose.production.yml": "services: {}\n", Caddyfile: "{$APP_DOMAIN} {}\n", "livekit.production.yaml": "port: 7880\n",
      "release.json": `${JSON.stringify(RELEASE, null, 2)}\n`,
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(release, name), text);
    writeFileSync(path.join(release, "SHA256SUMS"), Object.entries(files).map(([name, text]) => `${createHash("sha256").update(text).digest("hex")}  ${name}\n`).join(""));
  }
  return { base, configDir, installDir, env: { HC_CONFIG_DIR: configDir, HC_INSTALL_DIR: installDir } };
}

/** A stand-in for docker on a fresh host; `answers` overrides by key. Records every call with its env. */
function docker(answers = {}) {
  const calls = [];
  const ok = { status: 0, stdout: "", stderr: "" };
  const run = (_program, args, options = {}) => {
    // The leftover check before each start (commands.mjs removeInterruptedRecreates): none here.
    if (args[0] === "ps" && args.includes("{{.ID}} {{.Names}} {{.State}}")) return { status: 0, stdout: "", stderr: "" };
    calls.push({ args, env: options.env, input: options.input });
    let key;
    if (args[0] === "compose") key = `compose:${args.find((arg) => ["config", "up", "down", "logs", "exec", "ps"].includes(arg))}`;
    else if (args[0] === "run") key = args.includes("scripts/mail-test.mjs") ? "mail-test" : args.includes("scripts/check-production-env.mjs") ? "env-check" : "volume-db";
    else key = `docker:${args[0]}`;
    const defaults = {
      "mail-test": { status: 0, stdout: `${JSON.stringify({ result: "accepted", reply: "250", status: "2.0.0" })}\n`, stderr: "" },
      "volume-db": { status: 1, stdout: "", stderr: "" },
      "compose:config": { status: 0, stdout: "{\"services\":{}}", stderr: "" },
      "compose:exec": { status: 0, stdout: JSON.stringify({ url: "https://office.acme.io/auth/verify?token=TOKEN123", email: "ops@acme.io", expires_at: "2026-11-25T10:15:00.000Z" }), stderr: "" },
    };
    const answer = answers[key] ?? defaults[key] ?? ok;
    return typeof answer === "function" ? answer(args) : answer;
  };
  return { run, calls, keys: () => calls.map((call) => call.args[0] === "compose" ? `compose:${call.args.find((arg) => ["config", "up", "down", "logs", "exec"].includes(arg))}` : call.args.includes("scripts/mail-test.mjs") ? "mail-test" : `docker:${call.args[0]}`) };
}

const silent = () => {
  const lines = { out: "", err: "" };
  return {
    lines,
    out: { line: (l) => { lines.err += `${l}\n`; }, error: (code, message, fix) => { lines.err += `error[${code}]: ${message}\n${fix ? `Fix: ${fix}\n` : ""}`; }, mark: { ok: "OK", fail: "FAIL", warn: "WARN" } },
    stdout: { write: (text) => { lines.out += text; } },
  };
};

/** Fast clocks and stand-in DNS and health probes. */
function hooks({ dns = () => [IP], probe = async () => ({ ok: true, status: 200, body: { ok: true, commit: COMMIT } }) } = {}) {
  let now = 0;
  return { now: () => now, sleep: async (ms) => { now += ms; }, lookup: async (server, host, type) => (type === "A" ? dns(server, host) : []), probe };
}

const FLAGS = ["install", "--yes", "--app-domain", "office.acme.io", "--admin-email", "ops@acme.io", "--smtp-preset", "resend", "--smtp-from", "noreply@acme.io", "--public-ip", IP];

async function run(s, argv, { phase, op, d = docker(), h = hooks(), env = {}, prompter = () => createPrompter({ phase, isTTY: false }) } = {}) {
  const c = silent();
  const exit = await main([...argv, "--phase", phase, "--op", op], { env: { ...s.env, ...env }, run: d.run, out: c.out, stdout: c.stdout, hooks: h, prompter });
  return { exit, ...c.lines, d };
}

// Value: protects=the provider's own setup link is visible before the first mail answer, with the same URL
// as its target; fails_when=links arrive only after a failed test, use another provider or leak into scripts;
// why_new=interactive setup help; seam=real output and scripted replies; no_claim=the terminal's click binding
test("install links to the selected mail provider before asking for credentials", async (t) => {
  const cases = [
    ["resend", [], ["https://resend.com/api-keys", "https://resend.com/domains"]],
    ["postmark", [], ["https://account.postmarkapp.com/servers"]],
    ["sendgrid", [], ["https://app.sendgrid.com/settings/api_keys", "https://app.sendgrid.com/settings/sender_auth"]],
    ["mailgun", ["eu", "postmaster@mg.acme.io"], ["https://app.mailgun.com/mg/sending/domains"]],
    ["ses", ["eu-west-1", "smtp-user"], ["https://console.aws.amazon.com/ses/home#/smtp"]],
    ["other", ["relay.acme.io", "587", "starttls", "smtp-user"], []],
  ];
  for (const [provider, beforePassword, links] of cases) {
    const s = server(t);
    let text = "";
    const stderr = { write: (part) => { text += part; } };
    const out = createOutput({ isTTY: true, env: { TERM: "xterm" }, stderr });
    const answers = [provider, ...beforePassword, PASSWORD, "", "yes", "yes"];
    const prompts = [];
    const prompter = (phase) => createPrompter({ phase, isTTY: true, output: stderr, read: async (question) => {
      prompts.push({ question, text });
      return answers.shift() ?? assert.fail(question);
    } });
    const argv = ["install", "--public-ip", IP, "--app-domain", "office.acme.io", "--livekit-domain", "livekit.office.acme.io",
      "--admin-email", "ops@acme.io", "--phase", "plan", "--op", newOpId("install")];
    assert.equal(await main(argv, { env: s.env, run: docker().run, hooks: hooks(), out, prompter }), 0, text);
    assert.equal(answers.length, 0);
    assert.match(prompts[0].question, /^Mail provider/);
    const setup = prompts[1].text.slice(prompts[0].text.length);
    for (const url of links) assert.ok(setup.includes(`\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\`), setup);
    assert.equal(setup.split("\x1b]8;;https://").length - 1, links.length, provider);
    assert.ok(!text.includes(PASSWORD));
  }
});

// Value: protects=the visible address survives when hyperlinks cannot be printed; fails_when=terminal escapes
// reach pipes or JSON; why_new=Docker may allocate a terminal for tee; seam=CLI plan; no_claim=real Docker
test("install keeps mail links plain when redirected and leaves scripted output alone", async (t) => {
  for (const [isTTY, env, flags] of [
    [false, {}, []], [true, { TERM: "dumb" }, []],
    [true, {}, ["--json"]], [true, {}, ["--yes"]],
  ]) {
    const s = server(t);
    const lines = { err: "", out: "" };
    const stdout = { write: (part) => { lines.out += part; } };
    const stderr = { write: (part) => { lines.err += part; } };
    const out = createOutput({ isTTY, env, stderr, stdout });
    const prompter = (phase) => createPrompter({ phase, isTTY: true, output: stderr, read: async () => "yes" });
    const argv = [...FLAGS.filter((flag) => flag !== "--yes"), "--livekit-domain", "livekit.office.acme.io",
      ...flags, "--phase", "plan", "--op", newOpId("install")];
    const exit = await main(argv, { env: { ...s.env, ...env, HUDDLECAFE_SMTP_PASSWORD: PASSWORD }, run: docker().run, hooks: hooks(), out, stdout, prompter });
    assert.equal(exit, 0, lines.err);
    assert.equal(lines.out, "");
    assert.ok(!lines.err.includes("\x1b"));
    assert.equal(lines.err.includes("https://resend.com/api-keys"), flags.length === 0);
  }
});

// Value: protects=an unattended install with every answer as a flag plans (DNS, images, volume guard, mail test with
// the password only in docker's environment) and executes: release files, a private .env.production, install.conf,
// VERSION last, the deploy check on Compose's output, the stack started, HTTPS readiness, the journal cleared;
// fails_when=a step is skipped or reordered, the password reaches a command line, the run log or the result, or a file
// is world-readable; why_new=install; seam=stand-in docker, DNS and health probes; no_claim=a real server
test("an unattended install plans, then writes, checks, starts and verifies the install", async (t) => {
  const s = server(t);
  const op = newOpId("install");
  const d = docker();
  const plan = await run(s, FLAGS, { phase: "plan", op, d, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } });
  assert.equal(plan.exit, 0, plan.err);
  assert.ok(!plan.err.includes("https://resend.com/"), "no setup prompt in an unattended run");
  assert.match(plan.err, /A {2}office\.acme\.io {2}-> {2}203\.0\.113\.7/);
  assert.match(plan.err, /A {2}livekit\.office\.acme\.io {2}-> {2}203\.0\.113\.7/, "LiveKit defaults to livekit.<app>");
  const saved = readPlan(s.configDir, op);
  assert.equal(saved.smtp.host, "smtp.resend.com");
  assert.equal(saved.smtp.user, "resend");
  assert.equal(saved.mail.status, "accepted", "unattended: taken by the relay, not seen arriving");
  assert.equal(mode(path.join(s.configDir, "ops", `${op}.json`)), 0o600);
  const mail = d.calls.find((call) => call.args.includes("scripts/mail-test.mjs"));
  assert.ok(!mail.args.join(" ").includes(PASSWORD), "never on docker's command line");
  assert.equal(mail.env.SMTP_PASSWORD, PASSWORD);
  assert.deepEqual(d.keys().filter((key) => key !== "docker:run"), ["docker:ps", "docker:ps", "docker:pull", "docker:pull", "docker:pull", "docker:pull", "docker:volume", "mail-test"]);
  const answers = JSON.parse(readFileSync(path.join(s.configDir, "install-answers.json"), "utf8"));
  assert.equal(answers.appDomain, "office.acme.io");
  assert.ok(!JSON.stringify(answers).includes(PASSWORD), "answers never keep a password");
  assert.ok(!existsSync(path.join(s.installDir, ".env.production")), "the plan changes nothing");

  const e = docker();
  const exec = await run(s, ["install", "--json"], { phase: "execute", op, d: e });
  assert.equal(exec.exit, 0, exec.err);
  assert.deepEqual(e.keys(), ["docker:ps", "docker:ps", "compose:config", "docker:run", "compose:config", "compose:up"], "the stack check again under the lock");
  const check = e.calls.find((call) => call.args.includes("scripts/check-production-env.mjs"));
  assert.equal(check.input, "{\"services\":{}}", "the deploy check reads what Compose resolved");
  assert.ok(check.args.includes("--raw-env"));
  assert.ok(check.args.includes(`${s.installDir}:${s.installDir}:ro`), "found in review: the check sees the files Compose mounts (livekit.production.yaml)");
  const envFile = path.join(s.installDir, ".env.production");
  assert.equal(mode(envFile), 0o600);
  const values = parseEnvFile(readFileSync(envFile, "utf8"));
  assert.equal(values.SMTP_PASSWORD, PASSWORD);
  assert.equal(values.LIVEKIT_DOMAIN, "livekit.office.acme.io");
  assert.equal(parseKeyValue(readFileSync(path.join(s.installDir, "VERSION"), "utf8")).cli_image, RELEASE.images.cli);
  const conf = parseKeyValue(readFileSync(path.join(s.configDir, "install.conf"), "utf8"));
  assert.deepEqual([conf.INSTALL_DIR, conf.COMPOSE_PROJECT, conf.PUBLIC_IP], [s.installDir, "huddlecafe", IP]);
  for (const name of ["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml", "release.json"]) assert.ok(existsSync(path.join(s.installDir, name)), name);
  assert.equal(readJournal(s.configDir), null);
  // Found in review: what status --env-check comes back to.
  assert.equal(readFileSync(path.join(s.installDir, ".env.production.last-good"), "utf8"), readFileSync(path.join(s.installDir, ".env.production"), "utf8"));
  assert.ok(!existsSync(path.join(s.configDir, "ops", `${op}.secret`)), "unattended: no link minted, only the command printed");
  assert.match(exec.err, /OK Huddle Cafe v0\.2\.0 is running at https:\/\/office\.acme\.io/);
  assert.match(exec.err, /Sign in: sudo huddlecafe login-link/);
  const result = readFileSync(path.join(s.configDir, "ops", `${op}.result.json`), "utf8");
  const logDir = path.join(s.installDir, "logs");
  const logs = readdirSync(logDir).map((name) => readFileSync(path.join(logDir, name), "utf8")).join("");
  for (const text of [result, logs, exec.err, plan.err]) assert.ok(!text.includes(PASSWORD) && !text.includes(saved.livekit.secret), "no secret in output, logs or the result");

  const again = await run(s, FLAGS, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } });
  assert.equal(again.exit, 3);
  assert.match(again.err, /error\[HC_ALREADY_INSTALLED\]: Huddle Cafe v0\.2\.0 is already installed at/);
});

// Value: protects=an interactive install asks what flags did not answer, offers livekit.<app> and the saved answers,
// hides the password, waits for the user to say the test email arrived, and mints the sign-in link into the secret
// file only after HTTPS works; fails_when=a question is skipped, the link is printed, or mail counts as confirmed
// without the user; why_new=install; seam=scripted answers; no_claim=a real terminal
test("an interactive install asks, confirms mail with the user and leaves the sign-in link for the terminal", async (t) => {
  const s = server(t);
  const op = newOpId("install");
  const answers = ["office.acme.io", "", "ops@acme.io", "sendgrid", PASSWORD, "", "yes", "yes"];
  const asked = [];
  const prompter = (phase) => createPrompter({ phase, isTTY: true, output: { write: () => {} }, read: async (question) => { asked.push(question); return answers.shift(); } });
  const plan = await run(s, ["install", "--public-ip", IP], { phase: "plan", op, prompter });
  assert.equal(plan.exit, 0, plan.err);
  assert.equal(answers.length, 0, `every answer used: ${asked.join(" | ")}`);
  assert.ok(asked.some((q) => q.startsWith("The address for calls (LiveKit) [livekit.office.acme.io]")), asked.join(" | "));
  assert.ok(asked.some((q) => q.startsWith("Send mail from [noreply@office.acme.io]")));
  const saved = readPlan(s.configDir, op);
  assert.deepEqual([saved.smtp.user, saved.smtp.password, saved.mail.status], ["apikey", PASSWORD, "confirmed"]);
  const exec = await run(s, ["install"], { phase: "execute", op, prompter });
  assert.equal(exec.exit, 0, exec.err);
  assert.equal(readFileSync(path.join(s.configDir, "ops", `${op}.secret`), "utf8"),
    "https://office.acme.io/auth/verify?token=TOKEN123\nSign-in link for ops@acme.io, valid until 10:15 UTC, once.\n");
  assert.ok(!exec.err.includes("TOKEN123"), "the link only in the secret file");
  assert.match(exec.err, /Mail: confirmed/);
});

// Value: protects=each unattended refusal exits with its spec code before anything is written: DNS (4), a mail
// transport error (5, unless --skip-mail-test), another install's database volume (3), a release that does not match
// its checksums (3), a missing answer (2, naming the flag), an image that cannot be pulled (3), a --dns-wait out of
// range or a password file of two lines (2), and a one-line password file is read; fails_when=a refusal is skipped,
// exits 0 or writes files, or the file's password is not the one planned; why_new=install; seam=stand-ins; no_claim=none
test("an unattended install refuses with the spec's exit codes, naming the fix", async (t) => {
  const files = mkdtempSync(path.join(tmpdir(), "huddlecafe-password-"));
  t.after(() => rmSync(files, { recursive: true, force: true }));
  const twoLines = path.join(files, "two-lines");
  writeFileSync(twoLines, "first\nsecond\n");
  const cases = [
    [{ h: hooks({ dns: () => ["198.51.100.9"] }) }, 4, /HC_DNS_NOT_READY\]: after 0:00, office\.acme\.io points at 198\.51\.100\.9/],
    [{ d: docker({ "mail-test": { status: 1, stdout: `${JSON.stringify({ result: "failed", reply: "535", status: "5.7.8" })}\n`, stderr: "" } }) }, 5, /HC_MAIL_TEST_FAILED\]: The SMTP server refused the message \(535 5\.7\.8\)/],
    [{ d: docker({ "docker:volume": { status: 0, stdout: "dropin_app_data\n", stderr: "" }, "volume-db": { status: 0, stdout: "", stderr: "" } }) }, 3, /HC_VOLUME_GUARD\]: the Docker volume dropin_app_data already holds/],
    [{ argv: FLAGS.filter((flag, i) => flag !== "--admin-email" && FLAGS[i - 1] !== "--admin-email") }, 2, /HC_NO_TTY\]: Your email address \(the first admin\) needs a terminal; pass --admin-email/],
    [{ d: docker({ "docker:pull": (args) => ({ status: args.at(-1) === RELEASE.images.livekit ? 1 : 0, stdout: "", stderr: "" }) }) }, 3,
      /HC_IMAGE_PULL\]: the livekit image ghcr\.io\/metadot\/livekit@sha256:2{64} could not be downloaded \(exit 1\)/],
    [{ argv: [...FLAGS, "--dns-wait", "121"] }, 2, /HC_USAGE\]: --dns-wait takes a number of minutes from 0 to 120/],
    [{ argv: [...FLAGS, "--smtp-password-file", twoLines], env: {} }, 2, /HC_USAGE\]: --smtp-password-file must hold the password on one line/],
  ];
  for (const [options, exit, message] of cases) {
    const s = server(t);
    const result = await run(s, options.argv ?? FLAGS, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD }, ...options });
    assert.equal(result.exit, exit, result.err);
    assert.match(result.err, message);
    assert.ok(!existsSync(path.join(s.installDir, ".env.production")));
  }
  const skipped = server(t);
  const op = newOpId("install");
  const failing = docker({ "mail-test": () => assert.fail("--skip-mail-test sends nothing") });
  assert.equal((await run(skipped, [...FLAGS, "--skip-mail-test"], { phase: "plan", op, d: failing, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } })).exit, 0);
  assert.equal(readPlan(skipped.configDir, op).mail.status, "unconfirmed");

  const fromFile = server(t);
  const fileOp = newOpId("install");
  const oneLine = path.join(files, "one-line");
  writeFileSync(oneLine, `${PASSWORD}\r\n`);
  const d = docker();
  assert.equal((await run(fromFile, [...FLAGS, "--smtp-password-file", oneLine], { phase: "plan", op: fileOp, d })).exit, 0);
  assert.equal(readPlan(fromFile.configDir, fileOp).smtp.password, PASSWORD, "the file's one line, its line ending dropped");
  assert.equal(d.calls.find((call) => call.args.includes("scripts/mail-test.mjs")).env.SMTP_PASSWORD, PASSWORD);

  const tampered = server(t);
  writeFileSync(path.join(tampered.configDir, "release", "Caddyfile"), "changed\n");
  const refused = await run(tampered, FLAGS, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } });
  assert.equal(refused.exit, 3);
  assert.match(refused.err, /HC_NO_RELEASE\]: Caddyfile in .* does not match the release's SHA256SUMS/);
});

async function planned(t, options = {}) {
  const s = server(t);
  const op = newOpId("install");
  const plan = await run(s, FLAGS, { phase: "plan", op, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD }, ...options });
  assert.equal(plan.exit, 0, plan.err);
  return { s, op };
}

// Value: protects=a failure before the install is ready undoes it (abort-only): the stack stopped, every written file
// removed, the journal cleared; an install that answers locally but not yet over HTTPS is kept and exits 7; an
// earlier install that stopped part-way is undone before a new one; fails_when=a failed install leaves files or a
// journal behind, awaiting DNS reads as a failure or success, or a stale journal blocks the rerun; why_new=install;
// seam=stand-ins; no_claim=Compose actually stopping containers
test("a failed install is undone, one waiting for its certificate is kept, and a stopped one is undone first", async (t) => {
  const refused = await planned(t);
  const check = docker({ "env-check": { status: 1, stdout: "", stderr: "error[PROD_ENV_SMTP_HOST]: SMTP_HOST is not set.\n" } });
  const failed = await run(refused.s, ["install"], { phase: "execute", op: refused.op, d: check });
  assert.equal(failed.exit, 3);
  assert.match(failed.err, /error\[PROD_ENV_SMTP_HOST\]/);
  assert.match(failed.err, /HC_ENV_CHECK/);
  assert.ok(check.keys().includes("compose:down"), "stopped");
  for (const name of [".env.production", "VERSION", "Caddyfile"]) assert.ok(!existsSync(path.join(refused.s.installDir, name)), name);
  assert.equal(readJournal(refused.s.configDir), null);

  const dead = await planned(t);
  const never = await run(dead.s, ["install"], { phase: "execute", op: dead.op, h: hooks({ probe: async () => ({ error: "ECONNREFUSED" }) }) });
  assert.equal(never.exit, 6, never.err);
  assert.match(never.err, /HC_START_FAILED\]: the app did not answer within 10:00 min\. The install was undone/);
  assert.ok(!existsSync(path.join(dead.s.installDir, ".env.production")));

  const waiting = await planned(t);
  const probe = async (url) => (url.startsWith("http:") ? { ok: true, status: 200, body: { ok: true, commit: COMMIT } } : { error: "CERT_HAS_EXPIRED" });
  const awaiting = await run(waiting.s, ["install"], { phase: "execute", op: waiting.op, h: hooks({ probe }) });
  assert.equal(awaiting.exit, 7, awaiting.err);
  assert.match(awaiting.err, /Installed, waiting for DNS or the certificate for https:\/\/office\.acme\.io \(HTTPS answered CERT_HAS_EXPIRED\)/);
  assert.ok(existsSync(path.join(waiting.s.installDir, "VERSION")), "kept: it is installed");
  assert.ok(!existsSync(path.join(waiting.s.installDir, ".env.production.last-good")), "found in review: not the settings to come back to until people reach it");

  const stopped = server(t);
  recordStep(stopped.configDir, { op: "install", step: "start", install_dir: stopped.installDir });
  mkdirSync(stopped.installDir, { recursive: true });
  writeFileSync(path.join(stopped.installDir, "docker-compose.production.yml"), "services: {}\n");
  writeFileSync(path.join(stopped.installDir, ".env.production"), "APP_DOMAIN=old.example.org\n");
  const op = newOpId("install");
  const rerun = await run(stopped, FLAGS, { phase: "plan", op, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } });
  assert.equal(rerun.exit, 0, rerun.err);
  assert.match(rerun.err, /An earlier install stopped at step start; this one undoes it first/);
  const d = docker();
  assert.equal((await run(stopped, ["install"], { phase: "execute", op, d })).exit, 0);
  assert.equal(d.keys()[0], "compose:down", "the old attempt is stopped first");
  assert.equal(parseEnvFile(readFileSync(path.join(stopped.installDir, ".env.production"), "utf8")).APP_DOMAIN, "office.acme.io");

  // Found in 10d: stopped after VERSION was written (the last step before the record closes), the install had
  // finished. The rerun closes the record and changes nothing: no question, no undo, no compose call.
  const finished = server(t);
  recordStep(finished.configDir, { op: "install", step: "start", install_dir: finished.installDir });
  mkdirSync(finished.installDir, { recursive: true });
  writeFileSync(path.join(finished.installDir, "VERSION"), renderVersionFile(RELEASE));
  writeFileSync(path.join(finished.installDir, ".env.production"), "APP_DOMAIN=office.acme.io\n");
  const fop = newOpId("install");
  const closing = await run(finished, ["install"], { phase: "plan", op: fop });
  assert.equal(closing.exit, 0, closing.err);
  assert.match(closing.err, /The earlier install on this server had finished; only its record was left open/);
  const fd = docker();
  const closed = await run(finished, ["install"], { phase: "execute", op: fop, d: fd });
  assert.equal(closed.exit, 0, closed.err);
  assert.equal(readJournal(finished.configDir), null, "the record is closed");
  assert.deepEqual(fd.keys(), [], "nothing is stopped, started or removed");
  assert.equal(readFileSync(path.join(finished.installDir, ".env.production"), "utf8"), "APP_DOMAIN=office.acme.io\n");
  assert.match(closed.err, /run sudo huddlecafe status --env-check to record its settings/);
  // Found in review: the close-only step refuses, rather than reporting done, when the record changed since the plan.
  const swapped = server(t);
  recordStep(swapped.configDir, { op: "install", step: "start", install_dir: swapped.installDir });
  mkdirSync(swapped.installDir, { recursive: true });
  writeFileSync(path.join(swapped.installDir, "VERSION"), renderVersionFile(RELEASE));
  const sop = newOpId("install");
  assert.equal((await run(swapped, ["install"], { phase: "plan", op: sop })).exit, 0);
  recordStep(swapped.configDir, { op: "install", step: "finish", install_dir: swapped.installDir });
  const notClosed = await run(swapped, ["install"], { phase: "execute", op: sop });
  assert.equal(notClosed.exit, 3, notClosed.err);
  assert.match(notClosed.err, /error\[HC_PLAN_STALE\]: the earlier install's record changed since the plan \(now install at step finish\)/);
  assert.doesNotMatch(notClosed.err, /is complete/);
  assert.equal(readJournal(swapped.configDir).step, "finish", "the changed record is left as it is");
  // Found in review: under the lock, the attempt the plan would undo must still be unfinished. Finished meanwhile
  // (a whole VERSION written by another rerun), nothing is undone.
  const raced = server(t);
  recordStep(raced.configDir, { op: "install", step: "start", install_dir: raced.installDir });
  mkdirSync(raced.installDir, { recursive: true });
  writeFileSync(path.join(raced.installDir, ".env.production"), "APP_DOMAIN=office.acme.io\n");
  const rop = newOpId("install");
  assert.equal((await run(raced, FLAGS, { phase: "plan", op: rop, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } })).exit, 0);
  writeFileSync(path.join(raced.installDir, "VERSION"), renderVersionFile(RELEASE));
  const rd = docker();
  const racedRun = await run(raced, ["install"], { phase: "execute", op: rop, d: rd });
  assert.equal(racedRun.exit, 3, racedRun.err);
  assert.match(racedRun.err, /error\[HC_PLAN_STALE\]: the install's record changed since the plan/);
  assert.ok(!rd.keys().includes("compose:down"), "nothing is undone");
  assert.equal(readFileSync(path.join(raced.installDir, ".env.production"), "utf8"), "APP_DOMAIN=office.acme.io\n");
  // Found in review: the record moved on (no VERSION), or a record appeared after a plan that saw none: refused too.
  for (const [setup, after] of [
    [(x) => recordStep(x.configDir, { op: "install", step: "start", install_dir: x.installDir }), (x) => recordStep(x.configDir, { op: "install", step: "write", install_dir: x.installDir })],
    [() => {}, (x) => recordStep(x.configDir, { op: "restore-install", step: "write", install_dir: x.installDir })],
  ]) {
    const x = server(t);
    setup(x);
    const xop = newOpId("install");
    assert.equal((await run(x, FLAGS, { phase: "plan", op: xop, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } })).exit, 0);
    after(x);
    const xd = docker();
    const moved = await run(x, ["install"], { phase: "execute", op: xop, d: xd });
    assert.equal(moved.exit, 3, moved.err);
    assert.match(moved.err, /HC_PLAN_STALE/);
    assert.ok(!xd.keys().includes("compose:down") && !existsSync(path.join(x.installDir, "VERSION")), "nothing undone or installed");
  }

  // Found in review: a VERSION cut short (an older release wrote it in place) is refused, never undone: it most
  // likely belongs to a finished install.
  const cut = server(t);
  recordStep(cut.configDir, { op: "install", step: "start", install_dir: cut.installDir });
  mkdirSync(cut.installDir, { recursive: true });
  writeFileSync(path.join(cut.installDir, "VERSION"), renderVersionFile(RELEASE).split("\n").slice(0, 4).join("\n"));
  writeFileSync(path.join(cut.installDir, ".env.production"), "APP_DOMAIN=office.acme.io\n");
  const cutRun = await run(cut, FLAGS, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } });
  assert.equal(cutRun.exit, 11, cutRun.err);
  assert.match(cutRun.err, /error\[HC_JOURNAL_UNFINISHED\]: .*\/VERSION is there but incomplete, beside an open install record; nothing was changed/);
  assert.ok(existsSync(path.join(cut.installDir, ".env.production")), "nothing undone");

  const elsewhere = server(t);
  recordStep(elsewhere.configDir, { op: "install", step: "start", install_dir: "/srv/first-try" });
  const moved = await run(elsewhere, FLAGS, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } });
  assert.equal(moved.exit, 11, "found in review: a rerun into another directory would orphan the first attempt");
  assert.match(moved.err, /Fix: Run sudo huddlecafe install --dir \/srv\/first-try again/);

  const other = server(t);
  recordStep(other.configDir, { op: "update", step: "candidate" });
  const blocked = await run(other, FLAGS, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } });
  assert.equal(blocked.exit, 11, "another operation's journal still blocks");
});

// Value: protects=readiness requires the release's own commit over HTTPS and treats a degraded answer as not ready;
// fails_when=an older image answering, or a degraded one, counts as installed; why_new=install; seam=stand-in probe;
// no_claim=none
test("readiness wants the release's commit, healthy, over HTTPS", async () => {
  const context = (body) => ({ out: { line: () => {} }, hooks: hooks({ probe: async () => ({ ok: true, status: 200, body }) }) });
  assert.deepEqual(await readiness(context({ ok: true, commit: COMMIT }), { appDomain: "office.acme.io", commit: COMMIT }), { state: "ready" });
  assert.equal((await readiness(context({ ok: true, commit: "feedfacefeedface" }), { appDomain: "office.acme.io", commit: COMMIT })).state, "failed");
  assert.equal((await readiness(context({ ok: true, status: "degraded", commit: COMMIT }), { appDomain: "office.acme.io", commit: COMMIT })).state, "degraded");
});

// Value: protects=the interactive mail loop: a timeout is named, change asks the settings again without the flags
// (SES asks its region), not-yet then retry sends again, skip leaves mail unconfirmed (not-seen), and "no" stops;
// fails_when=change reuses the old settings, a branch is lost, skip counts as confirmed, or no installs anyway;
// why_new=only the yes answer was tested; seam=scripted answers and stand-in docker; no_claim=a real SMTP server
test("the interactive mail test can change the settings, retry and skip, and no at the end installs nothing", async (t) => {
  const s = server(t);
  const op = newOpId("install");
  const sesPassword = "ses_smtp_password_value_5678";
  const outcomes = [{ result: "timeout", code: "ETIMEDOUT", reply: null, status: null }, { result: "accepted", reply: "250" }, { result: "accepted", reply: "250" }];
  const d = docker({ "mail-test": () => ({ status: 0, stdout: `${JSON.stringify(outcomes.shift() ?? assert.fail("a fourth test email"))}\n`, stderr: "" }) });
  const answers = ["", "change", "ses", "eu-west-1", "ses-smtp-user", sesPassword, "", "not-yet", "retry", "skip", "no"];
  const asked = [];
  // Out of answers is a failure, not a loop: a broken branch would otherwise ask forever.
  const prompter = (phase) => createPrompter({ phase, isTTY: true, output: { write: () => {} },
    read: async (question) => { asked.push(question); if (answers.length === 0) throw new Error(`no answer left for: ${question}`); return answers.shift(); } });
  const plan = await run(s, FLAGS.filter((flag) => flag !== "--yes"), { phase: "plan", op, d, prompter, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } });
  assert.equal(plan.exit, 2, plan.err);
  assert.equal(answers.length, 0, `every answer used: ${asked.join(" | ")}`);
  assert.match(plan.err, /FAIL No answer from the SMTP server within 30 seconds/);
  assert.ok(plan.err.includes("https://resend.com/api-keys"));
  const changed = plan.err.slice(plan.err.indexOf("FAIL"), plan.err.indexOf("Sending a test email", plan.err.indexOf("FAIL")));
  assert.ok(changed.includes("https://resend.com/domains"), "a failed send links back to the current provider");
  assert.ok(changed.includes("https://console.aws.amazon.com/ses/home#/smtp"), "changing providers shows the new link before retrying");
  assert.ok(!plan.err.includes("\x1b"), "a plain output sink keeps the full URL without terminal escapes");
  assert.ok(asked.some((q) => q.startsWith("Mail provider (resend/postmark/sendgrid/mailgun/ses/other) [resend]")), "change offers the earlier preset");
  assert.ok(asked.some((q) => q.startsWith("Amazon SES region")), asked.join(" | "));
  assert.match(plan.err, /Wait a minute and look in spam\. SMTP credentials are not your IAM access key/, "not-yet gives the new provider's hint");
  assert.match(plan.err, /Wait a minute[^\n]*\n  https:\/\/console\.aws\.amazon\.com\/ses\/home#\/smtp/, "missing mail links to the new provider");
  assert.ok(asked.some((q) => q.startsWith("Then (retry/change/skip)")), asked.join(" | "));
  const sent = d.calls.filter((call) => call.args.includes("scripts/mail-test.mjs")).map((call) => call.env);
  assert.equal(sent.length, 3, "sent, changed and sent, retried");
  assert.deepEqual([sent[0].SMTP_HOST, sent[0].SMTP_PASSWORD], ["smtp.resend.com", PASSWORD]);
  assert.deepEqual([sent[1].SMTP_HOST, sent[1].SMTP_USER, sent[1].SMTP_PASSWORD], ["email-smtp.eu-west-1.amazonaws.com", "ses-smtp-user", sesPassword]);
  assert.match(plan.err, /mail {3}email-smtp\.eu-west-1\.amazonaws\.com:587 \(starttls\), from noreply@acme\.io: unconfirmed/);
  assert.match(plan.err, /HC_USAGE\]: stopped before installing; nothing was changed/);
  assert.ok(!existsSync(path.join(s.configDir, "ops", `${op}.json`)), "no plan to execute");
  const saved = JSON.parse(readFileSync(path.join(s.configDir, "install-answers.json"), "utf8"));
  assert.deepEqual([saved.smtp.preset, saved.smtp.region, saved.smtp.user], ["ses", "eu-west-1", "ses-smtp-user"], "the changed settings are the next run's defaults");
  assert.ok(!JSON.stringify(saved).includes(sesPassword) && !plan.err.includes(sesPassword));
});

// Value: protects=the DNS wait merges both public resolvers, falls back to the system resolver (and says so) when
// neither answers, and keeps checking until the records appear or the wait runs out; fails_when=a resolver failure
// reads as "no record", a stale record from one resolver is hidden, or the wait gives up at once or never;
// why_new=install's DNS step was tested only with one answer; seam=injected lookup and clock; no_claim=real resolvers
test("the DNS wait merges the resolvers, falls back to the system's, and waits for the records", async () => {
  const unreachable = async (server, _host, type) => { if (server) throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" }); return type === "A" ? [IP] : []; };
  assert.deepEqual(await lookupHosts(["office.acme.io"], unreachable), { results: { "office.acme.io": { a: [IP], aaaa: [] } }, checked: false });
  const split = async (server, _host, type) => (type === "A" ? [server === "1.1.1.1" ? IP : "198.51.100.9"] : []);
  const { results, checked } = await lookupHosts(["office.acme.io"], split);
  assert.equal(checked, true);
  assert.equal(classifyRecord(results["office.acme.io"], IP).state, "wrong", "a stale answer from one resolver is not hidden");
  // Found in review: both answer A but time out on AAAA; the system resolver is asked, so a stale AAAA is seen.
  const noAaaa = async (server, _host, type) => {
    if (type === "A") return [IP];
    if (server) throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" });
    return ["2001:db8::dead"];
  };
  const stale = await lookupHosts(["office.acme.io"], noAaaa);
  assert.equal(classifyRecord(stale.results["office.acme.io"], IP).state, "aaaa", "a stale AAAA is not hidden by resolvers that did not answer it");
  // Found in review: no resolver answers AAAA at all: said to be unchecked, never taken for "no AAAA record".
  const silent6 = async (_server, _host, type) => { if (type === "A") return [IP]; throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" }); };
  assert.equal((await lookupHosts(["office.acme.io"], silent6)).results["office.acme.io"].aaaaUnchecked, true);
  // Found in review: also when the public resolvers answer nothing and the system's answers A but not AAAA.
  const systemOnly = async (server, _host, type) => { if (server || type === "AAAA") throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" }); return [IP]; };
  assert.equal((await lookupHosts(["office.acme.io"], systemOnly)).results["office.acme.io"].aaaaUnchecked, true);
  const said = [];
  await waitForDns({ out: { line: (l) => said.push(l), mark: { ok: "OK", warn: "WARN" } }, hooks: { now: () => 0, sleep: async () => {}, lookup: silent6 } },
    { hosts: ["office.acme.io"], publicIp: IP, waitMinutes: 0 });
  assert.match(said.join("\n"), /office\.acme\.io: resolves to 203\.0\.113\.7 \(its AAAA records could not be checked/);

  const lines = [];
  let now = 0;
  let ticks = 0;
  const context = (lookup) => ({ out: { line: (l) => lines.push(l), mark: { ok: "OK", warn: "WARN" } }, hooks: { now: () => now, sleep: async (ms) => { now += ms; ticks++; }, lookup } });
  const appearing = async (server, host, type) => (type === "A" && ticks >= 2 ? [IP] : []);
  const states = await waitForDns(context(appearing), { hosts: ["office.acme.io", "livekit.office.acme.io"], publicIp: IP, waitMinutes: 15 });
  assert.deepEqual(Object.values(states).map((state) => state.state), ["ok", "ok"]);
  assert.equal(lines.filter((l) => l === "WARN office.acme.io: not found yet").length, 1, "a line only when it changes");
  assert.ok(lines.includes(`OK office.acme.io: resolves to ${IP}`));

  lines.length = 0;
  now = 0;
  await assert.rejects(waitForDns(context(async (server) => { if (server) throw new Error("timeout"); return []; }), { hosts: ["office.acme.io"], publicIp: IP, waitMinutes: 1 }),
    (error) => error.code === "HC_DNS_NOT_READY" && /^after 1:00, office\.acme\.io not found yet/.test(error.message));
  assert.match(lines.join("\n"), /not found yet \(Not checked against public resolvers: 1\.1\.1\.1 and 8\.8\.8\.8 did not answer\)/);
});

// Value: protects=the execute phase keeps install.conf's other lines (setting only its own keys), and a failing
// docker compose up is undone (stack stopped, written files removed, journal cleared) with Compose's last error line;
// fails_when=install.conf is overwritten, or a stack that did not start is left half-installed; why_new=only the deploy
// check's refusal was tested; seam=stand-in docker; no_claim=Compose actually stopping containers
test("the execute phase keeps install.conf's other lines, and a stack that does not start is undone", async (t) => {
  const kept = await planned(t);
  writeFileSync(path.join(kept.s.configDir, "install.conf"), `# set by the operator\nHUDDLECAFE_CLI_IMAGE=huddlecafe-cli:local\nPUBLIC_IP=198.51.100.1\n`);
  assert.equal((await run(kept.s, ["install"], { phase: "execute", op: kept.op })).exit, 0);
  const text = readFileSync(path.join(kept.s.configDir, "install.conf"), "utf8");
  assert.ok(text.startsWith("# set by the operator\nHUDDLECAFE_CLI_IMAGE=huddlecafe-cli:local\n"), text);
  assert.equal(parseKeyValue(text).PUBLIC_IP, IP);
  assert.equal(parseKeyValue(text).INSTALL_DIR, kept.s.installDir);

  const broken = await planned(t);
  const d = docker({ "compose:up": { status: 1, stdout: "", stderr: "Creating network\nError response from daemon: port 443 is already allocated\n" } });
  const failed = await run(broken.s, ["install"], { phase: "execute", op: broken.op, d });
  assert.equal(failed.exit, 1, failed.err);
  assert.match(failed.err, /HC_COMPOSE_FAILED\]: docker compose up failed \(exit 1\): Error response from daemon: port 443 is already allocated/);
  assert.deepEqual(d.keys().slice(-2), ["compose:up", "compose:down"], "stopped after the failed start");
  for (const name of [".env.production", "VERSION", "docker-compose.production.yml", "release.json"]) assert.ok(!existsSync(path.join(broken.s.installDir, name)), name);
  assert.equal(readJournal(broken.s.configDir), null);
});

// Value: protects=the spec rule that CLI output names only commands that exist; fails_when=a message tells people to
// run a command that is not there (update, backup) before it ships; why_new=install's closing block names commands;
// seam=the source as text; no_claim=prose outside the CLI
test("every command the CLI and the shim tell people to run exists", () => {
  const names = new Set(COMMANDS.map((command) => command.name));
  const sources = [...readdirSync(path.join(root, "scripts/cli")).map((name) => path.join("scripts/cli", name)), "scripts/huddlecafe", "scripts/release/install.sh"];
  const named = sources.flatMap((file) => [...readFileSync(path.join(root, file), "utf8").matchAll(/sudo huddlecafe ([a-z][a-z-]*)/g)].map((m) => `${m[1]} (${file})`));
  assert.ok(named.length > 5);
  assert.deepEqual(named.filter((entry) => !names.has(entry.split(" ")[0])), []);
  assert.ok(new CliError("HC_NO_RELEASE", "x").exit === 3);
});

// Value: protects=Mailgun's region is asked on a terminal (an EU domain needs smtp.eu.mailgun.org) and defaults to US
// without one; fails_when=the region is never asked and an EU domain gets the US host; why_new=found in review (the
// coverage audit); seam=scripted answers; no_claim=Mailgun's hosts
test("Mailgun's region is asked on a terminal and defaults to the US host without one", async (t) => {
  const s = server(t);
  const op = newOpId("install");
  const answers = ["mailgun", "eu", "postmaster@mg.acme.io", PASSWORD, "", "yes", "yes"];
  const prompter = (phase) => createPrompter({ phase, isTTY: true, output: { write: () => {} }, read: async () => answers.shift() });
  const argv = ["install", "--public-ip", IP, "--app-domain", "office.acme.io", "--livekit-domain", "livekit.office.acme.io", "--admin-email", "ops@acme.io"];
  const plan = await run(s, argv, { phase: "plan", op, prompter });
  assert.equal(plan.exit, 0, plan.err);
  assert.equal(readPlan(s.configDir, op).smtp.host, "smtp.eu.mailgun.org");
  const quiet = server(t);
  const qop = newOpId("install");
  const unattended = FLAGS.map((flag) => (flag === "resend" ? "mailgun" : flag));
  assert.equal((await run(quiet, [...unattended, "--smtp-user", "postmaster@mg.acme.io"], { phase: "plan", op: qop, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } })).exit, 0);
  assert.equal(readPlan(quiet.configDir, qop).smtp.host, "smtp.mailgun.org");
});

// Value: protects=an unattended install can set up a mail server that takes no user name: `--smtp-user -` is no user
// (as the answer `-` is), and no password is then asked; fails_when=the flag is stored literally as the user `-`, or
// the install stops for a password with no terminal; why_new=found in 10d (the flag kept "-"); seam=the plan an
// unattended run writes; no_claim=a relay accepting mail without credentials
test("--smtp-user - sets up a mail server with no user name, unattended", async (t) => {
  const s = server(t);
  const op = newOpId("install");
  const argv = [...FLAGS.map((flag) => (flag === "resend" ? "other" : flag)), "--smtp-host", "relay.acme.io", "--smtp-port", "25",
    "--smtp-secure", "starttls", "--smtp-user", "-"];
  const plan = await run(s, argv, { phase: "plan", op });
  assert.equal(plan.exit, 0, plan.err);
  const smtp = readPlan(s.configDir, op).smtp;
  assert.deepEqual([smtp.host, smtp.port, smtp.user, smtp.password], ["relay.acme.io", "25", "", ""]);
  // Found in a release rehearsal: a password with no user name is refused in the plan, before the images are
  // downloaded (found in review: the mail answers come before the pull); the settings check refused the pair only after.
  const both = await run(s, argv, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: "a-password" } });
  assert.equal(both.exit, 2, both.err);
  assert.match(both.err, /HC_USAGE\]: --smtp-user - is a mail server with no user name, which takes no password, but a password was given/);
  assert.doesNotMatch(both.err, /a-password/);
  assert.ok(!both.d.keys().includes("docker:pull"), `no image pulled: ${both.d.keys().join(", ")}`);
});

// Value: protects=a degraded app after install is kept (installed, VERSION written) and exits 6 naming the reason
// code, and an execute phase refuses a staged release that changed since its plan; fails_when=a degraded install is
// undone or reads as success, or files from another release are installed under the plan's name; why_new=found in
// review (the plan audit); seam=stand-ins; no_claim=none
test("a degraded install is kept with its reason, and a release swapped after the plan is refused", async (t) => {
  const degraded = await planned(t);
  const d = docker({ "compose:exec": { status: 0, stdout: "Health: degraded (INSTANCE_SETTINGS_RECREATED). Fix: save them.\n", stderr: "" } });
  const result = await run(degraded.s, ["install"], { phase: "execute", op: degraded.op, d,
    h: hooks({ probe: async () => ({ ok: true, status: 200, body: { ok: true, status: "degraded", commit: COMMIT } }) }) });
  assert.equal(result.exit, 6, result.err);
  assert.match(result.err, /HC_START_FAILED\]: Huddle Cafe v0\.2\.0 is installed and running at https:\/\/office\.acme\.io, but reports degraded \(INSTANCE_SETTINGS_RECREATED\)/);
  assert.match(result.err, /Fix: Sign in with sudo huddlecafe login-link, save the settings on the Instance settings page/);
  assert.ok(existsSync(path.join(degraded.s.installDir, "VERSION")), "kept");
  assert.ok(!d.keys().includes("compose:down"));

  const swapped = await planned(t);
  const other = { ...RELEASE, tag: "v0.2.1" };
  const json = `${JSON.stringify(other, null, 2)}\n`;
  writeFileSync(path.join(swapped.s.configDir, "release", "release.json"), json);
  const sums = path.join(swapped.s.configDir, "release", "SHA256SUMS");
  writeFileSync(sums, readFileSync(sums, "utf8").replace(/^\S+ {2}release\.json$/m, `${createHash("sha256").update(json).digest("hex")}  release.json`));
  const refused = await run(swapped.s, ["install"], { phase: "execute", op: swapped.op });
  assert.equal(refused.exit, 3, refused.err);
  assert.match(refused.err, /HC_NO_RELEASE\]: the staged release changed since the plan \(v0\.2\.1, planned v0\.2\.0\)/);
  assert.ok(!existsSync(path.join(swapped.s.installDir, ".env.production")));

  // Found in review (10e): the same tag and commit from another repository (another origin) staged meanwhile.
  const elsewhere = await planned(t);
  const moved = `${JSON.stringify({ ...RELEASE, origin: "https://github.com/someone-else/huddlecafe" }, null, 2)}\n`;
  writeFileSync(path.join(elsewhere.s.configDir, "release", "release.json"), moved);
  const movedSums = path.join(elsewhere.s.configDir, "release", "SHA256SUMS");
  writeFileSync(movedSums, readFileSync(movedSums, "utf8").replace(/^\S+ {2}release\.json$/m, `${createHash("sha256").update(moved).digest("hex")}  release.json`));
  const refusedMoved = await run(elsewhere.s, ["install"], { phase: "execute", op: elsewhere.op });
  assert.equal(refusedMoved.exit, 3, refusedMoved.err);
  assert.match(refusedMoved.err, /HC_NO_RELEASE\]: the staged release changed since the plan \(v0\.2\.0 from https:\/\/github\.com\/someone-else\/huddlecafe, planned v0\.2\.0\)/);
  assert.ok(!existsSync(path.join(elsewhere.s.installDir, ".env.production")));
});

// Value: protects=an install made by hand (no VERSION, but its .env.production or Compose file), Huddle Cafe
// containers already on the server, or another container publishing our ports stop a new install before it changes
// anything, and the hand-made install's files are left exactly as they were; fails_when=the installer writes over
// (or, on failure, deletes) another install's secrets, or takes over a running stack; why_new=found in review (every
// reader); seam=stand-in docker; no_claim=Docker's labels on a real host
test("an existing install, a running stack or a container on our ports stops a new install untouched", async (t) => {
  const manual = server(t);
  mkdirSync(manual.installDir, { recursive: true });
  writeFileSync(path.join(manual.installDir, ".env.production"), "APP_DOMAIN=old.acme.io\nLIVEKIT_API_SECRET=keep-this-secret-value\n");
  const refused = await run(manual, FLAGS, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } });
  assert.equal(refused.exit, 3, refused.err);
  assert.match(refused.err, /HC_ALREADY_INSTALLED\]: .*opt already holds an install \(\.env\.production\), made without the installer/);
  assert.equal(readFileSync(path.join(manual.installDir, ".env.production"), "utf8"), "APP_DOMAIN=old.acme.io\nLIVEKIT_API_SECRET=keep-this-secret-value\n");

  const running = server(t);
  const stack = await run(running, FLAGS, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD },
    d: docker({ "docker:ps": (args) => ({ status: 0, stdout: args.includes("-a") ? "3f2a1b\n" : "", stderr: "" }) }) });
  assert.equal(stack.exit, 3);
  assert.match(stack.err, /HC_ALREADY_INSTALLED\]: Huddle Cafe containers already exist on this server/);

  const busy = server(t);
  const port = await run(busy, FLAGS, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD },
    d: docker({ "docker:ps": (args) => ({ status: 0, stdout: args.includes("-a") ? "" : "web 0.0.0.0:443->443/tcp\n", stderr: "" }) }) });
  assert.equal(port.exit, 3);
  assert.match(port.err, /HC_SHIM_PORT_TAKEN\]: the Docker container web publishes port 443\.\nFix: Stop it \(docker stop web\)/);

  const probeBroken = server(t);
  const broken = await run(probeBroken, FLAGS, { phase: "plan", op: newOpId("install"), env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD },
    d: docker({ "docker:volume": { status: 0, stdout: "other_app_data\n", stderr: "" }, "volume-db": { status: 125, stdout: "", stderr: "" } }) });
  assert.equal(broken.exit, 1, "found in review: a probe that did not run is not 'no database'");
  assert.match(broken.err, /could not look inside the Docker volume other_app_data \(exit 125\)/);
});

// Value: protects=an undo that cannot stop the stack keeps the files and the journal (so the rerun can finish it),
// undo puts install.conf back, a failed execute still leaves its --json result, and an app that answered once and then
// died is a failure, not "waiting for the certificate"; fails_when=undo deletes what a retry needs, install.conf keeps
// the failed install's directory, a failure prints no result, or a dead app is kept; why_new=found in review (outside
// and adversarial readers); seam=stand-ins; no_claim=none
test("undo keeps what a retry needs, restores install.conf, and a dead app is not kept", async (t) => {
  const stuck = await planned(t);
  writeFileSync(path.join(stuck.s.configDir, "install.conf"), "HUDDLECAFE_CLI_IMAGE=mine\n");
  // The plan read install.conf before this write in real use; plan again so it records the operator's file.
  const op = newOpId("install");
  assert.equal((await run(stuck.s, FLAGS, { phase: "plan", op, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } })).exit, 0);
  const d = docker({ "env-check": { status: 1, stdout: "", stderr: "" }, "compose:down": { status: 1, stdout: "", stderr: "" } });
  const failed = await run(stuck.s, ["install", "--json"], { phase: "execute", op, d });
  assert.equal(failed.exit, 11, `found in review: recovery failed is exit 11: ${failed.err}`);
  assert.match(failed.err, /HC_COMPOSE_FAILED\]: the install could not be undone: docker compose down failed/);
  assert.ok(existsSync(path.join(stuck.s.installDir, ".env.production")), "kept for the retry");
  assert.equal(readJournal(stuck.s.configDir)?.op, "install", "the journal stays, so a rerun finishes the undo");
  assert.equal(JSON.parse(readFileSync(path.join(stuck.s.configDir, "ops", `${op}.result.json`), "utf8")).code, "HC_COMPOSE_FAILED", "found in review: the --json result is written");

  const restored = server(t);
  writeFileSync(path.join(restored.configDir, "install.conf"), "HUDDLECAFE_CLI_IMAGE=mine\n");
  const rop = newOpId("install");
  assert.equal((await run(restored, FLAGS, { phase: "plan", op: rop, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } })).exit, 0);
  assert.equal((await run(restored, ["install"], { phase: "execute", op: rop, d: docker({ "env-check": { status: 1, stdout: "", stderr: "" } }) })).exit, 3);
  assert.equal(readFileSync(path.join(restored.configDir, "install.conf"), "utf8"), "HUDDLECAFE_CLI_IMAGE=mine\n");

  let calls = 0;
  const flapping = async (url) => (url.startsWith("http:") && calls++ === 0 ? { ok: true, status: 200, body: { ok: true, commit: COMMIT } } : { error: "ECONNREFUSED" });
  const context = { out: { line: () => {} }, hooks: hooks({ probe: flapping }) };
  assert.equal((await readiness(context, { appDomain: "office.acme.io", commit: COMMIT })).state, "failed");
});

// Value: protects=--yes is unattended even on a terminal (no inbox question), the execute phase re-checks for a
// stack under the lock (two plans can race), and a retry after an interrupted attempt restores the operator's
// original install.conf from the journal, not the attempt's copy; fails_when=a scripted install stalls on a
// question, a second install replaces the first's stack, or undo restores the wrong install.conf; why_new=found in
// review (bot threads); seam=stand-ins and scripted answers; no_claim=real concurrency
test("--yes asks nothing about mail, execute re-checks for a stack, and a retry restores the original install.conf", async (t) => {
  const s = server(t);
  const op = newOpId("install");
  const prompter = (phase) => createPrompter({ phase, isTTY: true, output: { write: () => {} }, read: async (question) => assert.fail(`asked: ${question}`) });
  const plan = await run(s, FLAGS, { phase: "plan", op, prompter, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } });
  assert.equal(plan.exit, 0, plan.err);
  assert.equal(readPlan(s.configDir, op).mail.status, "accepted");

  const raced = await planned(t);
  const d = docker({ "docker:ps": (args) => ({ status: 0, stdout: args.includes("-a") ? "7c1d2e\n" : "", stderr: "" }) });
  const result = await run(raced.s, ["install"], { phase: "execute", op: raced.op, d });
  assert.equal(result.exit, 3, result.err);
  assert.match(result.err, /HC_ALREADY_INSTALLED\]: Huddle Cafe containers already exist/);
  assert.ok(!existsSync(path.join(raced.s.installDir, ".env.production")), "nothing written");

  const retry = server(t);
  writeFileSync(path.join(retry.configDir, "install.conf"), "INSTALL_DIR=/from/the/failed/attempt\n");
  recordStep(retry.configDir, { op: "install", step: "start", install_dir: retry.installDir, conf_before: "HUDDLECAFE_CLI_IMAGE=mine\n" });
  const rop = newOpId("install");
  assert.equal((await run(retry, FLAGS, { phase: "plan", op: rop, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } })).exit, 0);
  assert.equal((await run(retry, ["install"], { phase: "execute", op: rop, d: docker({ "env-check": { status: 1, stdout: "", stderr: "" } }) })).exit, 3);
  assert.equal(readFileSync(path.join(retry.configDir, "install.conf"), "utf8"), "HUDDLECAFE_CLI_IMAGE=mine\n", "the operator's original, from the journal");
});

// Value: protects=install sets HUDDLECAFE_CADDY_GLOBAL in .env.production only when the CI test harness asks for it,
// so a real install keeps Caddy's automatic public certificates; fails_when=the line is written without the harness
// file, or missing with it (CI's Caddy would wait for ACME); why_new=the CI job's Caddy switch; seam=stand-ins and the
// harness file; no_claim=Caddy reading the variable (tests/test-harness.test.mjs covers the Caddyfile)
test("install writes Caddy's CI setting only when the test harness asks for it", async (t) => {
  for (const harness of [null, "CADDY=local_certs\n"]) {
    const { s, op } = await planned(t);
    if (harness) writeFileSync(path.join(s.configDir, "test-harness"), harness, { mode: 0o600 });
    const done = await run(s, ["install"], { phase: "execute", op });
    assert.equal(done.exit, 0, done.err);
    const env = readFileSync(path.join(s.installDir, ".env.production"), "utf8");
    if (harness) assert.match(env, /^HUDDLECAFE_CADDY_GLOBAL='local_certs'$/m);
    else assert.doesNotMatch(env, /HUDDLECAFE_CADDY_GLOBAL/);
  }
});

// Value: protects=install refuses, before starting anything, settings in which Compose resolves Caddy's
// HUDDLECAFE_CADDY_GLOBAL without the CI harness, and undoes what it wrote; fails_when=the stack starts with CI-only
// Caddy configuration; why_new=found in review; seam=stand-in docker whose compose config resolves the value;
// no_claim=Compose's parsing
test("install refuses Caddy's CI setting without the harness, before anything starts", async (t) => {
  const { s, op } = await planned(t);
  const d = docker({ "compose:config": { status: 0, stdout: JSON.stringify({ services: { caddy: { environment: { HUDDLECAFE_CADDY_GLOBAL: "local_certs" } } } }), stderr: "" } });
  const done = await run(s, ["install"], { phase: "execute", op, d });
  assert.equal(done.exit, 3, done.err);
  assert.match(done.err, /error\[HC_TEST_HARNESS\]/);
  assert.ok(!d.keys().includes("compose:up"), "nothing started");
  assert.ok(!existsSync(path.join(s.installDir, ".env.production")), "undone");
});

// Value: protects=writeVersion leaves exactly a whole VERSION (no file of its own beside it), and wholeVersion tells a
// finished VERSION from one cut short in its last line or in an image reference; undo removes an interrupted write's
// own file; fails_when=a cut VERSION counts as finished (closing the only recovery record), or leftovers pile up;
// why_new=found in review (PR 12 final); seam=the helpers on a temporary directory; no_claim=a real power cut
test("VERSION is written whole, read as whole only when it is, and an interrupted write is cleaned up", async (t) => {
  const { wholeVersion, writeVersion } = await import("../scripts/cli/state.mjs");
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const text = renderVersionFile(RELEASE);
  writeVersion(dir, text);
  assert.deepEqual(readdirSync(dir), ["VERSION"]);
  assert.equal(readFileSync(path.join(dir, "VERSION"), "utf8"), text);
  assert.equal(statSync(path.join(dir, "VERSION")).mode & 0o777, 0o644);
  assert.equal(wholeVersion(dir), true);
  const cutAt = text.indexOf("redis_image=") + "redis_image=e".length;
  for (const cutText of [text.slice(0, cutAt), text.slice(0, -1), text.replace(/(redis_image=[^\n]*)@sha256:[0-9a-f]{64}/, "$1@sha256:abc")]) {
    writeFileSync(path.join(dir, "VERSION"), cutText);
    assert.equal(wholeVersion(dir), false, JSON.stringify(cutText.slice(-30)));
  }

  const s = server(t);
  mkdirSync(s.installDir, { recursive: true });
  writeFileSync(path.join(s.installDir, ".VERSION.123.1700000000000"), "tag=v0");
  recordStep(s.configDir, { op: "install", step: "start", install_dir: s.installDir });
  const op = newOpId("install");
  assert.equal((await run(s, FLAGS, { phase: "plan", op, env: { HUDDLECAFE_SMTP_PASSWORD: PASSWORD } })).exit, 0);
  assert.equal((await run(s, ["install"], { phase: "execute", op })).exit, 0);
  assert.ok(!readdirSync(s.installDir).some((name) => name.startsWith(".VERSION.")), "the interrupted write's file is gone");
});
