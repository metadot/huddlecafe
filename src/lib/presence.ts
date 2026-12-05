/**
 * Presence is what a colleague's dot says about them: online, away, do not
 * disturb, or offline. It is polled, like LiveKit participants, and it is
 * independent of calls: someone can be online without being in a room.
 *
 * `user_presence.status` holds what others should see, written by the open
 * tab's heartbeat. The person's own preference ("always show me as Do not
 * disturb") lives in their browser, so an idle tab can report Away without
 * losing the choice, and signing out leaves nothing behind on the server.
 */
import { REQUEST_STALE_MS } from "./poll-gate";

export const PRESENCE_STATUSES = ["online", "idle", "dnd", "invisible"] as const;
export type PresenceStatus = (typeof PRESENCE_STATUSES)[number];

/** What other people see. "invisible" and a stale heartbeat both read offline. */
export type VisiblePresence = "online" | "idle" | "dnd" | "offline";

/** A heartbeat older than this means the tab is gone, so the person is offline. */
export const PRESENCE_TIMEOUT_MS = 75_000;
/** How often an open tab refreshes its heartbeat. */
export const PRESENCE_HEARTBEAT_MS = 30_000;
/** How often the UI refetches everyone else's presence. */
export const PRESENCE_POLL_MS = 15_000;
/**
 * A presence request still in flight after this long is treated as lost
 * (the machine slept, the server restarted, the connection hung) and the
 * next poll or heartbeat starts a fresh one instead of waiting forever.
 * The shared poll gate's bound, under its presence name.
 */
export const PRESENCE_REQUEST_STALE_MS = REQUEST_STALE_MS;
/** No pointer, key or focus for this long and an "online" tab reports Away. */
export const PRESENCE_IDLE_MS = 5 * 60_000;

/** Where tabs of one browser publish their last activity, so they agree. */
export const ACTIVITY_KEY = "huddlecafe.presence.active";
/** How often a tab republishes activity. Cheap enough to do on real input. */
export const ACTIVITY_WRITE_MS = 5_000;
/**
 * Where the tab in a call says so, every heartbeat, so every tab of the
 * browser shows its person Online for the call. Kept apart from the
 * keyboard clock above, which still has to say when nobody is at the desk.
 */
export const CALL_KEY = "huddlecafe.presence.call";

export function isPresenceStatus(value: unknown): value is PresenceStatus {
  return typeof value === "string" && (PRESENCE_STATUSES as readonly string[]).includes(value);
}

/** The status to show for a stored row, or "offline" when there is none. */
export function visiblePresence(
  row: { status: PresenceStatus; lastSeenAt: Date } | undefined,
  now = Date.now()
): VisiblePresence {
  if (!row || row.status === "invisible") return "offline";
  if (now - row.lastSeenAt.getTime() > PRESENCE_TIMEOUT_MS) return "offline";
  return row.status;
}

export const PRESENCE_LABEL: Record<VisiblePresence, string> = {
  online: "Online",
  idle: "Away",
  dnd: "Do not disturb",
  offline: "Offline",
};

/**
 * How someone is, in a few words, for the spot under their name in any badge
 * (where an email used to sit): their status line if they set one, emoji
 * first, else Online, Away and so on.
 */
export function statusWords(
  status: VisiblePresence,
  line?: { text: string; emoji: string | null } | null
): string {
  return line ? `${line.emoji ? `${line.emoji} ` : ""}${line.text}` : PRESENCE_LABEL[status];
}

/** Where the browser keeps the status its person chose. */
export const PREFERENCE_KEY = "huddlecafe.presence";
/** Where the browser keeps when a chosen status ends (absent: it does not). */
export const PREFERENCE_UNTIL_KEY = "huddlecafe.presence.until";

/** How long a chosen Away, Do not disturb or Invisible lasts, in menu order. */
export const STATUS_DURATIONS: { label: string; ms: number | null }[] = [
  { label: "For 15 minutes", ms: 15 * 60_000 },
  { label: "For 1 hour", ms: 60 * 60_000 },
  { label: "For 8 hours", ms: 8 * 60 * 60_000 },
  { label: "For 24 hours", ms: 24 * 60 * 60_000 },
  { label: "For 3 days", ms: 3 * 24 * 60 * 60_000 },
  { label: "Forever", ms: null },
];

/**
 * When a timed status ends, in words: a time today, a weekday and time within
 * the week, a date beyond. Null once it has passed.
 */
export function untilLabel(
  until: number,
  now = Date.now(),
  { locale }: { locale?: string } = {}
): string | null {
  if (until <= now) return null;
  const end = new Date(until);
  const start = new Date(now);
  const time = end.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  if (end.toDateString() === start.toDateString()) return `until ${time}`;
  if (until - now < 6 * 24 * 60 * 60_000) {
    return `until ${end.toLocaleDateString(locale, { weekday: "short" })} ${time}`;
  }
  return `until ${end.toLocaleDateString(locale, { month: "short", day: "numeric" })}`;
}

/** The choices the status menu offers, in menu order. */
export const PRESENCE_CHOICES: { value: PresenceStatus; label: string; hint: string }[] = [
  { value: "online", label: "Online", hint: "Available, and away automatically when idle" },
  { value: "idle", label: "Away", hint: "Around, but not at the desk" },
  { value: "dnd", label: "Do not disturb", hint: "Here, but not to be pulled into a room" },
  { value: "invisible", label: "Invisible", hint: "Appear offline while staying signed in" },
];

/**
 * The dot colour for a status, as Tailwind classes.
 *
 * Offline is not a fourth lamp. A solid `bg-ink-3` fill carries the 5:1+
 * contrast that token is solved to for text, so at 10px it had the same
 * visual weight as the green online dot and read as a dimmed version of it
 * (in the Everforest themes `ink-3` is even a green-grey). Offline is
 * therefore hollow: only its `ink-3` outline is painted — that pair is the
 * one the theme checker already guarantees — and `PresenceDot` fills the
 * centre with the ground the dot sits on, while rows that paint straight
 * from this map (the status menu) let their own ground show through.
 */
export const PRESENCE_DOT: Record<VisiblePresence, string> = {
  online: "bg-open",
  idle: "bg-ask",
  dnd: "bg-shut",
  offline: "border-2 border-ink-3",
};
