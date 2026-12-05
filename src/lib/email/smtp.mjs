// Deliver one message through the configured SMTP relay. The app's outbox
// sender (src/lib/mail/outbox.ts, through smtpTransport in ./index.ts) and the
// mail test (scripts/mail-test.mjs) both send through this, so the test checks
// the code path real mail takes.
import { Socket } from "node:net";
import nodemailer from "nodemailer";
import { getSmtpConfig, smtpFrom } from "./smtp-settings.mjs";

// Bounded, so a mail server that accepts a connection and then stalls holds a
// send for under a minute, not nodemailer's default ten.
export const SMTP_TIMEOUTS = { connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000 };

/**
 * Send `message`; resolves with nodemailer's result (its `response` is the
 * relay's final reply). Each send has its own socket, so when `signal` aborts
 * it the connection is destroyed rather than left talking to a slow server.
 * `env` supplies the SMTP_* settings; `createTransport` is nodemailer's, or a
 * test's stand-in.
 */
export async function sendSmtpMail({ to, replyTo, subject, text, html }, signal, { env = process.env, createTransport = nodemailer.createTransport } = {}) {
  signal.throwIfAborted();
  const socket = new Socket();
  // net.Socket.connect revives a destroyed socket, so an abort during the host
  // lookup is applied again once the socket connects.
  socket.once("connect", () => { if (signal.aborted) socket.destroy(); });
  let fail;
  const aborted = new Promise((_, reject) => { fail = reject; });
  aborted.catch(() => {});
  const stop = () => {
    socket.destroy();
    fail(signal.reason ?? new Error("The send was aborted."));
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const transporter = createTransport({ ...getSmtpConfig(env), ...SMTP_TIMEOUTS, socket });
    // The send ends when the signal aborts, whatever nodemailer is waiting on.
    return await Promise.race([aborted, transporter.sendMail({
      from: `"Huddle Cafe" <${smtpFrom(env)}>`,
      to,
      subject,
      text,
      ...(html ? { html } : {}),
      ...(replyTo ? { replyTo } : {}),
    })]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
