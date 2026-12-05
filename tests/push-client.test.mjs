import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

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

const KEY_A = "BEAfLUF4HE5mt-yvFbF2Xylx3z2azf8pgbAFi-WwSbzvNEctV8W10CZUnMavxa87W6iw95dGKdnseVxBjvpfU3k";
const KEY_B = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM";
const bytes = (key) => Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (key.length % 4)) % 4)), (c) => c.charCodeAt(0));

/** A browser with notifications granted and, optionally, a subscription already held. */
function browser(t, { owner, subscribedWith, gate, failFirstSave, holdRemove, removeFails, subscribeError, brave } = {}) {
  const storage = new Map(owner ? [["huddlecafe.push.owner", owner]] : []);
  const storageListeners = [];
  const saved = [];
  let subscription = null;
  const make = (key) => {
    const made = {
      endpoint: `https://fcm.googleapis.com/fcm/send/${saved.length}-${Math.random()}`,
      options: { applicationServerKey: bytes(key).buffer },
      unsubscribe: async () => { if (subscription === made) subscription = null; return true; },
      toJSON: () => ({ endpoint: made.endpoint, keys: { p256dh: "p", auth: "a" } }),
    };
    return made;
  };
  if (subscribedWith) subscription = make(subscribedWith);
  const registration = { pushManager: {
    getSubscription: async () => subscription,
    subscribe: async ({ applicationServerKey }) => {
      if (subscribeError) throw subscribeError;
      const wanted = Buffer.from(applicationServerKey).toString("base64url");
      // Like a real browser: the same key hands back the existing
      // subscription, a different one is refused until it is unsubscribed.
      if (subscription) {
        if (Buffer.from(subscription.options.applicationServerKey).toString("base64url") === wanted) return subscription;
        throw Object.assign(new Error("A subscription with a different applicationServerKey already exists"), { name: "InvalidStateError" });
      }
      subscription = make(wanted);
      return subscription;
    },
  } };
  const globals = {
    window: { localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
      addEventListener: (type, listener) => { if (type === "storage") storageListeners.push(listener); }, atob, matchMedia: () => ({ matches: false }), PushManager: class {}, Notification: class {} },
    navigator: { userAgent: "test", platform: "MacIntel", maxTouchPoints: 0,
      ...(brave ? { brave: { isBrave: async () => true } } : {}),
      serviceWorker: { register: async () => registration, ready: Promise.resolve(registration), getRegistration: async () => registration } },
    Notification: { permission: "granted", requestPermission: async () => "granted" },
  };
  globals.window.Notification = globals.Notification;
  const previous = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    for (const [name, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  const client = loadSource("src/lib/push/client.ts", {
    "@/actions/push": {
      savePushSubscription: async (json) => {
        if (gate && !gate.used) { gate.used = true; await gate.promise; if (failFirstSave) throw new Error("network"); }
        saved.push(json.endpoint);
        return { success: true, data: null };
      },
      removePushSubscription: async () => {
        if (holdRemove) await holdRemove;
        return removeFails ? { success: false, code: "UNAVAILABLE", error: "down" } : { success: true, data: null };
      },
    },
  });
  const settled = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  // What another tab's change to localStorage looks like to this one.
  const otherTabWrites = (key, value) => {
    if (value === null) storage.delete(key); else storage.set(key, value);
    for (const listener of storageListeners) listener({ key, newValue: value });
  };
  return { client, saved, storage, current: () => subscription, settled, otherTabWrites };
}

// Value: protects=one tab follows its signed-in user and the server's key; fails_when=a second account in the same tab inherits the first one's notifications, or a rotated key is never picked up; why_new=found in review; seam=fake browser APIs and actions; no_claim=real push services
test("starting push again for another user or key reconciles instead of being ignored", async (t) => {
  const b = browser(t, { owner: "a", subscribedWith: KEY_A });
  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  assert.equal(b.client.pushState(), "on");
  assert.equal(b.saved.length, 1, "re-attached to the current sign-in");

  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  assert.equal(b.saved.length, 1, "the same user and key do nothing twice");

  b.client.startPush({ publicKey: KEY_A, userId: "b" });
  await b.settled();
  assert.equal(b.client.pushState(), "off", "someone else signed in: their notifications start off");
  assert.equal(b.current(), null, "the previous person's subscription is dropped");
});

test("a rotated server key replaces the browser's subscription", async (t) => {
  const b = browser(t, { owner: "a", subscribedWith: KEY_A });
  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  const before = b.current().endpoint;
  b.client.startPush({ publicKey: KEY_B, userId: "a" });
  await b.settled();
  assert.equal(b.client.pushState(), "on");
  assert.notEqual(b.current().endpoint, before);
  assert.equal(b.saved.at(-1), b.current().endpoint);
});

// Value: protects=notifications turned on before the storage keys were renamed stay on for their
// owner after the upgrade; fails_when=the owner is read only under the new name, so a held
// subscription looks like nobody's and the person's notifications stop; why_new=the key rename;
// seam=fake browser APIs and actions
test("an owner saved under the old key name keeps their notifications after the rename", async (t) => {
  const b = browser(t, { subscribedWith: KEY_A });
  b.storage.set("dropin.push.owner", "a");
  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  assert.equal(b.client.pushState(), "on");
  assert.equal(b.storage.get("huddlecafe.push.owner"), "a");
  assert.equal(b.storage.has("dropin.push.owner"), false);
});

// Value: protects=a person whose browser refuses the push service gets an action they can take, not a raw browser error; fails_when=Brave's Google-services setting (the usual cause of "Registration failed - push service error") is left for the person to guess; why_new=Brave on production; seam=fake browser with navigator.brave; no_claim=other browsers' wording
test("a push service refusal in Brave names the Brave setting that causes it", async (t) => {
  const failure = Object.assign(new Error("Registration failed - push service error"), { name: "AbortError" });
  const brave = browser(t, { subscribeError: failure, brave: true });
  brave.client.startPush({ publicKey: KEY_A, userId: "a" });
  await brave.settled();
  const braveMessage = await brave.client.enablePush();
  assert.match(braveMessage, /Use Google services for push messaging/, braveMessage);
  assert.equal(brave.client.pushState(), "off");

  const plain = browser(t, { subscribeError: failure });
  plain.client.startPush({ publicKey: KEY_A, userId: "a" });
  await plain.settled();
  const plainMessage = await plain.client.enablePush();
  assert.match(plainMessage, /push service/, plainMessage);
  assert.doesNotMatch(plainMessage, /Registration failed/, "the raw browser error is not shown");
});


// Value: protects=an account switch mid-reconcile cannot hand the old user's subscription to the new one; fails_when=a stale run resumes after the newer one and saves or turns state on; why_new=found in review; seam=fake browser with a held getSubscription; no_claim=none
test("a reconcile overtaken by a newer start stops before it changes anything", async (t) => {
  let release;
  const gate = { promise: new Promise((resolve) => { release = resolve; }) };
  const b = browser(t, { owner: "a", subscribedWith: KEY_A, gate });
  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  b.client.startPush({ publicKey: KEY_A, userId: "b" });
  await b.settled();
  release();
  await b.settled();
  assert.equal(b.client.pushState(), "off", "the stale run must not turn notifications back on for the new account");
  assert.equal(b.current(), null);
});

// Value: protects=a superseded run cannot undo the newer one's result, even through its error path; fails_when=a stale failure flips the menu to off after the new account turned notifications on; why_new=found in review; seam=fake browser, a held failing save; no_claim=none
test("a superseded reconcile that fails leaves the newer result alone", async (t) => {
  let release;
  const gate = { promise: new Promise((resolve) => { release = resolve; }) };
  const b = browser(t, { owner: "a", subscribedWith: KEY_A, gate, failFirstSave: true });
  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  b.storage.set("huddlecafe.push.owner", "b");
  b.client.startPush({ publicKey: KEY_A, userId: "b" });
  await b.settled();
  assert.equal(b.client.pushState(), "on", "the newer run finished");
  release();
  await b.settled();
  assert.equal(b.client.pushState(), "on", "the stale run's failure must not turn it off");
});

// Value: protects=the person's own toggle wins over a reconcile already in flight; fails_when=turning notifications off is undone by a background re-save; why_new=found in review; seam=fake browser, a held save; no_claim=none
test("turning notifications off supersedes a reconcile that is still saving", async (t) => {
  let release;
  const gate = { promise: new Promise((resolve) => { release = resolve; }) };
  const b = browser(t, { owner: "a", subscribedWith: KEY_A, gate });
  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  await b.client.disablePush();
  assert.equal(b.client.pushState(), "off");
  release();
  await b.settled();
  assert.equal(b.client.pushState(), "off", "the background save must not turn it back on");
});

// Value: protects=a click to turn notifications on cannot complete for someone who has since signed in instead; fails_when=a stalled enable subscribes and tags the next account; why_new=found in review; seam=fake browser, held permission prompt; no_claim=none
test("an enable overtaken by another account's start stops and leaves nothing subscribed", async (t) => {
  const b = browser(t, {});
  let answer;
  globalThis.Notification.permission = "default";
  globalThis.Notification.requestPermission = () => new Promise((resolve) => { answer = resolve; });
  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  const pending = b.client.enablePush();
  await b.settled();
  b.client.startPush({ publicKey: KEY_A, userId: "b" });
  await b.settled();
  globalThis.Notification.permission = "granted";
  answer("granted");
  await pending;
  await b.settled();
  // Left in the browser untagged and unsaved: no push can reach it, and the
  // next load's reconcile drops it. Unsubscribing here could kill a newer
  // run's subscription, which the browser hands back as the same object.
  assert.deepEqual(b.saved, [], "nothing saved for the person who left");
  assert.notEqual(b.storage.get("huddlecafe.push.owner"), "a");
  assert.notEqual(b.client.pushState(), "on");
});

// Value: protects=a tab still showing the previous account cannot undo the new account's choice; fails_when=a stale tab unsubscribes what another account just turned on; why_new=found in review; seam=fake storage events; no_claim=none
test("another account turning notifications on in another tab is left alone", async (t) => {
  const b = browser(t, { owner: "a", subscribedWith: KEY_A });
  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  const theirs = b.current();
  b.otherTabWrites("huddlecafe.push.owner", "b");
  await b.settled();
  assert.equal(b.current(), theirs, "this tab, rendered for a, must not unsubscribe b");
  b.otherTabWrites("huddlecafe.push.owner", null);
  await b.settled();
  assert.equal(b.client.pushState(), "off", "a switch-off from any tab still propagates");
});

// Value: protects=a disable overtaken by a newer enable does not undo it; fails_when=a stale disable deletes and unsubscribes the fresh subscription; why_new=found in review; seam=fake browser, held removal; no_claim=none
test("a turn-off overtaken by a newer start leaves the subscription alone", async (t) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const b = browser(t, { owner: "a", subscribedWith: KEY_A, holdRemove: held });
  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  const kept = b.current();
  const off = b.client.disablePush();
  await b.settled();
  b.client.startPush({ publicKey: KEY_B, userId: "a" });
  await b.settled();
  release();
  await off;
  await b.settled();
  assert.ok(b.current(), "the newer run's subscription survives");
  assert.notEqual(b.current(), kept);
  assert.equal(b.client.pushState(), "on");
  assert.equal(b.storage.get("huddlecafe.push.owner"), "a", "nor does it clear the owner tag the newer run relies on");
});

// Value: protects=a stale enable cannot kill the subscription a newer enable reused; fails_when=the superseded call's error path unsubscribes the live subscription; why_new=found in review; seam=fake browser, held first save; no_claim=none
test("a superseded enable never unsubscribes the subscription a newer run now uses", async (t) => {
  let release;
  const gate = { promise: new Promise((resolve) => { release = resolve; }) };
  const b = browser(t, { gate });
  b.client.startPush({ publicKey: KEY_A, userId: "a" });
  await b.settled();
  const first = b.client.enablePush();
  await b.settled();
  b.client.startPush({ publicKey: KEY_A, userId: "b" });
  await b.settled();
  assert.equal(await b.client.enablePush(), null);
  const live = b.current();
  assert.equal(b.client.pushState(), "on");
  release();
  await first;
  await b.settled();
  assert.equal(b.current(), live, "the newer run's subscription is still live");
  assert.equal(b.client.pushState(), "on");
});

// Value: protects=the menu tells the truth about turning off; fails_when=a refused server removal still unsubscribes, or a failed unsubscribe after removal shows "on"; why_new=found in review; seam=fake actions; no_claim=none
test("turning off reports a refused server removal and keeps the browser subscription", async (t) => {
  const refused = browser(t, { owner: "a", subscribedWith: KEY_A, removeFails: true });
  refused.client.startPush({ publicKey: KEY_A, userId: "a" });
  await refused.settled();
  const held = refused.current();
  assert.match(await refused.client.disablePush(), /could not be turned off/);
  assert.equal(refused.current(), held, "the browser keeps it while the server still pushes to it");
  assert.equal(refused.client.pushState(), "on");
});

// Value: protects=turning notifications on works after a key rotation the page has not reconciled yet; fails_when=enable keeps failing on an old-key subscription the browser refuses to replace; why_new=found in review; seam=fake browser that refuses mismatched keys; no_claim=none
test("turning on replaces a subscription made with an old server key", async (t) => {
  const b = browser(t, { owner: "a", subscribedWith: KEY_A });
  b.client.startPush({ publicKey: KEY_B, userId: "a" });
  // Clicked before the load's reconcile reached its rotation step.
  assert.equal(await b.client.enablePush(), null);
  await b.settled();
  assert.equal(b.client.pushState(), "on");
  assert.equal(Buffer.from(b.current().options.applicationServerKey).toString("base64url"), KEY_B);
});

