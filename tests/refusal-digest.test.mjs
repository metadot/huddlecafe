import assert from "node:assert/strict";
import { test } from "node:test";

import {digestFixture, at, eventDay, due} from "./support/refusal-digest-fixture.mjs";

// Value: protects=one logical notification per current owner/day across workspaces, with
// fresh private rendering at admission; seam=real coordinator -> outbox -> controlled transport.
test("completed UTC groups queue at 00:05 and dispatch one current-owner summary", async (t) => {
  const f = digestFixture(t);
  f.add("event");
  await f.tick(at("17T00:04:59Z"));
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM mail_outbox").get().n, 0);
  await f.tick(); await f.tick();
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM mail_outbox").get().n, 1);
  f.sqlite.exec("UPDATE users SET name='<Member & friend>' WHERE id='member'");
  await f.drain();
  assert.equal(f.delivered.length, 1);
  assert.match(f.delivered[0].text, /<Member & friend>/);
  assert.match(f.delivered[0].html, /&lt;Member &amp; friend&gt;/);
  assert.ok(!f.delivered[0].text.includes("/join/"));
  assert.ok(!f.lines.join(" ").includes("@example.com"));
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM digest_allowances").get().n, 1);
  assert.equal(f.sqlite.prepare("SELECT text_body FROM mail_outbox").get().text_body, "");
});

test("digest admission fails closed without its policy and preserves generic sign-in priority", async (t) => {
  const f = digestFixture(t); f.add("event"); await f.tick();
  f.outbox.queueMail(f.db, { kind: "signin", to: "member@example.com", subject: "Sign in", text: "token" }, due);
  await f.outbox.drainOutbox(f.db, async (mail) => f.delivered.push(mail), due, f.lines.push.bind(f.lines));
  assert.equal(f.delivered.length, 1);
  assert.equal(f.delivered[0].subject, "Sign in");
});

test("every retry uses the same sealed identity, fresh authority and current SMTP day allowance", async (t) => {
  const f = digestFixture(t); f.add("event"); await f.tick();
  let attempts = 0;
  const unknown = async () => { attempts++; throw new Error("controlled transport failure"); };
  await f.drain(due, unknown);
  const original = f.sqlite.prepare("SELECT digest_id FROM mail_outbox").get().digest_id;
  // A new, later group must never enter the attempted manifest.
  f.add("later", at("17T12:00:00Z"), "ws", "other");
  await f.tick(at("18T00:05:00Z"));
  await f.drain(at("18T00:05:00Z"), unknown);
  assert.equal(attempts, 2, "old retry owns the next day, a second identity defers");
  assert.equal(f.sqlite.prepare("SELECT notification_id FROM digest_allowances WHERE utc_day='2026-11-18'").get().notification_id, original);
  assert.equal(f.sqlite.prepare("SELECT notification_id FROM refusal_events WHERE id='event'").get().notification_id, original);
  assert.notEqual(f.sqlite.prepare("SELECT notification_id FROM refusal_events WHERE id='later'").get().notification_id, original);
  f.sqlite.exec("UPDATE workspaces SET owner_id='other' WHERE id='ws'");
  await f.drain(at("18T00:07:00Z"), unknown);
  assert.equal(attempts, 2, "former owner gets no newly dispatched identity");
});

test("whole aggregate overflow consumes neither allowance nor attempt and does not block another owner", async (t) => {
  const f = digestFixture(t);
  const addMany = f.sqlite.transaction(() => {
    for (let i = 0; i < 1001; i++) {
      f.db.insert(f.schema.users).values({ id: `p${i}`, email: `p${i}@example.com`, name: `Person ${i}` }).run();
      f.add(`e${i}`, eventDay, "ws", `p${i}`);
    }
  }); addMany();
  await f.tick(); await f.drain();
  assert.equal(f.delivered.length, 0);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM digest_allowances").get().n, 0);
  assert.equal(f.sqlite.prepare("SELECT coalesce(sum(attempts),0) AS n FROM mail_outbox").get().n, 0);
  assert.match(f.lines.join(" "), /DIGEST_TOO_LARGE/);
  f.db.insert(f.schema.workspaces).values({ id: "second", name: "Second", slug: "second", inviteCode: "second-code", ownerId: "other" }).run();
  f.db.insert(f.schema.workspaceMembers).values({ workspaceId: "second", userId: "other", role: "owner" }).run();
  f.add("other-owner-event", eventDay, "second", "member");
  await f.tick(); await f.drain();
  assert.equal(f.delivered.length, 1, "the deferred owner does not monopolize discovery");
  assert.equal(f.delivered[0].to, "other@example.com");
});

test("invalid groups at a bounded page boundary cannot turn an oversized aggregate into a partial mail", async (t) => {
  const f = digestFixture(t);
  f.sqlite.transaction(() => {
    for (let i = 0; i < 1002; i++) {
      f.db.insert(f.schema.users).values({ id: `p${i}`, email: `p${i}@example.com`, name: `Person ${i}`, status: i === 0 ? "deactivated" : "active" }).run();
      f.add(`e${String(i).padStart(4, "0")}`, eventDay, "ws", `p${i}`);
    }
  })();
  await f.tick(); await f.drain();
  await f.tick(new Date(+due + 60000)); await f.drain(new Date(+due + 60000));
  assert.equal(f.delivered.length, 0, "all 1001 eligible identities must remain deferred");
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM digest_allowances").get().n, 0);
});

test("one coordinator pass deletes at most 1000 physical rows, even with an ineligible backlog", async (t) => {
  const f = digestFixture(t);
  f.sqlite.transaction(() => {
    for (let i = 0; i < 1100; i++) {
      f.db.insert(f.schema.users).values({ id: `p${i}`, email: `p${i}@example.com`, name: "Former teammate", status: "deactivated" }).run();
      f.add(`invalid-${i}`, new Date(+due-8*86400000), "ws", `p${i}`);
    }
  })();
  const before = f.sqlite.prepare("SELECT count(*) AS n FROM refusal_events").get().n;
  const result = await f.tick();
  const after = f.sqlite.prepare("SELECT count(*) AS n FROM refusal_events").get().n;
  assert.equal(before-after,1000,"both finite pages make progress on an actually expired backlog");
  assert.equal(result.deleted,1000);
  await f.tick();assert.equal(f.sqlite.prepare("SELECT count(*) n FROM refusal_events").get().n,0,"a later pass completes the retained cleanup");
});

test("in-flight parent, children and payload survive cleanup until its transport lease ends", async (t) => {
  const f = digestFixture(t);
  const old = new Date(+due - 7 * 86400000 + 1000); f.add("event", old); await f.tick();
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const sending = f.drain(due, async () => gate);
  await f.tick(new Date(+due + 2000));
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM digest_notifications").get().n, 1);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM refusal_events").get().n, 1);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM mail_outbox").get().n, 1);
  release(); await sending;
});

test("clock rollback and mixed original expiries cannot recycle a day or discard younger groups", async (t) => {
  const f = digestFixture(t);
  f.add("older", new Date(+due - 7 * 86400000 + 1000));
  f.add("younger", eventDay, "ws", "other"); await f.tick();
  await f.drain(due, async () => { throw new Error("retry"); });
  f.delivered.length = 0;
  await f.drain(new Date(+due + 120000));
  assert.equal(f.delivered.length, 1);
  assert.ok(!f.delivered[0].text.includes("member@example.com"));
  assert.match(f.delivered[0].text, /other@example.com/);
  f.sqlite.exec("UPDATE digest_meta SET admitted_utc_day='2026-11-20'");
  f.add("next", eventDay, "ws", "member"); // same day identity was expired/removed above
  await f.tick(); await f.drain();
  assert.equal(f.delivered.length, 1);
});

test("an untouched owner is considered before twenty budget-deferred owners recycle", async (t) => {
  const f = digestFixture(t);
  const previous = process.env.EMAIL_HOURLY_BUDGET;
  process.env.EMAIL_HOURLY_BUDGET = "1";
  t.after(() => { if (previous === undefined) delete process.env.EMAIL_HOURLY_BUDGET; else process.env.EMAIL_HOURLY_BUDGET = previous; });
  f.sqlite.transaction(() => {
    for (let i = 0; i < 21; i++) {
      const ownerId = `owner-${String(i).padStart(2, "0")}`, workspaceId = `team-${i}`;
      f.db.insert(f.schema.users).values({ id: ownerId, email: `${ownerId}@example.com`, name: ownerId }).run();
      f.db.insert(f.schema.workspaces).values({ id: workspaceId, ownerId, slug: workspaceId, name: workspaceId, inviteCode: `invite-${i}` }).run();
      f.db.insert(f.schema.workspaceMembers).values({ workspaceId, userId: ownerId, role: "owner" }).run();
      f.add(`e-${i}`, eventDay, workspaceId);
    }
  })();
  const prime = f.outbox.queueMail(f.db, { kind: "notification", to: "fixture@example.com", subject: "Fixture", text: "Fixture" }, due);
  await f.tick(); f.sqlite.prepare("DELETE FROM mail_outbox WHERE id=?").run(prime);
  await f.tick(new Date(+due + 60000));
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM digest_notifications WHERE owner_id='owner-20'").get().n, 1);
});

test("retention cleanup advances the safety watermark even when no mail was admitted during a forward clock step", async (t) => {
  const f = digestFixture(t); f.add("first"); await f.tick(); await f.drain();
  await f.tick(new Date(+due + 10 * 86400000));
  f.add("rollback", eventDay, "ws", "other"); await f.tick(); await f.drain();
  assert.equal(f.delivered.length, 1, "a cleaned historical allowance must never reopen");
});

test("SMTP admission samples its clock after acquiring the immediate transaction", async (t) => {
  const f = digestFixture(t);
  f.add("old", new Date(+eventDay - 86400000));
  await f.tick(new Date(+due - 86400000));
  await f.drain(new Date(+due - 86400000), async () => { throw new Error("controlled failure"); });
  f.add("new", eventDay, "ws", "other"); await f.tick();
  let now = at("17T23:59:59.999Z");
  const after = at("18T00:00:00.001Z");
  const store = new Proxy(f.db, { get(target, key) {
    if (key === "transaction") return (callback, options) => target.transaction((tx) => { now = after; return callback(tx); }, options);
    return Reflect.get(target, key);
  } });
  await f.outbox.drainOutbox(store, async (mail) => f.delivered.push(mail), () => now, f.lines.push.bind(f.lines), f.digest.refusalDigestPolicy);
  assert.equal(f.delivered.length, 1);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM digest_allowances WHERE utc_day='2026-11-17'").get().n, 0);
});

test("new completed-day groups cannot bypass an oversized unattempted aggregate", async (t) => {
  const f = digestFixture(t);
  f.sqlite.prepare("UPDATE workspaces SET name=? WHERE id='ws'").run("W".repeat(50));
  f.sqlite.transaction(() => {
    for (let i = 0; i < 500; i++) {
      const id = `requester-${i}`;
      f.db.insert(f.schema.users).values({ id, email: `${id}@example.com`, name: `Person ${String(i).padStart(3, "0")} ${"x".repeat(38)}` }).run();
      f.add(`large-${i}`, eventDay, "ws", id);
    }
  })();
  await f.tick(); await f.drain(); assert.match(f.lines.join(" "), /DIGEST_TOO_LARGE/);
  f.add("later", at("17T12:00:00Z"), "ws", "other");
  await f.tick(at("18T00:05:00Z")); await f.drain(at("18T00:05:00Z"));
  assert.equal(f.delivered.length, 0); assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM digest_allowances").get().n, 0);
});

test("a throwing digest admission policy backs off its row and does not block later invitation mail", async (t) => {
  const f = digestFixture(t); f.add("first"); await f.tick();
  f.outbox.queueMail(f.db, { kind: "invite", to: "fixture@example.com", subject: "Invitation", text: "Fixture" }, new Date(+due + 1000));
  await f.drain(new Date(+due + 2000), undefined, () => { throw new Error("controlled policy failure"); });
  assert.equal(f.delivered.length, 1); assert.equal(f.delivered[0].subject, "Invitation");
  assert.equal(f.sqlite.prepare("SELECT attempts FROM mail_outbox WHERE delivery_policy='owner_refusals'").get().attempts, 0);
});

test("current names can overflow a queued unattempted job without splitting off later groups", async (t) => {
  const f = digestFixture(t);
  f.sqlite.transaction(() => {
    for (let i = 0; i < 400; i++) {
      const id = `p-${i}`;
      f.db.insert(f.schema.users).values({ id, email: `${id}@example.com`, name: "P" }).run();
      f.add(`e-${i}`, eventDay, "ws", id);
    }
  })();
  await f.tick();
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM digest_notifications").get().n, 1, "the original whole aggregate fit before names changed");
  f.sqlite.prepare("UPDATE workspaces SET name=? WHERE id='ws'").run("W".repeat(50));
  f.sqlite.prepare("UPDATE users SET name=? WHERE id LIKE 'p-%'").run("P".repeat(50));
  await f.drain();
  f.add("later", at("17T12:00:00Z"), "ws", "other");
  await f.tick(at("18T00:05:00Z")); await f.drain(at("18T00:05:00Z"));
  assert.equal(f.delivered.length, 0);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM digest_notifications").get().n, 1);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM digest_allowances").get().n, 0);
  assert.equal(f.sqlite.prepare("SELECT attempts FROM mail_outbox").get().attempts, 0);
  assert.match(f.lines.join(" "), /DIGEST_TOO_LARGE/);
});

test("a retry cannot add a requester excluded before the manifest's first attempt", async (t) => {
  const f = digestFixture(t); f.add("first"); f.add("excluded", eventDay, "ws", "other"); await f.tick();
  f.sqlite.exec("UPDATE users SET status='deactivated' WHERE id='other'");
  const bodies = [];
  await f.drain(due, async (mail) => { bodies.push(mail.text); throw new Error("retry"); });
  assert.equal(bodies.length, 1); assert.ok(!bodies[0].includes("other@example.com"));
  f.sqlite.exec("UPDATE users SET status='active' WHERE id='other'");
  await f.drain(new Date(+due + 120000), async (mail) => { bodies.push(mail.text); });
  assert.equal(bodies.length, 2); assert.ok(!bodies[1].includes("other@example.com"), "the first attempted body defines the sealed identities");
});

test("second-rounded timestamps protect an unresolved attempt through its full transport deadline", async (t) => {
  const f = digestFixture(t), started = new Date(+due + 900);
  f.add("event", new Date(+started - 7 * 86400000 + 1000)); await f.tick(started);
  let release; const gate = new Promise((done) => { release = done; });
  const sending = f.drain(started, async () => gate);
  try {
    await f.tick(new Date(+started + 59200));
    for (const table of ["refusal_events", "mail_outbox", "digest_notifications"]) assert.equal(f.sqlite.prepare(`SELECT count(*) n FROM ${table}`).get().n, 1, `${table} survives until the actual deadline`);
  } finally { release(); await sending; }
});

test("temporarily missing admission policy defers intact work and later injection can send it", async (t) => {
  const f = digestFixture(t); f.add("event"); await f.tick();
  await f.outbox.drainOutbox(f.db, async (mail) => f.delivered.push(mail), due, f.lines.push.bind(f.lines));
  assert.equal(f.sqlite.prepare("SELECT given_up_at FROM mail_outbox").get().given_up_at, null);
  await f.drain(new Date(+due + 60000)); assert.equal(f.delivered.length, 1);
});

test("owner summary dates are explicitly historical and access may since have changed", async (t) => {
  const f = digestFixture(t); f.add("event"); await f.tick(); await f.drain();
  assert.match(f.delivered[0].text, /2026-11-16 UTC/);
  assert.match(f.delivered[0].text, /access may since have changed/i);
});

test("a midnight crossed during rendering rolls back the old-day claim before SMTP", async (t) => {
  const f = digestFixture(t); f.add("event"); await f.tick();
  let now = at("17T23:59:59.999Z");
  const after = at("18T00:00:00.001Z");
  await f.outbox.drainOutbox(f.db, async (mail) => f.delivered.push(mail), () => now, f.lines.push.bind(f.lines), (...args) => {
    const result = f.digest.refusalDigestPolicy(...args); now = after; return result;
  });
  assert.equal(f.delivered.length, 0);
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM digest_allowances").get().n, 0);
  assert.equal(f.sqlite.prepare("SELECT attempts FROM mail_outbox").get().attempts, 0);
  await f.drain(new Date(+after + 60000)); assert.equal(f.delivered.length, 1);
});
