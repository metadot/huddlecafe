import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(path.resolve("public/sw.js"), "utf8");
const ORIGIN = "http://localhost:3000";

/** Run sw.js against a fake `self`, and hand back a way to fire its events. */
function worker({ windows = [], fetchOk = true } = {}) {
  const handlers = {};
  const shown = [];
  const opened = [];
  const posted = [];
  const fetched = [];
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type, handler) => { handlers[type] = handler; },
    skipWaiting: () => {},
    clients: { claim: async () => {}, matchAll: async () => windows, openWindow: async (url) => { opened.push(url); } },
    registration: {
      showNotification: async (title, options) => { shown.push({ title, ...options }); },
      pushManager: { subscribe: async (options) => ({ endpoint: "https://fcm.googleapis.com/fcm/send/new", options, toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/new", keys: { p256dh: "p", auth: "a" } }) }) },
    },
  };
  vm.runInNewContext(source, { self, URL, JSON, Boolean, Error, fetch: async (url, init) => { fetched.push({ url, ...init }); return { ok: fetchOk, status: fetchOk ? 204 : 503 }; } });
  const fire = async (type, event) => {
    let pending;
    handlers[type]({ ...event, waitUntil: (promise) => { pending = promise; } });
    await pending;
  };
  return { fire, shown, opened, posted, fetched };
}

const tab = (overrides = {}) => {
  const tab = { url: `${ORIGIN}/workspace/team`, focused: false, visibilityState: "hidden", messages: [], focusedCalls: 0,
    focus: async () => { tab.focusedCalls++; }, postMessage: (message) => { tab.messages.push(message); }, ...overrides };
  return tab;
};
const payload = { title: "Alex", body: "lunch?", url: "/chat/conv1", tag: "dm:conv1", personId: "a" };
const push = (data) => ({ data: { json: () => (typeof data === "string" ? JSON.parse(data) : data) } });

// Value: protects=a push becomes one replaceable notification per thread, and is skipped for someone looking at Huddle Cafe; fails_when=notifications stack, lose their click target, or interrupt an active tab; why_new=the worker is new; seam=fake ServiceWorkerGlobalScope; no_claim=OS rendering
test("a push shows one notification per thread unless a Huddle Cafe tab has focus", async () => {
  const away = worker({ windows: [tab()] });
  await away.fire("push", push(payload));
  assert.equal(away.shown.length, 1);
  assert.equal(away.shown[0].title, "Alex");
  assert.equal(away.shown[0].body, "lunch?");
  assert.equal(away.shown[0].tag, "dm:conv1");
  assert.equal(away.shown[0].renotify, true);
  assert.deepEqual({ ...away.shown[0].data }, { url: "/chat/conv1", personId: "a" });

  const looking = worker({ windows: [tab({ focused: true, visibilityState: "visible" })] });
  await looking.fire("push", push(payload));
  assert.equal(looking.shown.length, 0);

  const garbled = worker();
  await garbled.fire("push", push("not json"));
  assert.equal(garbled.shown.length, 1, "the browser expects a notification for every push");
  assert.equal(garbled.shown[0].title, "Huddle Cafe");
});

// Value: protects=a test notification is visible even while the person is looking at Huddle Cafe, or the test button proves nothing; fails_when=the focus check swallows the one push the person asked to see; why_new=test button is new; seam=fake clients; no_claim=OS rendering
test("a test push shows even when a Huddle Cafe tab has focus", async () => {
  const looking = worker({ windows: [tab({ focused: true, visibilityState: "visible" })] });
  await looking.fire("push", push({ ...payload, tag: "huddlecafe-test", test: true }));
  assert.equal(looking.shown.length, 1);
  assert.equal(looking.shown[0].tag, "huddlecafe-test");
});

// Value: protects=clicking a notification opens the thread inside an open tab rather than navigating it, keeping a call alive; fails_when=the click reloads a tab in a call or does nothing; why_new=the worker is new; seam=fake clients; no_claim=browser focus rules
test("clicking a notification opens the thread in an open tab, or a new window when there is none", async () => {
  const background = tab();
  const visible = tab({ visibilityState: "visible" });
  const elsewhere = tab({ url: "https://example.com/" });
  const open = worker({ windows: [elsewhere, background, visible] });
  let closed = false;
  await open.fire("notificationclick", { notification: { data: { url: "/chat/conv1", personId: "a" }, close: () => { closed = true; } } });
  assert.equal(closed, true);
  assert.equal(visible.focusedCalls, 1, "the visible Huddle Cafe tab is preferred");
  // Objects made inside the worker's context have its prototypes; compare values.
  assert.deepEqual(JSON.parse(JSON.stringify(visible.messages)), [{ type: "dropin:open-dm", personId: "a", url: "/chat/conv1" }], "the click names the thread's workspace by its URL, so an open tab opens the right workspace's thread");
  assert.deepEqual(background.messages, []);
  assert.deepEqual(elsewhere.messages, []);
  assert.deepEqual(open.opened, []);

  const none = worker({ windows: [elsewhere] });
  await none.fire("notificationclick", { notification: { data: { url: "/chat/conv1", personId: "a" }, close: () => {} } });
  assert.deepEqual([...none.opened], ["/chat/conv1"]);
});

// Value: protects=a rotated subscription reaches the server without waiting for a page load; fails_when=pushes silently stop after the push service rotates; why_new=the worker is new; seam=fake pushManager and fetch; no_claim=which browsers fire the event
test("a rotated subscription is re-sent to the server with the endpoint it replaces", async () => {
  const sw = worker();
  const key = new Uint8Array([1, 2, 3]);
  await sw.fire("pushsubscriptionchange", { oldSubscription: { endpoint: "https://fcm.googleapis.com/fcm/send/old", options: { applicationServerKey: key } } });
  assert.equal(sw.fetched.length, 1);
  const [request] = sw.fetched;
  assert.equal(request.url, "/api/push/subscription");
  assert.equal(request.method, "POST");
  assert.equal(request.credentials, "same-origin");
  assert.deepEqual(JSON.parse(request.body), {
    subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/new", keys: { p256dh: "p", auth: "a" } },
    replaces: "https://fcm.googleapis.com/fcm/send/old",
  });
});

// Value: protects=a notification click always leads somewhere; fails_when=the only open tab is the login page or focus is refused and the click does nothing; why_new=found in review; seam=fake clients; no_claim=OS focus policy
test("a click opens a window when no app tab can take it, or when focusing fails", async () => {
  const login = tab({ url: `${ORIGIN}/login`, visibilityState: "visible" });
  const onlyLogin = worker({ windows: [login] });
  await onlyLogin.fire("notificationclick", { notification: { data: { url: "/chat/conv1", personId: "a" }, close: () => {} } });
  assert.deepEqual([...onlyLogin.opened], ["/chat/conv1"]);
  assert.deepEqual(login.messages, [], "the login page has nobody listening");

  const stubborn = tab({ visibilityState: "visible", focus: async () => { throw new Error("not allowed"); } });
  const refused = worker({ windows: [stubborn] });
  await refused.fire("notificationclick", { notification: { data: { url: "/chat/conv1", personId: "a" }, close: () => {} } });
  assert.deepEqual([...refused.opened], ["/chat/conv1"]);
});

// Value: protects=an image opened in its own tab is not mistaken for Huddle Cafe; fails_when=a focused image tab suppresses pushes or swallows a click; why_new=found in review; seam=fake clients; no_claim=none
test("a tab showing a chat image is not an app tab", async () => {
  const image = tab({ url: `${ORIGIN}/api/chat/images/abc123xyz0`, focused: true, visibilityState: "visible" });
  const sw = worker({ windows: [image] });
  await sw.fire("push", push(payload));
  assert.equal(sw.shown.length, 1, "looking at a picture is not looking at the chat");
  await sw.fire("notificationclick", { notification: { data: { url: "/chat/conv1", personId: "a" }, close: () => {} } });
  assert.deepEqual(image.messages, []);
  assert.deepEqual([...sw.opened], ["/chat/conv1"]);
});

// Value: protects=only pages of the app shell count as Huddle Cafe tabs; fails_when=an icon, manifest or other static file in a tab suppresses pushes or swallows clicks; why_new=found in review; seam=fake clients; no_claim=none
test("only app pages count: static files in a tab neither suppress nor catch", async () => {
  for (const address of ["/icon-192.png", "/manifest.webmanifest", "/sw.js", "/favicon.ico"]) {
    const asset = tab({ url: `${ORIGIN}${address}`, focused: true, visibilityState: "visible" });
    const sw = worker({ windows: [asset] });
    await sw.fire("push", push(payload));
    assert.equal(sw.shown.length, 1, address);
    await sw.fire("notificationclick", { notification: { data: { url: "/chat/conv1", personId: "a" }, close: () => {} } });
    assert.deepEqual(asset.messages, [], address);
    assert.deepEqual([...sw.opened], ["/chat/conv1"], address);
  }
  for (const address of ["/", "/workspace/team", "/workspace/team/office/x", "/chat/conv1"]) {
    const page = tab({ url: `${ORIGIN}${address}`, visibilityState: "visible" });
    const sw = worker({ windows: [page] });
    await sw.fire("notificationclick", { notification: { data: { url: "/chat/conv1", personId: "a" }, close: () => {} } });
    assert.equal(page.messages.length, 1, address);
  }
});

// Value: protects=a refused rotation is reported, not taken as saved; fails_when=a 503 during a restart is swallowed silently; why_new=found in review; seam=fake fetch; no_claim=retry (the next app load re-saves)
test("a rotation the server refuses fails the event instead of passing silently", async () => {
  const sw = worker({ fetchOk: false });
  await assert.rejects(sw.fire("pushsubscriptionchange", { oldSubscription: { endpoint: "https://fcm.googleapis.com/fcm/send/old", options: { applicationServerKey: new Uint8Array([1]) } } }), /503/);
});

