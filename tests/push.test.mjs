import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import ts from "typescript";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

function loadSource(relativePath, dependencies = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name), sourceModule, sourceModule.exports,
  );
  return sourceModule.exports;
}

const schema = loadSource("src/lib/db/schema.ts");
const presence = loadSource("src/lib/presence.ts");
const policy = loadSource("src/lib/push/policy.ts", { "@/lib/presence": presence });
const KEYS = { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" };
const FCM = "https://fcm.googleapis.com/fcm/send/abc";

function fixture(t, { config = { publicKey: "pub", privateKey: "priv", subject: "mailto:ops@example.com" } } = {}) {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  const db = drizzle(sqlite, { schema });
  t.after(() => sqlite.close());
  const future = new Date(Date.now() + 60_000);
  db.insert(schema.users).values([
    { id: "a", email: "a@example.com", name: "Alex" },
    { id: "b", email: "b@example.com", name: "Sam" },
  ]).run();
  db.insert(schema.sessions).values([
    { id: "a-laptop", userId: "a", expiresAt: future },
    { id: "b-laptop", userId: "b", expiresAt: future },
    { id: "b-phone", userId: "b", expiresAt: future },
    { id: "b-old", userId: "b", expiresAt: new Date(Date.now() - 60_000) },
  ]).run();

  let current = { user: db.select().from(schema.users).where(eq(schema.users.id, "a")).get(), sessionId: "a-laptop" };
  const sent = [];
  let reply = () => {};
  const webpush = { sendNotification: async (subscription, payload, options) => {
    sent.push({ endpoint: subscription.endpoint, keys: subscription.keys, payload: JSON.parse(payload), options });
    reply(subscription.endpoint);
  } };
  const dependencies = {
    "@/lib/db": { db }, "@/lib/db/schema": schema, "@/lib/presence": presence, "@/lib/push/policy": policy,
    "@/lib/push/config": { getPushConfig: () => config },
    "@/lib/auth": { getCurrentSession: async () => current },
    "web-push": webpush,
  };
  // The actions call the sender; both must see the same mocked web-push.
  dependencies["@/lib/push/send"] = loadSource("src/lib/push/send.ts", dependencies);
  return {
    db, sent,
    actions: loadSource("src/actions/push.ts", dependencies),
    sender: dependencies["@/lib/push/send"],
    as: (userId, sessionId) => {
      current = userId ? { user: db.select().from(schema.users).where(eq(schema.users.id, userId)).get(), sessionId } : null;
    },
    replyWith: (fn) => { reply = fn; },
    subscribe: (endpoint, userId, sessionId) => db.insert(schema.pushSubscriptions).values({ endpoint, userId, sessionId, ...KEYS }).run(),
    rows: () => db.select().from(schema.pushSubscriptions).all(),
  };
}

const dm = { recipientId: "b", conversationId: "conv1", senderId: "a", senderName: "Alex", content: "lunch?" };

// Value: protects=push only reaches people away from Huddle Cafe and never during Do not disturb; fails_when=an active tab also gets a system notification, or DnD is ignored once the tab closes; why_new=push is new; seam=none; no_claim=browser focus inside the service worker
test("push goes to people away from a tab, never to someone active or on Do not disturb", () => {
  const now = Date.now();
  const fresh = new Date(now - 10_000);
  const stale = new Date(now - presence.PRESENCE_TIMEOUT_MS - 1);
  assert.equal(policy.wantsPush(undefined, now), true, "never had a tab open");
  assert.equal(policy.wantsPush({ status: "online", lastSeenAt: fresh }, now), false, "at a tab right now");
  assert.equal(policy.wantsPush({ status: "invisible", lastSeenAt: fresh }, now), false, "hidden, but at a tab");
  assert.equal(policy.wantsPush({ status: "idle", lastSeenAt: fresh }, now), true, "tab open, nobody at it");
  assert.equal(policy.wantsPush({ status: "online", lastSeenAt: stale }, now), true, "tab closed");
  assert.equal(policy.wantsPush({ status: "dnd", lastSeenAt: fresh }, now), false);
  assert.equal(policy.wantsPush({ status: "dnd", lastSeenAt: stale }, now), false, "DnD comes back with the browser");
});

// Value: protects=someone shown Online only because they are in a call, but
// who has not touched the keyboard for the idle window, still gets DM pushes;
// fails_when=push keys on the shown status alone, so a call held in a hidden
// tab (which polls nothing, so no sound and no title badge) silences every DM
// until the call ends; why_new=calls now hold the shown status at Online;
// seam=none; no_claim=what the browser sends (presence.test.mjs)
test("push still reaches someone held Online by a call but away from the keyboard", () => {
  const now = Date.now();
  const fresh = new Date(now - 10_000);
  assert.equal(policy.wantsPush({ status: "online", autoAway: true, lastSeenAt: fresh }, now), true,
    "shown Online by the call, nobody at the keyboard");
  assert.equal(policy.wantsPush({ status: "online", autoAway: false, lastSeenAt: fresh }, now), false,
    "at the keyboard: the tab's own sound and badge are enough");
  assert.equal(policy.wantsPush({ status: "dnd", autoAway: true, lastSeenAt: fresh }, now), false,
    "Do not disturb still wins");
});

// Value: protects=a timed Do not disturb stops silencing DMs when it ends,
// even after the tab that chose it has closed (nothing is left to report the
// change); fails_when=push keys on the stored "dnd" alone, so a one-hour DnD
// set before closing the laptop silences pushes until a tab reopens;
// why_new=timed statuses are new; seam=none; no_claim=the browser's own expiry
test("a timed Do not disturb silences push only until it ends", () => {
  const now = Date.now();
  const stale = new Date(now - presence.PRESENCE_TIMEOUT_MS - 1);
  assert.equal(policy.wantsPush({ status: "dnd", lastSeenAt: stale, statusUntil: new Date(now + 60_000) }, now), false,
    "still within the hour");
  assert.equal(policy.wantsPush({ status: "dnd", lastSeenAt: stale, statusUntil: new Date(now - 60_000) }, now), true,
    "the hour is over and the tab is closed");
  assert.equal(policy.wantsPush({ status: "dnd", lastSeenAt: stale, statusUntil: null }, now), false, "Forever stays forever");
});

// Value: protects=the server only POSTs to real push services; fails_when=a forged subscription turns DMs into requests to internal URLs; why_new=push is new; seam=none; no_claim=DNS rebinding of an allowed host
test("only browser push services are accepted as subscription endpoints", () => {
  for (const endpoint of [FCM, "https://jmt17.google.com/fcm/send/abc", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://web.push.apple.com/x", "https://db5p.notify.windows.com/w/?token=x"]) {
    assert.equal(policy.isPushEndpoint(endpoint), true, endpoint);
  }
  for (const endpoint of [
    "http://fcm.googleapis.com/fcm/send/abc", "https://fcm.googleapis.com:8443/x", "https://user:pw@fcm.googleapis.com/x",
    "https://evilfcm.googleapis.com.attacker.net/x", "https://notfcm.googleapis.com.evil/x", "https://169.254.169.254/latest",
    "https://localhost/x", "https://push.apple.com.evil.org/x", "https://google.com.evil.org/x", "https://evilgoogle.com/x", "not a url",
    "https://storage.google.com/bucket/object", "https://mail.google.com/fcm", "https://www.google.com/",
  ]) {
    assert.equal(policy.isPushEndpoint(endpoint), false, endpoint);
  }
});

// Value: protects=notification text stays readable and bounded, one per thread; fails_when=a long message overflows the payload or stacks notifications; why_new=push is new; seam=none; no_claim=rendering by each OS
test("a DM payload names the sender, trims the text, and is tagged by thread", () => {
  const payload = policy.directMessagePayload({ ...dm, content: `  first line\n\nsecond   ${"x".repeat(400)}` });
  assert.equal(payload.title, "Alex");
  assert.ok(payload.body.startsWith("first line second x"));
  assert.equal(payload.body.length, 180);
  assert.ok(payload.body.endsWith("…"));
  assert.equal(payload.url, "/chat/conv1");
  assert.equal(payload.tag, "dm:conv1");
  assert.equal(payload.personId, "a");
  const emoji = policy.directMessagePayload({ ...dm, content: `${"a".repeat(178)}😀 and more` });
  assert.equal(emoji.body, `${"a".repeat(178)}😀…`, "an emoji at the cut is kept whole, never split");
  assert.ok(emoji.body.isWellFormed());
});

// Value: protects=each signed-in browser of the recipient gets one push, expired sign-ins none, and dead subscriptions are dropped; fails_when=pushes go to the sender, to a month-old browser, or keep hitting a 410; why_new=push is new; seam=web-push mocked; no_claim=push service availability
test("a DM pushes to every live browser of the recipient and forgets gone subscriptions", async (t) => {
  const f = fixture(t);
  f.subscribe(FCM, "b", "b-laptop");
  f.subscribe("https://web.push.apple.com/phone", "b", "b-phone");
  f.subscribe("https://web.push.apple.com/expired", "b", "b-old");
  f.subscribe("https://fcm.googleapis.com/fcm/send/sender", "a", "a-laptop");
  f.replyWith((endpoint) => { if (endpoint.endsWith("/phone")) throw Object.assign(new Error("Gone"), { statusCode: 410 }); });

  await f.sender.notifyDirectMessage(dm);
  assert.deepEqual(f.sent.map((push) => push.endpoint).sort(), [FCM, "https://web.push.apple.com/phone"]);
  const [push] = f.sent;
  assert.deepEqual(push.keys, KEYS);
  assert.equal(push.payload.title, "Alex");
  assert.equal(push.options.urgency, "high");
  assert.equal(push.options.topic, "conv1");
  assert.equal(push.options.vapidDetails.privateKey, "priv");
  assert.deepEqual(f.rows().map((row) => row.endpoint).sort(), [FCM, "https://fcm.googleapis.com/fcm/send/sender", "https://web.push.apple.com/expired"]);
});

// Value: protects=push is skipped for someone active, on DnD, or when the server has no keys, and a failure never escapes; fails_when=a send throws after commit or pushes an active user; why_new=push is new; seam=web-push mocked; no_claim=none
test("no push for someone at a tab, on Do not disturb, or without server keys, and failures stay quiet", async (t) => {
  const f = fixture(t);
  f.subscribe(FCM, "b", "b-laptop");
  f.db.insert(schema.userPresence).values({ userId: "b", status: "online", lastSeenAt: new Date() }).run();
  await f.sender.notifyDirectMessage(dm);
  f.db.update(schema.userPresence).set({ status: "dnd", lastSeenAt: new Date(0) }).run();
  await f.sender.notifyDirectMessage(dm);
  assert.equal(f.sent.length, 0);

  f.db.update(schema.userPresence).set({ status: "idle", lastSeenAt: new Date() }).run();
  f.replyWith(() => { throw Object.assign(new Error("Server error"), { statusCode: 500 }); });
  const errors = t.mock.method(console, "error", () => {});
  await f.sender.notifyDirectMessage(dm);
  assert.equal(f.sent.length, 1);
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(f.rows().length, 1, "a transient failure keeps the subscription");

  const off = fixture(t, { config: null });
  off.subscribe(FCM, "b", "b-laptop");
  await off.sender.notifyDirectMessage(dm);
  assert.equal(off.sent.length, 0);
});

// Value: protects=a test notification proves delivery on demand, bypassing the away/DnD gates that silence real DMs; fails_when=a test obeys wantsPush (never visible while testing), hits expired sign-ins, or claims success the push service refused; why_new=test button is new; seam=web-push mocked; no_claim=OS rendering
test("a test notification reaches every live browser even at a tab or on Do not disturb, and reports what the push services accepted", async (t) => {
  const f = fixture(t);
  f.subscribe(FCM, "b", "b-laptop");
  f.subscribe("https://web.push.apple.com/phone", "b", "b-phone");
  f.subscribe("https://web.push.apple.com/expired", "b", "b-old");
  f.subscribe("https://fcm.googleapis.com/fcm/send/sender", "a", "a-laptop");
  f.db.insert(schema.userPresence).values({ userId: "b", status: "dnd", lastSeenAt: new Date() }).run();
  f.replyWith((endpoint) => { if (endpoint.endsWith("/phone")) throw Object.assign(new Error("Gone"), { statusCode: 410 }); });

  const result = await f.sender.notifyTest("b");
  assert.deepEqual(result, { attempted: 2, delivered: 1 });
  assert.deepEqual(f.sent.map((push) => push.endpoint).sort(), [FCM, "https://web.push.apple.com/phone"]);
  const [push] = f.sent;
  assert.equal(push.payload.test, true, "the service worker must not swallow a test as 'already looking'");
  assert.equal(push.payload.tag, "huddlecafe-test");
  assert.deepEqual(f.rows().map((row) => row.endpoint).sort(), [FCM, "https://fcm.googleapis.com/fcm/send/sender", "https://web.push.apple.com/expired"], "the gone subscription is forgotten, the sender's is untouched");

  f.as(null);
  assert.equal((await f.actions.sendTestNotification()).code, "UNAUTHENTICATED");
  f.as("a", "a-laptop");
  assert.deepEqual(await f.actions.sendTestNotification(), { success: true, data: { attempted: 1, delivered: 1 } });
});

// Value: protects=subscriptions belong to one sign-in, move with the browser, and only the owner removes them; fails_when=a forged endpoint is stored, a browser keeps pushing a previous user, or anyone deletes another's subscription; why_new=push is new; seam=session mocked; no_claim=browser-side unsubscribe
test("subscriptions are validated, follow the browser's current sign-in, and end with the session", async (t) => {
  const f = fixture(t);
  const subscription = { endpoint: FCM, keys: KEYS };
  assert.equal((await f.actions.savePushSubscription({ endpoint: "https://169.254.169.254/x", keys: KEYS })).code, "INVALID_INPUT");
  assert.equal((await f.actions.savePushSubscription({ endpoint: FCM, keys: { p256dh: "<script>", auth: KEYS.auth } })).code, "INVALID_INPUT");
  assert.equal((await f.actions.savePushSubscription({ endpoint: FCM })).code, "INVALID_INPUT");
  // Keys that could never encrypt a push are refused up front, not on every DM.
  assert.equal((await f.actions.savePushSubscription({ endpoint: FCM, keys: { p256dh: "a", auth: KEYS.auth } })).code, "INVALID_INPUT");
  assert.equal((await f.actions.savePushSubscription({ endpoint: FCM, keys: { p256dh: KEYS.p256dh, auth: "abc" } })).code, "INVALID_INPUT");
  assert.equal(f.rows().length, 0);

  assert.equal((await f.actions.savePushSubscription(subscription)).success, true);
  assert.equal((await f.actions.savePushSubscription(subscription)).success, true, "re-syncing on load is idempotent");
  assert.deepEqual(f.rows().map(({ userId, sessionId }) => ({ userId, sessionId })), [{ userId: "a", sessionId: "a-laptop" }]);

  f.as("b", "b-laptop");
  assert.equal((await f.actions.removePushSubscription(FCM)).success, true);
  assert.equal(f.rows().length, 1, "someone else cannot remove it");
  assert.equal((await f.actions.savePushSubscription(subscription)).success, true);
  assert.deepEqual(f.rows().map(({ userId, sessionId }) => ({ userId, sessionId })), [{ userId: "b", sessionId: "b-laptop" }], "the browser now belongs to whoever signed in");

  const rotated = { endpoint: "https://fcm.googleapis.com/fcm/send/rotated", keys: KEYS };
  assert.equal((await f.actions.savePushSubscription(rotated, FCM)).success, true);
  assert.deepEqual(f.rows().map((row) => row.endpoint), [rotated.endpoint], "a rotation replaces the old endpoint");

  f.db.delete(schema.sessions).where(eq(schema.sessions.id, "b-laptop")).run();
  assert.equal(f.rows().length, 0, "signing out ends the subscription with the session");

  // One account cannot fan a single DM out into thousands of pushes.
  f.as("b", "b-phone");
  for (let index = 0; index < 30; index++) {
    assert.equal((await f.actions.savePushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/many-${index}`, keys: KEYS })).success, true);
  }
  const kept = f.rows().filter((row) => row.userId === "b").map((row) => row.endpoint);
  assert.equal(kept.length, 10);
  assert.ok(kept.includes("https://fcm.googleapis.com/fcm/send/many-29"), "the newest are kept");
  assert.ok(!kept.includes("https://fcm.googleapis.com/fcm/send/many-0"));
  // A browser that re-saves on load is in use, so it is the newest, not the oldest.
  assert.equal((await f.actions.savePushSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/many-20", keys: KEYS })).success, true);
  assert.equal((await f.actions.savePushSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/many-30", keys: KEYS })).success, true);
  const after = f.rows().filter((row) => row.userId === "b").map((row) => row.endpoint);
  assert.ok(after.includes("https://fcm.googleapis.com/fcm/send/many-20"), "the re-saved browser survives the next eviction");
  assert.ok(!after.includes("https://fcm.googleapis.com/fcm/send/many-21"));

  f.as(null);
  assert.equal((await f.actions.savePushSubscription(subscription)).code, "UNAUTHENTICATED");
  assert.equal((await f.actions.removePushSubscription(FCM)).code, "UNAUTHENTICATED");

  const off = fixture(t, { config: null });
  assert.equal((await off.actions.savePushSubscription(subscription)).success, false, "nothing is stored when the server cannot push");
});

// Value: protects=the worker's route answers bad bodies with 4xx, never a crash; fails_when=a JSON null body throws a 500; why_new=found in review; seam=action mocked; no_claim=none
test("the subscription route rejects bodies that are not objects", async () => {
  const route = loadSource("src/app/api/push/subscription/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => ({ id: "a" }) },
    "@/actions/push": { savePushSubscription: async () => ({ success: false, code: "INVALID_INPUT", error: "bad" }) },
  });
  for (const body of ["null", "[]", "3", "\"text\""]) {
    const response = await route.POST(new Request("http://localhost/api/push/subscription", {
      method: "POST", headers: { "content-type": "application/json" }, body,
    }));
    assert.equal(response.status, 400, body);
  }
});

// Value: protects=the worker's route cannot be used to make the server buffer huge bodies; fails_when=an unauthenticated multi-megabyte JSON body is parsed; why_new=found in review; seam=auth and action mocked; no_claim=reverse proxy limits
test("the subscription route checks the session first and caps the body", async () => {
  let signedIn = false;
  let saves = 0;
  const route = loadSource("src/app/api/push/subscription/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => signedIn ? { id: "a" } : null },
    "@/actions/push": { savePushSubscription: async () => { saves++; return { success: true, data: null }; } },
  });
  const post = (body) => route.POST(new Request("http://localhost/api/push/subscription", {
    method: "POST", headers: { "content-type": "application/json" }, body,
  }));
  assert.equal((await post(JSON.stringify({ subscription: {} }))).status, 401);
  signedIn = true;
  assert.equal((await post(JSON.stringify({ subscription: { padding: "x".repeat(64 * 1024) } }))).status, 413);
  assert.equal(saves, 0);
  assert.equal((await post(JSON.stringify({ subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/x" } }))).status, 204);
});

