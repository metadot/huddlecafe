// Send one test email through the configured SMTP relay, the way the app
// sends mail, and say what the relay answered:
//
//   node scripts/mail-test.mjs --to admin@example.com [--timeout 30] [--json]
//
// Inside the app image (the installer runs it this way, with the settings in a
// temporary env file; COMMIT picks the image the install runs):
//
//   COMMIT=… docker compose run --rm --no-deps --entrypoint node app scripts/mail-test.mjs --to …
//
// It calls the transport directly, not the outbox, so it reports this send's
// own outcome within the time limit. It prints the SMTP reply code and enhanced
// status code (for example 535 5.7.8), never the relay's reply text or the
// address, which the reply can quote. "Accepted" means the relay took the
// message, not that it arrived.
//
// Exit codes: 0 accepted; 1 refused or failed; 2 usage or a bad setting;
// 3 no answer within the time limit.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { sendSmtpMail } from "../src/lib/email/smtp.mjs";
import { getSmtpConfig, SmtpSettingsError, smtpReplyCodes, smtpSecureMode, smtpWarnings } from "../src/lib/email/smtp-settings.mjs";

export const EXIT = { accepted: 0, failed: 1, usage: 2, timeout: 3 };
const DEFAULT_TIMEOUT_S = 30;

class UsageError extends Error {}

function parseArgs(argv) {
  const args = { to: null, timeout: DEFAULT_TIMEOUT_S, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") args.json = true;
    else if (arg === "--to" && argv[i + 1] !== undefined) args.to = argv[++i];
    else if (arg === "--timeout" && argv[i + 1] !== undefined) {
      args.timeout = Number(argv[++i]);
      if (!Number.isFinite(args.timeout) || args.timeout < 1 || args.timeout > 300) throw new UsageError("--timeout takes a number of seconds from 1 to 300");
    // Not echoed: a stray argument may be an address or a password.
    } else throw new UsageError(`unexpected argument (number ${i + 1})`);
  }
  if (!args.to || !/^[^\s@]+@[^\s@]+$/.test(args.to)) throw new UsageError("--to takes the address to send the test email to");
  return args;
}

const describe = ({ reply, status }) => [reply, status].filter(Boolean).join(" ");

/**
 * Send the test message and classify the outcome. `send` is
 * src/lib/email/smtp.mjs's sendSmtpMail, or a test's stand-in.
 */
export async function mailTest({ to, timeoutMs, env = process.env, send }) {
  let config;
  try {
    config = getSmtpConfig(env);
  } catch (error) {
    if (!(error instanceof SmtpSettingsError)) throw error;
    return { result: "setting", exit: EXIT.usage, code: error.code, message: error.message };
  }
  if (!env.SMTP_HOST) return { result: "setting", exit: EXIT.usage, code: "SMTP_HOST", message: "SMTP_HOST is not set." };
  const security = smtpSecureMode(env.SMTP_SECURE, config.port);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const info = await send({
      to,
      replyTo: null,
      subject: "Huddle Cafe test email",
      text: "This is a test email from your Huddle Cafe install. If it reached you, sign-in links and invitations will too.\n",
      html: null,
    }, controller.signal, { env });
    return { result: "accepted", exit: EXIT.accepted, security, warnings: smtpWarnings(env).map(({ code }) => code), ...smtpReplyCodes({ response: info?.response }) };
  } catch (error) {
    const warnings = smtpWarnings(env).map(({ code }) => code);
    const codes = smtpReplyCodes(error);
    // nodemailer's own connection timeout (15 s) is also "no answer": a firewall
    // that drops outbound SMTP looks like this.
    if (controller.signal.aborted || codes.code === "ETIMEDOUT") return { result: "timeout", exit: EXIT.timeout, security, warnings, code: codes.code, reply: null, status: null, command: codes.command };
    return { result: "failed", exit: EXIT.failed, security, warnings, ...codes };
  } finally {
    clearTimeout(timer);
  }
}

/** The plain-language lines for an outcome: never the reply text or the address. */
export function report(outcome, timeoutS, env = process.env) {
  const lines = smtpWarnings(env).filter(({ code }) => outcome.warnings?.includes(code)).map(({ code, message }) => `warning[${code}]: ${message}`);
  const codes = describe(outcome);
  switch (outcome.result) {
    case "accepted":
      lines.push(`mail-test: the SMTP server accepted the message${codes ? ` (${codes})` : ""}. That does not mean it arrived: check the inbox, and the spam folder.`);
      break;
    case "failed":
      lines.push(outcome.reply
        ? `mail-test: the SMTP server refused the message: ${[outcome.code, codes, outcome.command && `at ${outcome.command}`].filter(Boolean).join(", ")}.`
        : `mail-test: the send did not complete: ${[outcome.code, outcome.command && `at ${outcome.command}`].filter(Boolean).join(", ") || "no error code"}.`);
      break;
    case "timeout":
      lines.push(`mail-test: no answer from the SMTP server within ${timeoutS} seconds. Check SMTP_HOST and SMTP_PORT, and that this server may connect out on that port. If the server stopped answering after it took the message, it may still arrive.`);
      break;
    default:
      lines.push(`error[MAIL_TEST_${outcome.code}]: ${outcome.message} Nothing was sent.`);
  }
  return lines;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`error[MAIL_TEST_USAGE]: ${error.message}. Usage: node scripts/mail-test.mjs --to <address> [--timeout <seconds>] [--json]`);
    process.exitCode = EXIT.usage;
    return;
  }
  const outcome = await mailTest({ to: args.to, timeoutMs: args.timeout * 1000, send: sendSmtpMail });
  // --json: one JSON line on stdout for the installer, the sentences on stderr.
  if (args.json) {
    const { message, ...fields } = outcome;
    console.log(JSON.stringify(fields));
  }
  for (const line of report(outcome, args.timeout)) {
    (outcome.result === "accepted" && !args.json && !line.startsWith("warning[") ? console.log : console.error)(line);
  }
  // Exit now: an aborted connection can leave one of nodemailer's timers running.
  process.exit(outcome.exit);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();
