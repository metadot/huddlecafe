import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { loader } from "./support/source-loader.mjs";

// Request-time mail goes through mail_outbox: requests queue rows, a sender in
// the server process delivers them. These tests pin delivery, retries, giving
// up, blanking and deleting, and that a request never waits on the mail server.

const schema = loader({})("src/lib/db/schema.ts");

function fixture(t) {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  t.after(() => sqlite.close());
  const db = drizzle(sqlite, { schema });
  const outbox = loader({ "@/lib/db/schema": schema })("src/lib/mail/outbox.ts");
  const rows = () => db.select().from(schema.mailOutbox).all();
  return { sqlite, db, outbox, rows };
}

const mail = (overrides = {}) => ({ kind: "invite", to: "new@example.com", subject: "Join", text: "Join here: https://x.example/join/1", html: "<p>Join</p>", replyTo: "eve@example.com", ...overrides });
const at = (ms) => new Date(Date.UTC(2026, 10, 16, 9, 0, 0) + ms);
const quiet = () => {};

// Value: protects=queued mail is delivered once, then keeps no body, and the log names the kind but
// never the address; fails_when=a body (a sign-in link) stays after sending, a row is sent twice, or an
// address reaches the log; why_new=the outbox is new; seam=a fake transport; no_claim=SMTP itself
test("queued mail is delivered once, its bodies blanked, and the log carries no address", async (t) => {
  const { db, outbox, rows } = fixture(t);
  outbox.queueMail(db, mail(), at(0));
  outbox.queueMail(db, mail({ kind: "signin", to: "me@example.com", replyTo: null, html: null, text: "https://x.example/auth/verify?token=secret" }), at(0));
  const delivered = [];
  const lines = [];
  const result = await outbox.drainOutbox(db, async (message) => { delivered.push(message); }, at(1000), (line) => lines.push(line));
  assert.deepEqual(result, { sent: 2, failed: 0, givenUp: 0, deleted: 0 });
  assert.equal(delivered[0].to, "me@example.com", "sign-in links go first: they expire soonest");
  assert.deepEqual(delivered[1], { to: "new@example.com", replyTo: "eve@example.com", subject: "Join", text: "Join here: https://x.example/join/1", html: "<p>Join</p>" });
  for (const row of rows()) {
    assert.ok(row.sentAt instanceof Date);
    assert.equal(row.textBody, "", "no sign-in link left behind");
    assert.equal(row.htmlBody, null);
    assert.equal(row.attempts, 1);
  }
  assert.deepEqual(lines.sort(), ["metric=email_sent kind=invite", "metric=email_sent kind=signin"]);
  assert.deepEqual(await outbox.drainOutbox(db, async () => assert.fail("sent twice"), at(2000), quiet), { sent: 0, failed: 0, givenUp: 0, deleted: 0 });
});

// Value: protects=a mail server that is down costs retries with a growing pause, then the row is given
// up and blanked; fails_when=a failure retries at once forever, never gives up, or keeps the body;
// why_new=the outbox is new; seam=a failing transport; no_claim=which errors a real server raises
test("a failing send is retried after a growing pause until it is too old, then given up with its body dropped", async (t) => {
  const { db, outbox, rows } = fixture(t);
  outbox.queueMail(db, mail(), at(0));
  const lines = [];
  const fail = async () => { throw new Error("connect ECONNREFUSED\nstack line"); };
  let clock = 0;
  let attempt = 0;
  const day = outbox.MAIL_USEFUL_FOR_MS.invite;
  while (clock <= day) {
    attempt++;
    const result = await outbox.drainOutbox(db, fail, at(clock), (line) => lines.push(line));
    assert.equal(result.failed, 1, `attempt ${attempt} runs when due`);
    assert.equal((await outbox.drainOutbox(db, fail, at(clock + 1000), quiet)).failed, 0, "not again before its pause");
    clock += outbox.retryDelayMs(attempt);
  }
  const [failed] = rows();
  assert.ok(failed.attempts > 40, `an invite keeps trying through a long outage (${failed.attempts} tries in a day)`);
  assert.equal(failed.lastError, "connect ECONNREFUSED", "the first line only");
  assert.ok(lines.every((line) => !line.includes("new@example.com")));
  const last = await outbox.drainOutbox(db, fail, at(clock), (line) => lines.push(line));
  assert.deepEqual(last, { sent: 0, failed: 0, givenUp: 1, deleted: 0 });
  assert.ok(rows()[0].givenUpAt instanceof Date);
  assert.equal(rows()[0].textBody, "");
  assert.match(lines.at(-1), new RegExp(`^mail: given up kind=invite reason=expired attempts=${failed.attempts}$`));
  assert.ok(outbox.retryDelayMs(1) < outbox.retryDelayMs(3) && outbox.retryDelayMs(20) === 30 * 60 * 1000, "the pause grows to a ceiling");
});

// Value: protects=a sign-in link is not mailed after it has expired, and settled rows go after a week;
// fails_when=a stale link is sent (useless and confusing) or rows pile up forever; why_new=the outbox
// is new; seam=none; no_claim=the link's own expiry check at redemption
test("mail too old to help is given up unsent, and settled rows are deleted after a week", async (t) => {
  const { db, outbox, rows } = fixture(t);
  outbox.queueMail(db, mail({ kind: "signin" }), at(0));
  outbox.queueMail(db, mail({ kind: "invite", to: "later@example.com" }), at(0));
  const sent = [];
  const result = await outbox.drainOutbox(db, async (message) => { sent.push(message.to); }, at(16 * 60 * 1000), quiet);
  assert.deepEqual(result, { sent: 1, failed: 0, givenUp: 1, deleted: 0 });
  assert.deepEqual(sent, ["later@example.com"], "the invite is still worth sending; the sign-in link is not");
  const expired = rows().find((row) => row.kind === "signin");
  assert.ok(expired.givenUpAt instanceof Date);
  assert.deepEqual([expired.textBody, expired.htmlBody], ["", null], "the expired link's token is not kept");
  assert.equal(rows().length, 2);
  const week = 7 * 24 * 60 * 60 * 1000;
  assert.equal((await outbox.drainOutbox(db, async () => {}, at(16 * 60 * 1000 + week - 60_000), quiet)).deleted, 0);
  assert.equal((await outbox.drainOutbox(db, async () => {}, at(16 * 60 * 1000 + week + 60_000), quiet)).deleted, 2);
  assert.equal(rows().length, 0);
});

// Value: protects=two senders at once (a wake during a timed run, or two processes) send a row once;
// fails_when=the claim is dropped and both send; why_new=the outbox is new; seam=a slow transport;
// no_claim=more than one process on one database file (not a supported setup)
test("two drains at once deliver each row once", async (t) => {
  const { db, outbox } = fixture(t);
  for (let i = 0; i < 3; i++) outbox.queueMail(db, mail({ to: `p${i}@example.com` }), at(0));
  const sent = [];
  // Every send waits until both drains have started, so they overlap for certain.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = async (message) => { await gate; sent.push(message.to); };
  const both = Promise.all([outbox.drainOutbox(db, slow, at(1000), quiet), outbox.drainOutbox(db, slow, at(1000), quiet)]);
  release();
  const [a, b] = await both;
  assert.equal(a.sent + b.sent, 3);
  assert.deepEqual(sent.sort(), ["p0@example.com", "p1@example.com", "p2@example.com"]);
});

// Value: protects=mail queued inside a transaction that rolls back is never sent, and the sender is
// woken only after the caller's transaction ends; fails_when=the wake drains inside the open
// transaction, or a rolled-back request still mails; why_new=the outbox is new; seam=onMailQueued;
// no_claim=the timer, which only repeats the same drain
test("mail queued in a transaction leaves with it, and the sender is woken afterwards", async (t) => {
  const { db, outbox, rows } = fixture(t);
  let woken = 0;
  outbox.onMailQueued(() => { woken++; });
  t.after(() => outbox.onMailQueued(null));
  assert.throws(() => db.transaction((tx) => {
    outbox.queueMail(tx, mail());
    assert.equal(woken, 0, "not woken inside the transaction");
    throw new Error("the request failed");
  }), /the request failed/);
  assert.equal(rows().length, 0, "nothing queued");
  db.transaction((tx) => outbox.queueMail(tx, mail()));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(woken >= 1, true, "woken once the transaction is done");
  assert.equal(rows().length, 1);
  assert.throws(() => db.insert(schema.mailOutbox).values({ id: "x", kind: "spam", toAddress: "a", subject: "s", textBody: "t" }).run(),
    /CHECK constraint failed: mail_outbox_kind/, "the database refuses an unknown kind");
});

// Value: protects=asking for a sign-in link answers without waiting on the mail server and writes the
// link and its mail together; fails_when=the request sends synchronously again, or a link is stored
// with no mail (or mail with no link); why_new=the outbox is new; seam=stubbed cookies and limits;
// no_claim=what the mail says (tests/auth.test.mjs)
test("a sign-in request queues its mail with the link and never touches SMTP", async (t) => {
  const { sqlite, db, rows } = fixture(t);
  let smtp = 0;
  const auth = loader({
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "next/headers": { cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }), headers: async () => new Headers() },
    "next/navigation": { redirect: () => {} },
    nodemailer: { createTransport: () => ({ sendMail: async () => { smtp++; } }) },
  })("src/actions/auth.ts");
  db.update(schema.instanceSettings).set({ signupPolicy: "open" }).run();
  const form = new FormData();
  form.set("email", "Someone@Example.com");
  assert.equal((await auth.requestMagicLink(form)).success, true);
  const [link] = db.select().from(schema.magicLinks).all();
  const [queued] = rows();
  assert.equal(queued.kind, "signin");
  assert.equal(queued.toAddress, "someone@example.com");
  assert.ok(queued.textBody.includes(`token=${link.token}`));
  assert.equal(smtp, 0, "the request does not wait on the mail server");
  const linkRow = db.select().from(schema.magicLinks).where(eq(schema.magicLinks.id, link.id)).get();
  assert.equal(linkRow.used, false);

  // Added by a coverage audit.
  // Value: protects=a sign-in request whose mail cannot be queued answers a retryable error and leaves
  // no link behind without its mail; fails_when=the link is written outside the mail's transaction, or the
  // catch goes and the action throws; why_new=only the queue-succeeds side was asserted; seam=none;
  // no_claim=why a real outbox write fails (a dropped table stands in for it)
  t.mock.method(console, "error", () => {});
  sqlite.exec("DROP TABLE mail_outbox");
  const again = new FormData();
  again.set("email", "other@example.com");
  assert.deepEqual(await auth.requestMagicLink(again), { success: false, error: "Failed to send magic link. Please try again." });
  assert.equal(db.select().from(schema.magicLinks).all().length, 1, "the new link left with its mail");
});

// Value: protects=upgrading keeps any row already in mail_outbox, with the new columns empty;
// fails_when=the rebuild selects columns the old table lacks (drizzle-kit's habit) and the upgrade
// fails, or rows are dropped; why_new=0026 rebuilds the table; seam=a copy of the migrations folder;
// no_claim=later migrations
test("migration 0026 keeps existing outbox rows and adds its columns empty", async (t) => {
  const { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const folder = mkdtempSync(path.join(tmpdir(), "outbox-upgrade-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  cpSync(path.resolve("drizzle"), folder, { recursive: true });
  const journalFile = path.join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalFile, "utf8"));
  const full = structuredClone(journal);
  journal.entries = journal.entries.filter((entry) => entry.tag < "0026");
  writeFileSync(journalFile, JSON.stringify(journal));
  const sqlite = new Database(":memory:");
  t.after(() => sqlite.close());
  applyMigrations(sqlite, folder);
  sqlite.prepare("INSERT INTO mail_outbox (id, kind, to_address, subject, text_body, created_at) VALUES ('old', 'invite', 'a@example.com', 's', 't', 1)").run();
  writeFileSync(journalFile, JSON.stringify(full));
  applyMigrations(sqlite, folder);
  const row = sqlite.prepare("SELECT * FROM mail_outbox").get();
  assert.equal(row.id, "old");
  assert.equal(row.text_body, "t");
  assert.deepEqual([row.reply_to, row.last_attempt_at, row.given_up_at], [null, null, null]);
});

// Value: protects=the server's sender delivers new mail at once and stops cleanly; fails_when=queued
// mail waits for the next tick or a second start runs two senders; why_new=the sender is new;
// seam=a fake transport; no_claim=src/instrumentation.ts wiring (it only calls this)
test("the sender delivers queued mail at once, and starts only once", { timeout: 5_000 }, async (t) => {
  const { db, outbox, rows } = fixture(t);
  const sent = [];
  let delivered;
  const arrived = new Promise((resolve) => { delivered = resolve; });
  const stop = outbox.startMailSender(db, async (message) => { sent.push(message.to); delivered(); });
  t.after(stop);
  assert.equal(typeof outbox.startMailSender(db, async () => assert.fail("a second sender")), "function");
  outbox.queueMail(db, mail({ to: "now@example.com" }));
  await arrived; // the wake sends it; the 2-second tick would be too late for the test's timeout to matter
  assert.deepEqual(sent, ["now@example.com"]);
  await new Promise((resolve) => setImmediate(resolve)); // the row is marked sent once the transport returns
  assert.ok(rows()[0].sentAt instanceof Date);
});

// Added by a coverage audit.
// Value: protects=mail waiting out a retry pause does not hold up mail queued after it (a sign-in link
// once the mail server is back); fails_when=the batch is cut before the not-yet-due rows are filtered,
// so backed-off rows fill it; why_new=no test queues new mail behind backed-off rows; seam=none;
// no_claim=the real batch size (100 backed-off rows exceed it)
test("mail waiting out a retry pause does not hold up newer mail", async (t) => {
  const { db, outbox } = fixture(t);
  for (let i = 0; i < 100; i++) outbox.queueMail(db, mail({ to: `early${i}@example.com` }), at(0));
  const down = async () => { throw new Error("connect ECONNREFUSED"); };
  // The mail server is down: every early row is tried once and starts its pause.
  while ((await outbox.drainOutbox(db, down, at(1000), quiet)).failed > 0);
  outbox.queueMail(db, mail({ kind: "signin", to: "me@example.com" }), at(2000));
  const sent = [];
  await outbox.drainOutbox(db, async (message) => { sent.push(message.to); }, at(3000), quiet);
  assert.deepEqual(sent, ["me@example.com"], "the sign-in link goes now; the early rows wait for their pause");
});

// Added by a coverage audit.
// Value: protects=the server starts the outbox sender and call-access sweep on Node, and not on
// the edge; fails_when=the runtime guard is dropped or inverted, or register stops starting the sender (no
// mail would ever leave); why_new=instrumentation.ts had no test; seam=none; no_claim=that Next.js calls register
test("the server starts mail and call-access workers on Node, and not on the edge", async (t) => {
  const db = { name: "app database" };
  const smtpTransport = async () => {};
  const started = [];
  let sweeps = 0;
  let recordingCleanups = 0;
  const { register } = loader({
    "@/lib/db": { db },
    "@/lib/mail/outbox": { startMailSender: (store, send) => { started.push([store, send]); } },
    "@/lib/mail/refusal-digest": { refusalDigestPolicy() {}, startRefusalDigestWorker() {} },
    "@/lib/email": { smtpTransport },
    "@/lib/livekit/eviction": { startCallAccessSweep: () => { sweeps++; } },
    "@/lib/meeting-recordings/state": { startRecordingCleanup: () => { recordingCleanups++; } },
  })("src/instrumentation.ts");
  const previous = process.env.NEXT_RUNTIME;
  t.after(() => {
    if (previous === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = previous;
  });
  process.env.NEXT_RUNTIME = "edge";
  await register();
  assert.equal(started.length, 0, "the edge runtime has no database and no SMTP");
  assert.equal(sweeps, 0, "the edge runtime starts no call sweep");
  assert.equal(recordingCleanups, 0);
  process.env.NEXT_RUNTIME = "nodejs";
  await register();
  assert.equal(started.length, 1);
  assert.equal(sweeps, 1);
  assert.equal(recordingCleanups, 1);
  assert.equal(started[0][0], db);
  assert.equal(started[0][1], smtpTransport);
});

// Added by a coverage audit.
// Value: protects=a database error during a run is logged and the sender keeps delivering afterwards;
// fails_when=the catch goes (an unhandled rejection can stop the server) or the running flag is never
// reset (no mail leaves again); why_new=the sender was tested only with a healthy database; seam=none;
// no_claim=which real faults throw there (one failing select stands in for them)
test("the sender survives a run that cannot read the outbox", { timeout: 5_000 }, async (t) => {
  const { db, outbox } = fixture(t);
  let failures = 1;
  const flaky = new Proxy(db, {
    get(target, property) {
      if (property === "select" && failures > 0) {
        failures--;
        return () => { throw new Error("database is locked"); };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(String(line)));
  let delivered;
  const arrived = new Promise((resolve) => { delivered = resolve; });
  const stop = outbox.startMailSender(flaky, async (message) => { delivered(message.to); });
  t.after(stop);
  // The first run (at start) fails; queueing wakes a second one.
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(logged[0] ?? "", /^mail: the outbox could not be read: database is locked$/);
  outbox.queueMail(db, mail({ to: "after@example.com" }));
  assert.equal(await arrived, "after@example.com");
});

// Value: protects=mail queued before a restart is delivered by the next server's sender; fails_when=the
// queue lives only in memory, or a new sender skips rows it did not queue; why_new=the plan's "outbox
// survives a restart" had no test; seam=a second module instance stands in for the new process;
// no_claim=the process manager itself
test("mail queued before a restart is delivered by the next sender", { timeout: 5_000 }, async (t) => {
  const { db, outbox, rows } = fixture(t);
  outbox.queueMail(db, mail({ to: "before@example.com" }));
  outbox.queueMail(db, mail({ kind: "signin", to: "me@example.com" }));
  // A fresh copy of the module: no memory of what the old process queued.
  const restarted = loader({ "@/lib/db/schema": schema })("src/lib/mail/outbox.ts");
  const sent = [];
  let done;
  const both = new Promise((resolve) => { done = resolve; });
  const stop = restarted.startMailSender(db, async (message) => { sent.push(message.to); if (sent.length === 2) done(); });
  t.after(stop);
  await both;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent.sort(), ["before@example.com", "me@example.com"]);
  assert.ok(rows().every((row) => row.sentAt instanceof Date));
});

// Value: protects=a mail server's reply, which quotes the recipient, never reaches the log, and a final
// rejection stops at once; fails_when=the error text is logged, the stored error keeps the address, or a
// 550 is retried six times; why_new=review reproduced the address in the log; seam=a throwing transport;
// no_claim=which codes a given provider uses
test("a rejected send logs only its codes, keeps no address, and a final rejection stops at once", async (t) => {
  const { db, outbox, rows } = fixture(t);
  outbox.queueMail(db, mail({ to: "victim@example.org" }), at(0));
  outbox.queueMail(db, mail({ to: "later@example.org" }), at(0));
  const lines = [];
  const reply = (code) => Object.assign(new Error(`Can't send mail - all recipients were rejected: ${code} 5.1.1 <victim@example.org>: Recipient address rejected`), { code: "EENVELOPE", responseCode: code, command: "RCPT TO", response: `${code} 5.1.1 <victim@example.org>: Recipient address rejected` });
  const result = await outbox.drainOutbox(db, async (message) => {
    throw reply(message.to === "victim@example.org" ? 550 : 451);
  }, at(1000), (line) => lines.push(line));
  assert.deepEqual(result, { sent: 0, failed: 2, givenUp: 1, deleted: 0 });
  assert.ok(lines.every((line) => !line.includes("@")), lines.join("\n"));
  assert.ok(lines.includes("mail: given up kind=invite reason=rejected error=EENVELOPE 550"));
  assert.ok(lines.includes("mail: send failed kind=invite attempt=1 error=EENVELOPE 451"), "a temporary refusal is retried");
  const victim = rows().find((row) => row.toAddress === "victim@example.org");
  assert.ok(victim.givenUpAt instanceof Date);
  assert.equal(victim.textBody, "");
  assert.ok(!victim.lastError.includes("victim@example.org"), victim.lastError);
});

// Value: protects=a server that answers each step slowly cannot hold the one sender past a deadline;
// fails_when=a send has only nodemailer's idle timeouts; why_new=review showed idle timeouts are not a
// deadline; seam=mocked timers; no_claim=the real socket being closed
test("a send that outlasts its deadline counts as a failure and the run moves on", async (t) => {
  const { db, outbox, rows } = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  outbox.queueMail(db, mail({ kind: "signin", to: "stuck@example.com" }), at(0));
  const lines = [];
  let given;
  const run = outbox.drainOutbox(db, (_message, signal) => { given = signal; return new Promise(() => {}); }, at(1000), (line) => lines.push(line));
  assert.equal(given.aborted, false);
  t.mock.timers.tick(outbox.SEND_DEADLINE_MS);
  assert.deepEqual(await run, { sent: 0, failed: 1, givenUp: 0, deleted: 0 });
  assert.equal(given.aborted, true, "the transport is told to stop, so it can close its connection");
  assert.deepEqual(lines, ["mail: send failed kind=signin attempt=1 error=ESENDDEADLINE"]);
  assert.equal(rows()[0].sentAt, null);
});

// Value: protects=mail the server accepted is not logged as a failed send when marking it sent fails;
// fails_when=the mark sits in the send's try and the row is recorded as a failure; why_new=review found
// it; seam=a store whose write fails; no_claim=that the row cannot be sent twice (at least once, documented)
test("a send the server accepted is counted as sent even if marking it fails", async (t) => {
  const { db, outbox } = fixture(t);
  outbox.queueMail(db, mail(), at(0));
  const store = new Proxy(db, {
    get(target, key) {
      if (key !== "update") return Reflect.get(target, key);
      return (table) => {
        const chain = target.update(table);
        return { set: (values) => (values.sentAt ? { where: () => ({ run: () => { throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); } }) } : chain.set(values)) };
      };
    },
  });
  const lines = [];
  assert.deepEqual(await outbox.drainOutbox(store, async () => {}, at(1000), (line) => lines.push(line)),
    { sent: 1, failed: 0, givenUp: 0, deleted: 0 });
  assert.deepEqual(lines, ["metric=email_sent kind=invite", "mail: sent but not marked kind=invite error=SQLITE_BUSY"]);
});

// Value: protects=queuing in one bundle's copy of the module wakes the sender started from another;
// fails_when=the wake lives in module state, which Next.js does not share between instrumentation and
// server actions; why_new=review found the wake never fired in a production build; seam=two module
// instances; no_claim=Next.js's bundling itself
test("a wake reaches the sender across separate copies of the module", { timeout: 5_000 }, async (t) => {
  const { db, outbox } = fixture(t);
  const otherCopy = loader({ "@/lib/db/schema": schema })("src/lib/mail/outbox.ts");
  let woke;
  const woken = new Promise((resolve) => { woke = resolve; });
  otherCopy.onMailQueued(() => woke());
  t.after(() => otherCopy.onMailQueued(null));
  outbox.queueMail(db, mail());
  await woken;
});

// Value: protects=a sign-in link queued while slow invites are going out is the very next thing sent,
// not left to expire behind them; fails_when=the sender works through a batch it chose earlier;
// why_new=an outside review held a link 1,000 s behind 20 invites; seam=a clock and a transport that
// queue mid-run; no_claim=throughput with parallel sends (there is one sender)
test("a sign-in link queued during a run of slow invites is sent next", async (t) => {
  const { db, outbox } = fixture(t);
  for (let i = 0; i < 5; i++) outbox.queueMail(db, mail({ to: `invite${i}@example.com` }), at(0));
  let clock = 1000;
  const order = [];
  await outbox.drainOutbox(db, async (message) => {
    order.push(message.to);
    if (message.to === "invite0@example.com") outbox.queueMail(db, mail({ kind: "signin", to: "me@example.com" }), at(clock));
    clock += 50_000; // each invite takes 50 seconds
  }, () => at(clock), quiet);
  assert.deepEqual(order.slice(0, 2), ["invite0@example.com", "me@example.com"]);
  assert.equal(order.length, 6);
});

// Value: protects=a message's age is checked, and its times recorded, at the moment it is sent, not when
// the run began; fails_when=one clock reading serves the whole run, so an expired link goes out and a
// late attempt's pause is cut short; why_new=all three adversarial reviews found it; seam=an advancing
// clock; no_claim=wall-clock accuracy
test("each message's age and times are taken when it is sent", async (t) => {
  const { db, outbox, rows } = fixture(t);
  outbox.queueMail(db, mail({ kind: "signin", to: "first@example.com" }), at(0));
  outbox.queueMail(db, mail({ kind: "signin", to: "second@example.com" }), at(0));
  let clock = 11 * 60 * 1000 + 30_000; // both links are 11 min 30 s old: 30 s of their useful 12 left
  const sent = [];
  const result = await outbox.drainOutbox(db, async (message) => { sent.push(message.to); clock += 59_000; }, () => at(clock), quiet);
  assert.deepEqual(sent, ["first@example.com"], "the second link expired while the first was going out");
  assert.equal(result.givenUp, 1);
  const first = rows().find((row) => row.toAddress === "first@example.com");
  assert.equal(first.lastAttemptAt.getTime(), at(11 * 60 * 1000 + 30_000).getTime(), "attempt stamped when it started");
  assert.equal(first.sentAt.getTime(), at(12 * 60 * 1000 + 29_000).getTime(), "sent stamped when it finished");
});

// Value: protects=a row is never tried again while an earlier try may still be running, and a sender in
// flight is not given up under it; fails_when=the first retry pause is shorter than the send deadline;
// why_new=an outside review reproduced a second delivery at 31 s; seam=none; no_claim=a process that
// outlives the deadline (smtp-transport.test.mjs shows an aborted send closes its socket)
test("retries wait longer than a send may take, and a send in flight is not given up", async (t) => {
  const { db, outbox, rows } = fixture(t);
  assert.ok(outbox.retryDelayMs(1) > outbox.SEND_DEADLINE_MS);
  outbox.queueMail(db, mail({ kind: "signin" }), at(0));
  db.update(schema.mailOutbox).set({ attempts: 1, lastAttemptAt: at(11 * 60 * 1000 + 50_000) }).run();
  const result = await outbox.drainOutbox(db, async () => assert.fail("not due"), at(12 * 60 * 1000 + 10_000), quiet);
  assert.equal(result.givenUp, 0, "too old to send, but tried 20 s ago and maybe still going out");
  assert.equal(rows()[0].givenUpAt, null);
  const lines = [];
  assert.equal((await outbox.drainOutbox(db, async () => {}, at(12 * 60 * 1000 + 60_000), (line) => lines.push(line))).givenUp, 1, "given up once its try is over");
  assert.deepEqual(lines, ["mail: given up kind=signin reason=expired attempts=1"]);

  // A clock that stepped back leaves a try stamped in the future: it is not in flight, and it does
  // not hold the row back.
  const skewed = outbox.queueMail(db, mail({ to: "skew@example.com" }), at(0));
  db.update(schema.mailOutbox).set({ attempts: 1, lastAttemptAt: at(60 * 60 * 1000) }).where(eq(schema.mailOutbox.id, skewed)).run();
  const sent = [];
  await outbox.drainOutbox(db, async (message) => { sent.push(message.to); }, at(5 * 60 * 1000), quiet);
  assert.deepEqual(sent, ["skew@example.com"]);
});

// Value: protects=a relay problem (bad credentials, TLS required) is retried, so an operator can fix it
// before mail is lost; fails_when=every 5xx gives up at once; why_new=the earlier rule gave up on
// every 5xx, which was too broad; seam=a throwing transport; no_claim=every provider's codes
test("a relay's own 5xx is retried; only a recipient's address refused for good is given up at once", async (t) => {
  const { db, outbox, rows } = fixture(t);
  outbox.queueMail(db, mail(), at(0));
  const lines = [];
  const badAuth = Object.assign(new Error("Invalid login: 535 5.7.8 Authentication failed"), { code: "EAUTH", responseCode: 535 });
  const result = await outbox.drainOutbox(db, async () => { throw badAuth; }, at(1000), (line) => lines.push(line));
  assert.deepEqual(result, { sent: 0, failed: 1, givenUp: 0, deleted: 0 });
  assert.deepEqual(lines, ["mail: send failed kind=invite attempt=1 error=EAUTH 535"]);
  assert.equal(rows()[0].givenUpAt, null);
  // nodemailer tags a refused sender EENVELOPE too: a relay that wants authentication answers
  // MAIL FROM with a 5xx. That is the relay's, not the recipient's, so it is retried.
  const refusedSender = Object.assign(new Error("Mail command failed: 530 5.7.0 Authentication required"), { code: "EENVELOPE", responseCode: 530, command: "MAIL FROM" });
  lines.length = 0;
  const later = at(1000 + outbox.retryDelayMs(1));
  assert.deepEqual(await outbox.drainOutbox(db, async () => { throw refusedSender; }, later, (line) => lines.push(line)), { sent: 0, failed: 1, givenUp: 0, deleted: 0 });
  assert.deepEqual(lines, ["mail: send failed kind=invite attempt=2 error=EENVELOPE 530"]);
  // A relay refuses at RCPT TO for its own reasons too: relaying denied until it gets a login is
  // 5.7.1, about the relay and not the address. A 5xx with no status code says nothing about the
  // address either. Both are retried; the body is kept.
  let attempts = 2;
  let due = later;
  // Postfix reports a rejected sender at RCPT TO by default, with a sender status (5.1.7, 5.1.8):
  // that is our SMTP_FROM, not the recipient, so it is retried too.
  for (const response of ["554 5.7.1 <new@example.com>: Relay access denied", "550 Requested action not taken",
    "550 5.1.8 <noreply@example.com>: Sender address rejected: Domain not found", "553 5.1.7 Bad sender address syntax"]) {
    const refused = Object.assign(new Error(`Can't send mail - all recipients were rejected: ${response}`), { code: "EENVELOPE", responseCode: Number(response.slice(0, 3)), command: "RCPT TO", response });
    lines.length = 0;
    due = new Date(due.getTime() + outbox.retryDelayMs(attempts));
    assert.deepEqual(await outbox.drainOutbox(db, async () => { throw refused; }, due, (line) => lines.push(line)), { sent: 0, failed: 1, givenUp: 0, deleted: 0 }, response);
    attempts++;
  }
  assert.equal(rows()[0].givenUpAt, null);
  assert.notEqual(rows()[0].textBody, "");
});

// Value: protects=a bad SMTP setting, which fails before any server answers, says what is wrong in the
// log, still without an address; fails_when=the log says only error=unknown; why_new=review found the
// cause hidden; seam=a throwing transport; no_claim=every setting's message
test("an error with no code logs its message, with any address taken out", async (t) => {
  const { db, outbox } = fixture(t);
  outbox.queueMail(db, mail(), at(0));
  const lines = [];
  await outbox.drainOutbox(db, async () => { throw new Error("Invalid greeting for new@example.com from the relay"); }, at(1000), (line) => lines.push(line));
  assert.deepEqual(lines, ["mail: send failed kind=invite attempt=1 error=unknown (Invalid greeting for <address> from the relay)"]);
});

// Added by a coverage audit.
// Value: protects=the SQL that picks due rows waits exactly retryDelayMs after each failed attempt, no
// less; fails_when=the SQL formula and retryDelayMs drift apart (a shorter pause can resend under a try
// still in flight); why_new=the retry test only checks 1 s after a failure; seam=none; no_claim=attempt 7,
// which the give-up pass prevents
test("a failed row is due again exactly when retryDelayMs says, at every attempt", async (t) => {
  const { db, outbox } = fixture(t);
  const id = outbox.queueMail(db, mail(), at(0));
  const tried = 60_000;
  for (let attempts = 1; attempts <= 6; attempts++) {
    db.update(schema.mailOutbox).set({ attempts, lastAttemptAt: at(tried), sentAt: null }).where(eq(schema.mailOutbox.id, id)).run();
    const pause = outbox.retryDelayMs(attempts);
    assert.deepEqual(await outbox.drainOutbox(db, async () => {}, at(tried + pause - 1000), quiet), { sent: 0, failed: 0, givenUp: 0, deleted: 0 },
      `not due a second before its pause after ${attempts} attempts`);
    assert.equal((await outbox.drainOutbox(db, async () => {}, at(tried + pause), quiet)).sent, 1, `due once its pause after ${attempts} attempts is over`);
  }
});

// Added by a coverage audit.
// Value: protects=a row another sender claims between this sender's pick and its claim is not sent
// twice (two containers overlap during a deploy); fails_when=the claim's attempts guard goes or its
// result is ignored; why_new=in one process pick and claim never interleave, so no test reached it;
// seam=none; no_claim=a real second process (a write slipped in before the claim stands in for it)
test("a row another sender claims first is not sent again here", async (t) => {
  const { sqlite, db, outbox, rows } = fixture(t);
  outbox.queueMail(db, mail(), at(0));
  let raced = false;
  const store = new Proxy(db, {
    get(target, key) {
      if (key === "update" && !raced) {
        raced = true; // the first write of the run is the claim: the other sender's lands just before it
        sqlite.prepare("UPDATE mail_outbox SET attempts = attempts + 1, last_attempt_at = ?").run(Math.floor(at(1000).getTime() / 1000));
      }
      return Reflect.get(target, key);
    },
  });
  const sent = [];
  assert.deepEqual(await outbox.drainOutbox(store, async (message) => { sent.push(message.to); }, at(1000), quiet), { sent: 0, failed: 0, givenUp: 0, deleted: 0 });
  assert.ok(raced);
  assert.deepEqual(sent, [], "the other sender has it");
  assert.equal(rows()[0].attempts, 1, "only the other sender's attempt is counted");
});

// Added by a coverage audit.
// Value: protects=within a kind the oldest mail goes first, so a backlog of sign-in links does not
// let the oldest expire; fails_when=the order by created time is reversed or dropped; why_new=every
// other test queues its rows at one time; seam=none; no_claim=order across kinds (sign-in first, tested above)
test("within a kind, the oldest mail goes first", async (t) => {
  const { db, outbox } = fixture(t);
  // Queued newest first, so the insertion order cannot pass for the created order.
  outbox.queueMail(db, mail({ kind: "signin", to: "newer-link@example.com" }), at(60_000));
  outbox.queueMail(db, mail({ kind: "signin", to: "older-link@example.com" }), at(0));
  outbox.queueMail(db, mail({ to: "newer-invite@example.com" }), at(60_000));
  outbox.queueMail(db, mail({ to: "older-invite@example.com" }), at(0));
  const order = [];
  await outbox.drainOutbox(db, async (message) => { order.push(message.to); }, at(120_000), quiet);
  assert.deepEqual(order, ["older-link@example.com", "newer-link@example.com", "older-invite@example.com", "newer-invite@example.com"]);
});

// Added by a coverage audit.
// Value: protects=Gmail-style multi-line refusals ("550-5.1.1 ...") of an unknown recipient are given up at
// once like single-line ones; fails_when=the status match accepts only "550 5.1.1", so such mail retries for a
// day; why_new=only single-line replies are tested; seam=none; no_claim=every provider's wording
test("a multi-line refusal of the recipient's address is given up at once", async (t) => {
  const { db, outbox, rows } = fixture(t);
  outbox.queueMail(db, mail({ to: "nobody@example.org" }), at(0));
  const response = "550-5.1.1 The email account that you tried to reach does not exist.\n550 5.1.1 https://support.example/answer";
  const refused = Object.assign(new Error(`Can't send mail - all recipients were rejected: ${response}`), { code: "EENVELOPE", responseCode: 550, command: "RCPT TO", response });
  const lines = [];
  assert.deepEqual(await outbox.drainOutbox(db, async () => { throw refused; }, at(1000), (line) => lines.push(line)), { sent: 0, failed: 1, givenUp: 1, deleted: 0 });
  assert.deepEqual(lines, ["mail: given up kind=invite reason=rejected error=EENVELOPE 550"]);
  assert.ok(rows()[0].givenUpAt instanceof Date);
  // The other statuses about the destination address give up at once too: no such domain, bad
  // syntax, moved, and a domain that accepts no mail (5.1.10, not to be read as 5.1.1).
  for (const status of ["5.1.2", "5.1.3", "5.1.6", "5.1.10"]) {
    const other = fixture(t);
    other.outbox.queueMail(other.db, mail(), at(0));
    const reply = `550 ${status} <new@example.com>: refused`;
    const error = Object.assign(new Error(reply), { code: "EENVELOPE", responseCode: 550, command: "RCPT TO", response: reply });
    assert.equal((await other.outbox.drainOutbox(other.db, async () => { throw error; }, at(1000), quiet)).givenUp, 1, status);
  }
});

// Added by a coverage audit.
// Value: protects=in development a missing Mailpit is explained once, and never in production or for other
// errors; fails_when=the hint repeats on every failure, shows in production, or fires on a relay's refusal;
// why_new=the hint had no test; seam=none; no_claim=that Mailpit is what is missing
test("in development a missing mail server is explained once, and only there", async (t) => {
  const previous = process.env.NODE_ENV;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  const hint = /no mail server answered \(is Mailpit running\?/;
  const down = async () => { throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1025"), { code: "ESOCKET" }); };
  const drain = async (env, send, count = 2) => {
    process.env.NODE_ENV = env;
    const { db, outbox } = fixture(t);
    for (let i = 0; i < count; i++) outbox.queueMail(db, mail({ to: `p${i}@example.com` }), at(0));
    const lines = [];
    await outbox.drainOutbox(db, send, at(1000), (line) => lines.push(line));
    return lines.filter((line) => hint.test(line)).length;
  };
  assert.equal(await drain("development", down), 1, "once, however many sends fail");
  assert.equal(await drain("production", down), 0, "production has no Mailpit");
  assert.equal(await drain("development", async () => { throw Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535 }); }), 0,
    "a server that answered is not missing");
});
