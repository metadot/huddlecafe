/**
 * The rules for web push, kept free of I/O so they can be tested directly.
 *
 * Push is the third layer of chat feedback. A sound reaches someone with the
 * tab focused, the title badge reaches someone with the tab open, and a push
 * reaches someone who has walked away: no Huddle Cafe tab at all, or one that has
 * gone quiet long enough to read as Away. Someone actively at a tab already
 * has the first two, so they get no push on top.
 */

import { PRESENCE_TIMEOUT_MS, type PresenceStatus } from "@/lib/presence";

/**
 * Whether a person should get a push, from the presence row their tabs last
 * wrote. No row means they have never had a tab open, so they are away.
 *
 * Do not disturb wins even after the tab closed: the preference lives in the
 * browser and comes back with it, so the last status reported is still what
 * they asked for.
 *
 * `autoAway` covers a call: it keeps someone shown as Online, but a call in a
 * hidden tab polls nothing (no sound, no title badge), so whether anyone is
 * at the keyboard still decides.
 */
export function wantsPush(
  presence: { status: PresenceStatus; lastSeenAt: Date; autoAway?: boolean; statusUntil?: Date | null } | undefined,
  now = Date.now()
): boolean {
  if (!presence) return true;
  // A timed Do not disturb ends on its own; once it has, it no longer counts,
  // even when the tab that chose it closed before it could say so.
  const dndLapsed = !!presence.statusUntil && presence.statusUntil.getTime() <= now;
  if (presence.status === "dnd" && !dndLapsed) return false;
  const tabOpen = now - presence.lastSeenAt.getTime() <= PRESENCE_TIMEOUT_MS;
  // "idle" is Away, chosen or automatic: the tab is open but nobody is at it.
  return !tabOpen || presence.status === "idle" || presence.autoAway === true;
}

// The server POSTs to whatever endpoint a browser hands it, so a forged
// subscription would otherwise turn every DM into a request to any URL the
// sender likes (an internal service, a metadata address). Only the push
// services real browsers use are accepted.
const PUSH_SERVICE_HOSTS = [
  "fcm.googleapis.com", // Chrome (older), Brave, Opera, Samsung Internet
  "google.com", // Chrome (jmt17.google.com and friends), on /fcm/ paths only
  "push.services.mozilla.com", // Firefox (updates.push.services.mozilla.com)
  "notify.windows.com", // Edge on Windows (*.notify.windows.com)
  "push.apple.com", // Safari (web.push.apple.com)
];

export function isPushEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!PUSH_SERVICE_HOSTS.some((service) => host === service || host.endsWith(`.${service}`))) return false;
  // google.com is every Google product. Chrome's push hosts there change
  // (jmt17 today), but they all speak FCM under /fcm/, so hold them to it.
  const google = host === "google.com" || host.endsWith(".google.com");
  return !google || url.pathname.startsWith("/fcm/");
}

/**
 * What the service worker turns into a notification. `personId` lets a click
 * open the thread in the chat panel of a tab that is already open, so a call
 * in that tab is not navigated away; `url` is for when no tab is open.
 */
export type PushPayload = { title: string; body: string; url: string; tag: string; personId: string; test?: boolean };

/**
 * The payload behind **Your settings → Notifications → Send test
 * notification**. `test` tells the service worker to show it even while a
 * Huddle Cafe tab has focus: a test the person cannot see proves nothing. It is
 * not a message, so it carries no person to open.
 */
export function testNotificationPayload(): PushPayload {
  return {
    title: "Huddle Cafe",
    body: "Test notification. If you can see this, message notifications work on this browser.",
    url: "/",
    tag: "huddlecafe-test",
    personId: "",
    test: true,
  };
}

/** Long enough to read on a lock screen, short enough to stay well under 4 KB. */
const BODY_LIMIT = 180;

export function directMessagePayload(message: {
  conversationId: string;
  senderId: string;
  senderName: string;
  content: string;
  /** The thread's workspace slug; absent on a pre-scoping thread, whose old link still works. */
  workspaceSlug?: string | null;
}): PushPayload {
  // A message can be only pictures; say so rather than show an empty line.
  const text = message.content.replace(/\s+/g, " ").trim() || "Sent an image";
  // Counted in characters, not UTF-16 units, so an emoji is never cut in half.
  const characters = [...text];
  const body = characters.length > BODY_LIMIT ? `${characters.slice(0, BODY_LIMIT - 1).join("").trimEnd()}…` : text;
  return {
    title: message.senderName,
    body,
    url: message.workspaceSlug
      ? `/workspace/${encodeURIComponent(message.workspaceSlug)}/chat/${encodeURIComponent(message.conversationId)}`
      : `/chat/${encodeURIComponent(message.conversationId)}`,
    // One notification per conversation: a second message replaces the first
    // instead of stacking a column of them.
    tag: `dm:${message.conversationId}`,
    personId: message.senderId,
  };
}
