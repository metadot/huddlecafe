/**
 * Huddle Cafe's service worker. It does notifications and nothing else: no caching,
 * no offline pages, so a deploy is never hidden behind a stale copy.
 *
 * The server only pushes to someone who is not at a Huddle Cafe tab (see
 * src/lib/push/policy.ts), and a click opens the thread inside a tab that is
 * already open, which routes there client-side instead of reloading it.
 */

const OPEN_DM = "dropin:open-dm";

// A tab is part of the signed-in app only on a page of the app shell, which is
// where PushNotifications listens for OPEN_DM. Anything else (sign-in, an
// image or icon opened on its own) neither suppresses a push nor takes a
// click.
const APP_PAGE = /^\/($|workspace(\/|$)|chat(\/|$))/;
function isAppTab(client) {
  const address = new URL(client.url);
  return address.origin === self.location.origin && APP_PAGE.test(address.pathname);
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let data = null;
    try {
      data = event.data ? event.data.json() : null;
    } catch {
      // Not ours, or garbled in transit. The browser still expects a notification.
    }

    // Someone looking at Huddle Cafe right now already heard the in-app cue. A
    // test notification is the exception: the person asked to see one, so
    // looking at Huddle Cafe must not swallow the proof.
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (!(data && data.test) && windows.some((client) => isAppTab(client) && client.focused && client.visibilityState === "visible")) return;

    if (!data || typeof data.title !== "string") {
      await self.registration.showNotification("Huddle Cafe", { body: "You have a new message.", tag: "huddlecafe", data: { url: "/" } });
      return;
    }
    await self.registration.showNotification(data.title, {
      body: data.body,
      tag: data.tag,
      // A second message in the same thread replaces the first; say so again.
      renotify: Boolean(data.tag),
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: data.url, personId: data.personId },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { url = "/", personId } = event.notification.data || {};
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const app = windows.filter(isAppTab);
    const tab = app.find((client) => client.focused) || app.find((client) => client.visibilityState === "visible") || app[0];
    if (tab && personId) {
      try {
        await tab.focus();
        tab.postMessage({ type: OPEN_DM, personId, url });
        return;
      } catch {
        // The browser would not hand focus to that tab; a new window still works.
      }
    }
    await self.clients.openWindow(url);
  })());
});

// Push services occasionally rotate a subscription. Re-subscribe with the same
// key and tell the server, carrying the session cookie, so pushes keep coming
// without waiting for the next time a tab is opened.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    const old = event.oldSubscription;
    const key = old && old.options && old.options.applicationServerKey;
    const next = event.newSubscription
      || (key ? await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }) : null);
    if (!next) return;
    const response = await fetch("/api/push/subscription", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ subscription: next.toJSON(), replaces: old ? old.endpoint : undefined }),
    });
    // Surfaced, not swallowed. There is no retry here: the next time a Huddle Cafe
    // tab loads, it re-saves whatever subscription the browser now holds.
    if (!response.ok) throw new Error(`Saving the renewed push subscription failed (${response.status})`);
  })());
});
