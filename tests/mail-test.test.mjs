import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { getSmtpConfig, SmtpSettingsError, smtpReplyCodes, smtpSecureMode, smtpWarnings } from "../src/lib/email/smtp-settings.mjs";
import { sendSmtpMail } from "../src/lib/email/smtp.mjs";
import { smtpServer } from "./support/smtp-server.mjs";

const root = process.cwd();
const ADDRESS = "admin@example.com";

// Value: protects=SMTP_SECURE's three modes reach nodemailer as TLS from the first byte, STARTTLS required,
// or no TLS, the older true/false keep their meaning, and a typo is refused instead of silently picking a
// mode; fails_when=a mode maps to the wrong option, false starts requiring STARTTLS (breaking relays that
// lack it), or an unknown value passes; why_new=the installer's --smtp-secure modes; seam=none;
// no_claim=nodemailer's handling of the options
test("SMTP_SECURE selects TLS, required STARTTLS or no TLS, and refuses anything else", () => {
  const base = { SMTP_HOST: "smtp.example.com" };
  const config = (env) => getSmtpConfig({ ...base, ...env });
  assert.deepEqual(config({ SMTP_PORT: "465", SMTP_SECURE: "tls" }), { host: "smtp.example.com", port: 465, secure: true });
  assert.deepEqual(config({ SMTP_PORT: "587", SMTP_SECURE: "starttls" }), { host: "smtp.example.com", port: 587, secure: false, requireTLS: true });
  assert.deepEqual(config({ SMTP_PORT: "25", SMTP_SECURE: "none" }), { host: "smtp.example.com", port: 25, secure: false, ignoreTLS: true });
  assert.deepEqual(config({ SMTP_PORT: "587", SMTP_SECURE: "false" }), { host: "smtp.example.com", port: 587, secure: false }, "false upgrades when offered, as before");
  assert.deepEqual(config({ SMTP_PORT: "465", SMTP_SECURE: "true" }), { host: "smtp.example.com", port: 465, secure: true });
  assert.deepEqual(config({ SMTP_PORT: "465" }), { host: "smtp.example.com", port: 465, secure: true }, "unset on 465 is TLS");
  assert.equal(smtpSecureMode(" STARTTLS ", 587), "starttls");
  // Found in review: the old reader compared true/false exactly, so another casing meant "unset";
  // refusing it is safer than silently giving it the opposite meaning on some ports.
  for (const value of ["yes", "ssl", "1", "TRUE", "False"]) {
    assert.throws(() => config({ SMTP_SECURE: value }), (error) => error instanceof SmtpSettingsError && error.code === "SMTP_SECURE", value);
  }
  // Certificates are always verified: no setting produces nodemailer's tls options.
  for (const mode of ["tls", "starttls", "none", "true", "false", ""]) assert.equal(config({ SMTP_SECURE: mode }).tls, undefined, mode);
});

// Value: protects=only codes reach output, never the reply text or the command's argument, which hold the
// address; fails_when=the parser copies response text or a full command; why_new=new; seam=none; no_claim=none
test("reply codes keep the codes and drop the text and the address", () => {
  assert.deepEqual(smtpReplyCodes({ code: "EENVELOPE", responseCode: 550, response: "550 5.1.1 <bob@example.com>: Recipient address rejected", command: "RCPT TO:<bob@example.com>" }),
    { code: "EENVELOPE", reply: 550, status: "5.1.1", command: "RCPT" });
  assert.deepEqual(smtpReplyCodes({ response: "250 2.0.0 Ok: queued as 1234" }), { code: null, reply: 250, status: "2.0.0", command: null });
  assert.deepEqual(smtpReplyCodes({ code: "ETIMEDOUT" }), { code: "ETIMEDOUT", reply: null, status: null, command: null });
  assert.deepEqual(smtpReplyCodes({ response: "535 Authentication failed" }), { code: null, reply: 535, status: null, command: null });
});

function mailTest(t, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, "scripts/mail-test.mjs"), ...args], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    t.after(() => child.kill());
  });
}

const smtpEnv = (port, extra = {}) => ({ SMTP_HOST: "127.0.0.1", SMTP_PORT: String(port), SMTP_SECURE: "false", SMTP_FROM: "noreply@example.org", ...extra });
const neverLeaks = (result) => {
  const output = result.stdout + result.stderr;
  assert.doesNotMatch(output, /example\.com/, "no address");
  assert.doesNotMatch(output, /queued as|Recipient address rejected|credentials invalid/i, "no reply text");
};

// Value: protects=the installer can tell "the relay took it" from every failure by exit code and print the
// reply and status codes, and nothing it prints quotes the reply or the address; fails_when=an outcome maps
// to the wrong exit code, codes are lost, or reply text leaks; why_new=new script; seam=a local SMTP server;
// no_claim=TLS handshakes or a real provider
test("mail-test reports what the relay answered, by code only", async (t) => {
  const accepting = await smtpServer(t);
  const accepted = await mailTest(t, ["--to", ADDRESS], smtpEnv(accepting.port));
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /^mail-test: the SMTP server accepted the message \(250 2\.0\.0\)\. That does not mean it arrived/m);
  assert.equal(accepting.state.messages, 1);
  neverLeaks(accepted);

  const json = await mailTest(t, ["--to", ADDRESS, "--json"], smtpEnv(accepting.port));
  assert.deepEqual(JSON.parse(json.stdout), { result: "accepted", exit: 0, security: "opportunistic", warnings: ["SMTP_TLS_OPTIONAL"], code: null, reply: 250, status: "2.0.0", command: null });

  const auth = await smtpServer(t, { replies: { AUTH: "535 5.7.8 Authentication credentials invalid for admin@example.com" } });
  const refused = await mailTest(t, ["--to", ADDRESS, "--json"], smtpEnv(auth.port, { SMTP_USER: "user", SMTP_PASSWORD: "wrong" }));
  assert.equal(refused.status, 1);
  assert.deepEqual(JSON.parse(refused.stdout), { result: "failed", exit: 1, security: "opportunistic", warnings: ["SMTP_TLS_OPTIONAL"], code: "EAUTH", reply: 535, status: "5.7.8", command: "AUTH" });
  assert.match(refused.stderr, /^warning\[SMTP_TLS_OPTIONAL\]: SMTP_SECURE=false sends mail, sign-in links and the relay password in the clear/m);
  assert.match(refused.stderr, /^mail-test: the SMTP server refused the message: EAUTH, 535 5\.7\.8, at AUTH\.$/m);
  neverLeaks(refused);

  const recipient = await smtpServer(t, { replies: { RCPT: "550 5.1.1 <admin@example.com>: Recipient address rejected" } });
  const rejected = await mailTest(t, ["--to", ADDRESS], smtpEnv(recipient.port));
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /EENVELOPE, 550 5\.1\.1, at RCPT/);
  neverLeaks(rejected);
});

// Value: protects=a relay that never answers ends the test at the limit with its own exit code, and the
// connection is closed; fails_when=the send waits for nodemailer's own timeouts or a timeout reads as a
// refusal; why_new=the installer's 30-second limit; seam=a local SMTP server that stalls; no_claim=none
// The test's own timeout fails it if the send outlives the limit (nodemailer's socket timeout is 30 s).
test("mail-test stops at its time limit", { timeout: 15_000 }, async (t) => {
  const stalling = await smtpServer(t, { stallOn: "DATA" });
  const result = await mailTest(t, ["--to", ADDRESS, "--timeout", "1"], smtpEnv(stalling.port));
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /no answer from the SMTP server within 1 seconds\. .*it may still arrive/);
  assert.doesNotMatch(result.stderr, /nothing was sent/, "a stall after DATA may still deliver");
  assert.equal(stalling.state.messages, 0);
});

// Value: protects=starttls refuses to send in the clear to a relay without STARTTLS, none warns, and bad
// settings or arguments exit 2 before connecting; fails_when=requireTLS is not passed, the warning is
// dropped, or a bad setting connects; why_new=the TLS modes; seam=a local SMTP server without STARTTLS;
// no_claim=a TLS handshake
test("mail-test: STARTTLS is required in starttls mode, none warns, and bad settings stop before connecting", async (t) => {
  const plain = await smtpServer(t);
  const required = await mailTest(t, ["--to", ADDRESS], smtpEnv(plain.port, { SMTP_SECURE: "starttls" }));
  assert.equal(required.status, 1, required.stderr);
  assert.equal(plain.state.messages, 0, "nothing sent in the clear");
  assert.ok(!plain.state.verbs.includes("MAIL"), "refused before MAIL FROM");

  const none = await mailTest(t, ["--to", ADDRESS], smtpEnv(plain.port, { SMTP_SECURE: "none" }));
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stderr, /^warning\[SMTP_NO_TLS\]/m);

  const before = plain.state.open;
  const typo = await mailTest(t, ["--to", ADDRESS], smtpEnv(plain.port, { SMTP_SECURE: "ssl" }));
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /^error\[MAIL_TEST_SMTP_SECURE\]: SMTP_SECURE must be tls, starttls or none/m);
  const noHost = await mailTest(t, ["--to", ADDRESS], { SMTP_PORT: String(plain.port) });
  assert.equal(noHost.status, 2);
  assert.match(noHost.stderr, /error\[MAIL_TEST_SMTP_HOST\]/);
  for (const args of [[], ["--to", "not-an-address"], ["--to", ADDRESS, "--timeout", "0"], ["--to", ADDRESS, "--timeout", "0.5"], ["--bogus"], ["--to", ADDRESS, "stray@example.com"]]) {
    const usage = await mailTest(t, args, smtpEnv(plain.port));
    assert.equal(usage.status, 2, args.join(" "));
    assert.match(usage.stderr, /^error\[MAIL_TEST_USAGE\]/m);
    assert.doesNotMatch(usage.stderr, /stray@/, "a stray argument is not echoed");
  }
  const badPort = await mailTest(t, ["--to", ADDRESS], smtpEnv("smtp"));
  assert.equal(badPort.status, 2);
  assert.match(badPort.stderr, /error\[MAIL_TEST_SMTP_PORT\]/);
  assert.equal(plain.state.open, before, "no connection for a bad setting or argument");
});

// Value: protects=settings that are accepted but probably wrong are named: a port and mode that disagree,
// and a password that may cross in the clear; fails_when=a case is dropped or a right setting warns;
// why_new=found in review (Compose's default false broke port 465 silently); seam=none; no_claim=none
test("SMTP warnings name a port and mode that disagree, and an optional STARTTLS with a password", () => {
  const codes = (env) => smtpWarnings(env).map(({ code }) => code);
  assert.deepEqual(codes({ SMTP_PORT: "587", SMTP_SECURE: "starttls", SMTP_USER: "u" }), []);
  assert.deepEqual(codes({ SMTP_PORT: "465", SMTP_SECURE: "tls", SMTP_USER: "u" }), []);
  assert.deepEqual(codes({ SMTP_PORT: "465", SMTP_SECURE: "", SMTP_USER: "u" }), [], "unset on 465 is TLS");
  assert.deepEqual(codes({ SMTP_PORT: "587", SMTP_SECURE: "" }), ["SMTP_TLS_OPTIONAL"], "found in review: sign-in links leak too, with or without a password");
  assert.deepEqual(codes({ SMTP_PORT: "abc", SMTP_SECURE: "" }), [], "a bad port is the check's error, not a warning");
  assert.deepEqual(codes({ SMTP_PORT: "587", SMTP_SECURE: "false", SMTP_USER: "u" }), ["SMTP_TLS_OPTIONAL"]);
  assert.deepEqual(codes({ SMTP_PORT: "465", SMTP_SECURE: "false" }), ["SMTP_TLS_OPTIONAL", "SMTP_PORT_MODE"]);
  assert.deepEqual(codes({ SMTP_PORT: "587", SMTP_SECURE: "tls" }), ["SMTP_PORT_MODE"]);
  assert.deepEqual(codes({ SMTP_PORT: "25", SMTP_SECURE: "none", SMTP_USER: "u" }), ["SMTP_NO_TLS"]);
  assert.deepEqual(codes({ SMTP_PORT: "587", SMTP_SECURE: "ssl" }), [], "a refused value is the check's error, not a warning");
});

// Value: protects=an aborted send ends at once even when nodemailer is still waiting (a host lookup, a
// stalled reply), and a socket that connects after the abort is closed; fails_when=the race or the
// connect guard is removed; why_new=found in review (Node revives a destroyed socket on connect);
// seam=an injected createTransport and a local SMTP server; no_claim=a real DNS lookup
test("an aborted send ends at once, and a socket that connects after the abort is closed", { timeout: 10_000 }, async (t) => {
  const { state, port } = await smtpServer(t);
  const env = { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(port) };
  const controller = new AbortController();
  const createTransport = (options) => ({
    sendMail: () => new Promise(() => { setTimeout(() => options.socket.connect(port, "127.0.0.1"), 100); }),
  });
  const sending = sendSmtpMail({ to: ADDRESS, replyTo: null, subject: "s", text: "t", html: null }, controller.signal, { env, createTransport });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(sending);
  for (let i = 0; i < 100 && !(state.open > 0 && state.closed === state.open); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(state.open, 1, "the late connect reached the server");
  assert.equal(state.closed, 1, "and was closed at once");
  assert.equal(state.messages, 0);
});

// Value: protects=a relay that never answers the connection (a firewall dropping outbound SMTP) reads as
// "no answer" (exit 3), not as a refusal, even though nodemailer's own 15 s connect timeout fires first;
// fails_when=ETIMEDOUT is classified as a failure; why_new=found in review (exit 3 almost never fired);
// seam=mailTest's injected send; no_claim=nodemailer's timer values
test("nodemailer's connection timeout counts as no answer", async () => {
  const { mailTest: run } = await import("../scripts/mail-test.mjs");
  const send = async () => { throw Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT", command: "CONN" }); };
  const outcome = await run({ to: ADDRESS, timeoutMs: 30_000, env: { SMTP_HOST: "relay.example.org", SMTP_PORT: "587", SMTP_SECURE: "starttls" }, send });
  assert.equal(outcome.result, "timeout");
  assert.equal(outcome.exit, 3);
  const refused = await run({ to: ADDRESS, timeoutMs: 30_000, env: { SMTP_HOST: "relay.example.org", SMTP_PORT: "587", SMTP_SECURE: "starttls" }, send: async () => { throw Object.assign(new Error("x"), { code: "ECONNECTION" }); } });
  assert.equal(refused.exit, 1, "a refused connection is a failure, not silence");
});
