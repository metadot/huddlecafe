import assert from "node:assert/strict";
import { test } from "node:test";
import { loader } from "./support/source-loader.mjs";
import { smtpServer as localSmtp } from "./support/smtp-server.mjs";

// smtpTransport against a small SMTP server on localhost: a normal send goes
// through on the socket the transport made for it, and a send the outbox
// aborts at its deadline closes its connection instead of leaving it talking
// to a slow server while the message is tried again.

const { smtpTransport } = loader({
  "@/lib/db": { db: {} },
  "@/lib/mail/outbox": { queueMail: () => {} },
})("src/lib/email/index.ts");

/** A local SMTP server (tests/support/smtp-server.mjs) the transport is pointed at for the test. */
async function smtpServer(t, stallOn = null) {
  const { state, port } = await localSmtp(t, { stallOn });
  const saved = { host: process.env.SMTP_HOST, port: process.env.SMTP_PORT, secure: process.env.SMTP_SECURE };
  process.env.SMTP_HOST = "127.0.0.1";
  process.env.SMTP_PORT = String(port);
  process.env.SMTP_SECURE = "false";
  t.after(() => {
    for (const [key, name] of [["host", "SMTP_HOST"], ["port", "SMTP_PORT"], ["secure", "SMTP_SECURE"]]) {
      if (saved[key] === undefined) delete process.env[name];
      else process.env[name] = saved[key];
    }
  });
  return state;
}

const message = { to: "new@example.com", replyTo: null, subject: "Join", text: "Join here", html: null };
const until = async (check) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
};

// Value: protects=mail still goes out once each send has its own socket; fails_when=the socket option
// stops nodemailer from connecting or the send never finishes; why_new=the transport now builds its
// socket per send; seam=a local SMTP server; no_claim=TLS
test("a send goes through on its own socket", async (t) => {
  const server = await smtpServer(t);
  await smtpTransport(message, new AbortController().signal);
  assert.equal(server.messages, 1);
});

// Value: protects=a send aborted at the outbox's deadline closes its connection, so a slow server
// cannot deliver it late or collect connections across retries; fails_when=the abort only stops
// waiting and the socket stays open; why_new=an outside review reproduced a send outliving its
// deadline; seam=a local SMTP server that stops answering; no_claim=a server that drips one byte at a time
test("an aborted send closes its connection", async (t) => {
  const server = await smtpServer(t, "DATA");
  const controller = new AbortController();
  const sending = smtpTransport(message, controller.signal);
  sending.catch(() => {});
  await until(() => server.stalled);
  assert.equal(server.stalled, true, "the server holds the send at DATA");
  controller.abort();
  await until(() => server.closed === server.open);
  assert.equal(server.closed, server.open, "the server sees the connection closed");
  await assert.rejects(sending);
  assert.equal(server.messages, 0);
});

test("a send already aborted does not connect", async (t) => {
  const server = await smtpServer(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(smtpTransport(message, controller.signal));
  assert.equal(server.open, 0);
});
