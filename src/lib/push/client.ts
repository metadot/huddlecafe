/**
 * This browser's side of message notifications: the service worker, the
 * permission prompt, and the subscription the server pushes to.
 *
 * The browser asks for permission only from a click (Safari refuses anything
 * else, and Chrome quietly blocks sites that ask on load), so nothing here
 * prompts until `enablePush` runs from one.
 *
 * A subscription belongs to the browser, not to the account, so it is tagged
 * with the user who turned it on. Someone else signing in on the same browser
 * starts with notifications off instead of inheriting the previous person's.
 */

import { removePushSubscription, savePushSubscription } from "@/actions/push";
import { readStorageItem, removeStorageItem } from "@/lib/browser-storage";

export type PushState =
  /** No service worker or Push API, or the server has no VAPID keys. */
  | "unsupported"
  /** iPhone or iPad Safari: push needs the site on the Home Screen first. */
  | "install"
  /** The person blocked notifications; only browser settings can undo it. */
  | "denied"
  | "off"
  | "on"
  /** Asking, subscribing or unsubscribing. */
  | "working";

const OWNER_KEY = "huddlecafe.push.owner";
const ASKED_KEY = "huddlecafe.push.asked";
export const OPEN_DM_MESSAGE = "dropin:open-dm";

let state: PushState = "unsupported";
let publicKey: string | null = null;
let userId: string | null = null;
// Who and which key the last start was for. A tab outlives a sign-out and
// sign-in, and the server's key can change, so a new pair reconciles again.
let startedFor: string | null = null;
let listening = false;
let asked = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function set(next: PushState): void {
  if (next === state) return;
  state = next;
  notify();
}

export function pushState(): PushState {
  return state;
}

export function subscribeToPushState(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function supported(): boolean {
  return typeof window !== "undefined" && "serviceWorker" in navigator
    && "PushManager" in window && "Notification" in window;
}

function needsInstall(): boolean {
  // iPadOS reports itself as a Mac; touch points tell them apart.
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return ios && !window.matchMedia("(display-mode: standalone)").matches;
}

function storage(key: string): string | null | undefined {
  try {
    return readStorageItem(window.localStorage, key);
  } catch {
    return undefined;
  }
}

function store(key: string, value: string | null): void {
  try {
    if (value === null) removeStorageItem(window.localStorage, key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Without storage the owner check is skipped; the server still scopes
    // every subscription to a session.
  }
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = (base64url + "=".repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

function sameKey(subscription: PushSubscription, key: Uint8Array): boolean {
  const current = subscription.options.applicationServerKey;
  if (!current) return false;
  const bytes = new Uint8Array(current);
  return bytes.length === key.length && bytes.every((byte, index) => byte === key[index]);
}

async function registration(): Promise<ServiceWorkerRegistration> {
  // updateViaCache "none": a changed sw.js is picked up on the next load
  // instead of after the HTTP cache lets go of the old one.
  await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
  return navigator.serviceWorker.ready;
}

function idle(): PushState {
  return Notification.permission === "denied" ? "denied" : "off";
}

/**
 * Bring the state in line with what the browser actually holds. Each run is
 * for one user and key; a newer start (another account signed in, a rotated
 * key) supersedes it, and a superseded run stops at its next step rather than
 * acting for the person who has since left.
 */
let generation = 0;
async function reconcile(): Promise<void> {
  const run = ++generation;
  const owner = userId;
  const serverKey = publicKey;
  const superseded = () => run !== generation;
  if (!serverKey || !owner) return;
  const key = keyBytes(serverKey);
  const worker = await registration();
  if (superseded()) return;
  let subscription = await worker.pushManager.getSubscription();
  if (superseded()) return;

  if (subscription && Notification.permission !== "granted") {
    if (superseded()) return;
    await subscription.unsubscribe().catch(() => {});
    subscription = null;
  }
  const holder = storage(OWNER_KEY);
  if (subscription && holder !== undefined && holder !== owner) {
    // Turned on by someone else who used this browser, or left over from a
    // sign-out that could not finish. Not this person's choice to make.
    if (superseded()) return;
    await subscription.unsubscribe().catch(() => {});
    subscription = null;
  }
  if (superseded()) return;
  if (!subscription) { set(idle()); return; }

  if (!sameKey(subscription, key)) {
    // The server's keys were rotated; the old subscription can never verify.
    await subscription.unsubscribe().catch(() => {});
    if (superseded()) return;
    subscription = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    if (superseded()) return;
  }
  // Every load re-attaches the subscription to the current sign-in, so it
  // survives a session that expired and was replaced.
  if (superseded()) return;
  try {
    const saved = await savePushSubscription(subscription.toJSON() as Parameters<typeof savePushSubscription>[0]);
    if (!superseded()) set(saved.success ? "on" : "off");
  } catch {
    if (!superseded()) set(idle());
  }
}

/** Reconcile, settling a failure as "off" unless a newer run owns the state. */
function refresh(): void {
  const run = generation + 1;
  void reconcile().catch(() => { if (run === generation) set(idle()); });
}

/**
 * Register the service worker and find out where this browser stands. Safe to
 * call on every render of the app shell: it only does work when the signed-in
 * user or the server's key differs from the last call.
 */
export function startPush(options: { publicKey: string | null; userId: string }): void {
  if (typeof window === "undefined") return;
  const pair = `${options.publicKey ?? ""}|${options.userId}`;
  if (pair === startedFor) return;
  startedFor = pair;
  publicKey = options.publicKey;
  userId = options.userId;
  if (!publicKey) { set("unsupported"); return; }
  if (!supported()) { set(needsInstall() ? "install" : "unsupported"); return; }

  refresh();
  if (listening) return;
  listening = true;
  // Another tab turning notifications on or off changes this browser for
  // every tab; follow it so each account menu tells the truth.
  // A new owner other than this tab's user means another account signed in
  // elsewhere; this tab is stale until SessionWatcher reloads it, and must not
  // undo that account's choice. A cleared owner (turned off) always applies.
  window.addEventListener("storage", (event) => {
    if (event.key !== OWNER_KEY) return;
    if (event.newValue !== null && event.newValue !== userId) return;
    refresh();
  });
}

/**
 * Ask for permission and subscribe. Must be called straight from a click: the
 * permission request comes first, before anything is awaited, so the browser
 * still counts it as the person's own gesture. Returns an error to show, or
 * null when notifications are on.
 */
export async function enablePush(): Promise<string | null> {
  if (!publicKey || !userId || !supported()) return "This browser cannot show notifications from Huddle Cafe.";
  // The person's own choice supersedes any reconcile still in flight, and is
  // itself superseded if someone else signs in before it finishes.
  const run = ++generation;
  const owner = userId;
  const serverKey = publicKey;
  const superseded = () => run !== generation;
  set("working");
  asked = true;
  store(ASKED_KEY, "1");
  let permission: NotificationPermission;
  try {
    permission = await Notification.requestPermission();
  } catch {
    permission = Notification.permission;
  }
  if (superseded()) return null;
  if (permission !== "granted") {
    set(idle());
    return permission === "denied" ? "Notifications are blocked. Allow them for this site in your browser settings." : null;
  }

  let subscription: PushSubscription | null = null;
  try {
    const worker = await registration();
    if (superseded()) return null;
    // A subscription made with a rotated key blocks a new one until it goes.
    const key = keyBytes(serverKey);
    const existing = await worker.pushManager.getSubscription();
    if (superseded()) return null;
    if (existing && !sameKey(existing, key)) {
      await existing.unsubscribe().catch(() => {});
      if (superseded()) return null;
    }
    subscription = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    if (superseded()) throw new Error("superseded");
    const saved = await savePushSubscription(subscription.toJSON() as Parameters<typeof savePushSubscription>[0]);
    if (superseded()) throw new Error("superseded");
    if (!saved.success) throw new Error(saved.error);
    store(OWNER_KEY, owner);
    set("on");
    return null;
  } catch (error) {
    // Superseded: leave the subscription alone. The browser hands the same one
    // to a newer enable, and an untagged, unsaved one is dropped on next load.
    if (superseded()) return null;
    await subscription?.unsubscribe().catch(() => {});
    if (superseded()) return null;
    set(idle());
    return enableFailure(error);
  }
}

/**
 * Why turning notifications on failed, in words the person can act on. A
 * refused push-service registration ("Registration failed - push service
 * error") is usually a browser setting, not a broken server: Brave ships
 * with Google's push service off, which makes `subscribe()` fail with
 * exactly that error until the person turns it on.
 */
async function enableFailure(error: unknown): Promise<string> {
  const raw = error instanceof Error && error.message ? error.message : "";
  if (/push service/i.test(raw)) {
    try {
      const brave = (navigator as { brave?: { isBrave?: () => Promise<boolean> } }).brave;
      if (brave?.isBrave && (await brave.isBrave())) {
        return "Brave blocked the push service. Turn on “Use Google services for push messaging” in Brave's privacy settings (brave://settings/privacy), then try again.";
      }
    } catch {
      // Detection is best-effort; the generic words below still help.
    }
    return "Your browser could not register with its push service. Check that notifications are allowed for this site in your browser settings, then try again.";
  }
  return raw || "Notifications could not be turned on. Please try again.";
}

/** Stop notifications to this browser, here and on the server. */
export async function disablePush(): Promise<string | null> {
  if (!supported()) return null;
  const run = ++generation;
  set("working");
  try {
    const worker = await navigator.serviceWorker.getRegistration("/");
    const subscription = await worker?.pushManager.getSubscription();
    if (run !== generation) return null;
    if (subscription) {
      const removed = await removePushSubscription(subscription.endpoint);
      if (run !== generation) return null;
      // Still on the server, so still pushed to: keep it, and say so.
      if (!removed.success) throw new Error(removed.error);
      // The server has forgotten it, so nothing can arrive whatever the
      // browser says; an untagged leftover is dropped on the next load.
      await subscription.unsubscribe().catch(() => {});
    }
    if (run !== generation) return null;
    store(OWNER_KEY, null);
    // Turning off is finished either way; only the state belongs to a newer run.
    if (run === generation) set(idle());
    return null;
  } catch {
    if (run !== generation) return null;
    set("on");
    return "Notifications could not be turned off. Please try again.";
  }
}

/**
 * Before signing out: the server forgets the subscription with the session,
 * but the browser would keep it, and the next person to sign in here would be
 * offered nothing while still holding it. Best effort, and quick.
 */
export async function releasePush(): Promise<void> {
  if (!supported() || state !== "on") return;
  await disablePush();
}

/**
 * Whether the one-time invitation in the messages list has been answered. A
 * browser that refuses storage is never asked twice in one page either.
 */
export function pushPromptDismissed(): boolean {
  return asked || storage(ASKED_KEY) === "1";
}

export function dismissPushPrompt(): void {
  asked = true;
  store(ASKED_KEY, "1");
  notify();
}
