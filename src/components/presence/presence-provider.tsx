"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { getVisiblePresence, reportPresence, setStatusLine as saveStatusLine, type VisibleStatusLine } from "@/actions/presence";
import type { ChatResult } from "@/actions/messages";
import type { StatusLine } from "@/lib/status-line";
import { setChatSoundsDoNotDisturb } from "@/lib/audio/chat-sounds";
import { readStorageItem, removeStorageItem } from "@/lib/browser-storage";
import { createPollGate } from "@/lib/poll-gate";
import {
  ACTIVITY_KEY,
  ACTIVITY_WRITE_MS,
  CALL_KEY,
  isPresenceStatus,
  PRESENCE_HEARTBEAT_MS,
  PRESENCE_IDLE_MS,
  PRESENCE_POLL_MS,
  PRESENCE_REQUEST_STALE_MS,
  PRESENCE_TIMEOUT_MS,
  PREFERENCE_KEY,
  PREFERENCE_UNTIL_KEY,
  type PresenceStatus,
  type VisiblePresence,
} from "@/lib/presence";

interface PresenceContextValue {
  /** The room a colleague is sitting in, when they are in one. */
  callOf: (userId: string) => string | null;
  /** Reported by whoever is polling room occupancy for a workspace. */
  reportInCall: (byUser: Record<string, string>) => void;
  /**
   * Whether this tab is connected to a call. Talking and listening is being
   * here, so a call keeps an Online person from drifting to Away.
   */
  reportConnected: (connected: boolean) => void;
  /** What this person chose to appear as. */
  preference: PresenceStatus;
  /** When that choice ends and reverts to Online, or null when it does not. */
  preferenceUntil: number | null;
  /** What they currently appear as, including automatic Away. */
  self: VisiblePresence;
  /** Choose a status, for `durationMs` or (null) until changed. Online never ends. */
  setPreference: (status: PresenceStatus, durationMs?: number | null) => void;
  /** Visible status by user id; absent means offline. */
  statuses: Record<string, VisiblePresence>;
  statusOf: (userId: string) => VisiblePresence;
  /** Whether the first presence poll has answered: before it, everyone reads offline. */
  loaded: boolean;
  /** Someone's live status line ("At lunch"), whatever their presence. */
  lineOf: (userId: string) => VisibleStatusLine | null;
  /** Set (or, with null, clear) your own status line. */
  setStatusLine: (line: StatusLine | null) => Promise<ChatResult<StatusLine | null>>;
}

const PresenceContext = createContext<PresenceContextValue | null>(null);

/** Presence for colleagues. Safe to call outside the provider (all offline). */
export function usePresence(): PresenceContextValue {
  return (
    useContext(PresenceContext) ?? {
      preference: "online",
      preferenceUntil: null,
      self: "offline",
      setPreference: () => {},
      statuses: {},
      statusOf: () => "offline",
      loaded: false,
      lineOf: () => null,
      setStatusLine: async () => ({ success: false, code: "UNAVAILABLE", error: "Presence is not available here." }),
      callOf: () => null,
      reportInCall: () => {},
      reportConnected: () => {},
    }
  );
}

// Tabs coordinate over two channels because neither is always available:
// localStorage survives a reload but a private window may refuse it, and
// BroadcastChannel needs no storage permission but only reaches live tabs.
let broadcastActivity = 0;
let broadcastCall = 0;

/** The newest timestamp under `key` in this browser, from storage or the channel. */
function sharedTimestamp(key: string, own: number, broadcast: number): number {
  if (typeof window === "undefined") return Math.max(own, broadcast);
  let stored = 0;
  try {
    const saved = Number(readStorageItem(window.localStorage, key));
    if (Number.isFinite(saved)) stored = saved;
  } catch {
    // A browser that refuses storage still has the channel below.
  }
  return Math.max(own, stored, broadcast);
}

/** The most recent activity any tab of this browser has seen. */
function sharedLastActive(own = 0): number {
  return sharedTimestamp(ACTIVITY_KEY, own, broadcastActivity);
}

/** When a tab of this browser last said it was in a call. */
function sharedCallSeen(): number {
  return sharedTimestamp(CALL_KEY, 0, broadcastCall);
}

type Preference = { status: PresenceStatus; until: number | null };
const ONLINE: Preference = { status: "online", until: null };

/**
 * The choice this browser keeps, and when it ends. One that ended while no
 * tab was open reads as Online rather than coming back.
 */
function storedPreference(now = Date.now()): Preference {
  if (typeof window === "undefined") return ONLINE;
  try {
    const saved = readStorageItem(window.localStorage, PREFERENCE_KEY);
    if (!isPresenceStatus(saved) || saved === "online") return ONLINE;
    const rawUntil = readStorageItem(window.localStorage, PREFERENCE_UNTIL_KEY);
    const until = rawUntil === null ? null : Number(rawUntil);
    if (until !== null && (!Number.isFinite(until) || until <= now)) return ONLINE;
    return { status: saved, until };
  } catch {
    // A browser that refuses storage still gets a working provider.
    return ONLINE;
  }
}

/**
 * Whether storage still holds exactly this choice and end, as written, so
 * an ending choice is this tab's to clear. A browser that refuses storage
 * has nothing shared to protect.
 */
function storedChoiceIs(status: PresenceStatus, until: number | null): boolean {
  try {
    const saved = readStorageItem(window.localStorage, PREFERENCE_KEY);
    const rawUntil = readStorageItem(window.localStorage, PREFERENCE_UNTIL_KEY);
    if (saved === null) return true;
    return saved === status && (rawUntil === null ? null : Number(rawUntil)) === until;
  } catch {
    return true;
  }
}

/** Keep a choice for the next load and the other tabs. Never throws. */
function storePreference({ status, until }: Preference) {
  try {
    // The end first, so a tab woken by the status change reads the new end.
    if (until === null) removeStorageItem(window.localStorage, PREFERENCE_UNTIL_KEY);
    else window.localStorage.setItem(PREFERENCE_UNTIL_KEY, String(until));
    window.localStorage.setItem(PREFERENCE_KEY, status);
  } catch {
    // The channel still carries it to the other live tabs.
  }
}

/** The longest a single timer waits; a longer status re-arms it. */
const MAX_TIMER_MS = 24 * 60 * 60_000;

export function PresenceProvider({ userId, children }: { userId: string; children: ReactNode }) {
  // The server is told what others should see; the preference behind it stays
  // in this browser, so an idle tab can report Away without discarding it.
  // The saved choice is read during the first client render. It is never part
  // of the server output (only the status menu shows it), so reading it here
  // cannot mismatch hydration.
  // One read of storage for both: two could fall either side of the end and
  // pair the status with no end at all (Do not disturb Forever).
  const [stored] = useState(storedPreference);
  const [preference, setPreferenceState] = useState<PresenceStatus>(stored.status);
  const [preferenceUntil, setPreferenceUntil] = useState<number | null>(stored.until);
  const [self, setSelf] = useState<VisiblePresence>("offline");
  const [statuses, setStatuses] = useState<Record<string, VisiblePresence>>({});
  const [lines, setLines] = useState<Record<string, VisibleStatusLine>>({});
  const [loaded, setLoaded] = useState(false);
  // "Online" is a weaker answer than "in the Lobby" when the person is in the
  // Lobby. Occupancy is polled per workspace by the room list, which hands it
  // here so every face in the app can show it.
  const [inCall, setInCall] = useState<Record<string, string>>({});
  const preferenceRef = useRef<PresenceStatus>("online");
  const untilRef = useRef<number | null>(null);
  // Bumped on every save of your own line, with what was saved, so a poll
  // that left before the save cannot bring the old line back when it lands.
  const lineEpoch = useRef(0);
  const ownLine = useRef<VisibleStatusLine | null>(null);
  const lastActive = useRef(0);
  const alive = useRef(true);
  const beating = useRef(false);
  const beatingSince = useRef(0);
  const beatToken = useRef(0);
  const queued = useRef(false);
  const channel = useRef<BroadcastChannel | null>(null);
  const connected = useRef(false);

  /**
   * Record activity in this browser's shared clock. Throttled: real input
   * fires this far more often than presence cares.
   */
  const markActive = useCallback(() => {
    const now = Date.now();
    if (now - lastActive.current < ACTIVITY_WRITE_MS) return;
    lastActive.current = now;
    try {
      window.localStorage.setItem(ACTIVITY_KEY, String(now));
    } catch {
      // The channel below still carries this to the other live tabs.
    }
    channel.current?.postMessage({ activity: now });
  }, []);

  /** Tell every tab of this browser that this one is in a call. */
  const markInCall = useCallback(() => {
    const now = Date.now();
    try {
      window.localStorage.setItem(CALL_KEY, String(now));
    } catch {
      // The channel below still carries this to the other live tabs.
    }
    channel.current?.postMessage({ call: now });
  }, []);

  useEffect(() => { preferenceRef.current = preference; }, [preference]);
  useEffect(() => { untilRef.current = preferenceUntil; }, [preferenceUntil]);

  // The heartbeat, for timers armed before it is defined below.
  const beatRef = useRef<() => Promise<void>>(async () => {});
  const expiryTimer = useRef<number | null>(null);

  /**
   * End a timed choice on time while the tab is awake. A wait longer than a
   * timer can hold is capped and re-armed from its own callback, so a 3-day
   * status does not fall back on the heartbeat after the first day. The
   * heartbeat still catches one a sleeping machine missed.
   */
  const armExpiry = useCallback(function arm(until: number | null) {
    if (expiryTimer.current !== null) {
      window.clearTimeout(expiryTimer.current);
      expiryTimer.current = null;
    }
    if (until === null) return;
    const wait = Math.min(Math.max(until - Date.now(), 0), MAX_TIMER_MS);
    expiryTimer.current = window.setTimeout(() => {
      expiryTimer.current = null;
      if (untilRef.current !== until) return; // replaced since
      if (Date.now() >= until) void beatRef.current();
      else arm(until);
    }, wait);
  }, []);

  /** Make `next` this tab's choice: refs at once, state for the next render. */
  const adopt = useCallback((next: Preference) => {
    preferenceRef.current = next.status;
    untilRef.current = next.until;
    setPreferenceState(next.status);
    setPreferenceUntil(next.until);
    armExpiry(next.until);
  }, [armExpiry]);
  // Do not disturb means no arrival cues, the way it does on a phone.
  useEffect(() => { setChatSoundsDoNotDisturb(preference === "dnd"); }, [preference]);

  const beat = useCallback(async function publish(): Promise<void> {
    if (!alive.current) return;
    // A timed choice that has run out goes back to Online here as well as on
    // its timer, which a sleeping laptop or a throttled tab can miss. Before
    // the in-flight check: the change is local and due now; only the server
    // write waits for its turn (it is queued below).
    if (untilRef.current !== null && Date.now() >= untilRef.current) {
      // Only this tab's own choice ends here. Another tab may already have
      // stored a newer one this tab has not heard of yet: take that instead
      // of writing Online over it.
      if (storedChoiceIs(preferenceRef.current, untilRef.current)) {
        adopt(ONLINE);
        storePreference(ONLINE);
        channel.current?.postMessage({ preference: "online", until: null });
      } else {
        adopt(storedPreference());
      }
    }
    // A status chosen while a heartbeat is in flight must not be dropped: the
    // request already on the wire carries the old one, so queue a re-send.
    // But a heartbeat that never settles (the machine slept, the server
    // restarted, the connection hung) must not silence every later one: past
    // the stale bound a new beat takes over, and the token stops the lost
    // request's late answer overwriting the new one's result.
    if (beating.current && Date.now() - beatingSince.current < PRESENCE_REQUEST_STALE_MS) {
      queued.current = true;
      return;
    }
    const token = ++beatToken.current;
    const chosen = preferenceRef.current;
    // In a call people talk and watch rather than type, or work in another
    // app while they listen, so a call keeps them shown as Online. It is
    // shared with every tab of this browser, because they all write one row
    // and a tab that never heard of the call would report Away on its own
    // heartbeat.
    if (connected.current) markInCall();
    const inCall = connected.current || Date.now() - sharedCallSeen() < PRESENCE_TIMEOUT_MS;
    // Only "online" drifts to Away on its own: an explicit Away, Do not
    // disturb or Invisible is a decision, not a guess about the keyboard.
    // Every tab of this browser writes the same presence row, so they read one
    // shared idle clock. Otherwise a background tab reports Away on its
    // heartbeat and the active one reports Online on the next, and colleagues
    // watch the dot flap every thirty seconds.
    const idleFor = Date.now() - sharedLastActive(lastActive.current);
    // Nobody at the keyboard, call or no call. The server still needs this:
    // push is for someone who is not looking at Huddle Cafe, and a call in a
    // hidden tab polls nothing, so it plays no sound and badges no title.
    const autoAway = chosen === "online" && idleFor > PRESENCE_IDLE_MS;
    const reported: PresenceStatus = autoAway && !inCall ? "idle" : chosen;
    beating.current = true;
    beatingSince.current = Date.now();
    try {
      // The end belongs to the chosen status: an automatic Away has none.
      const result = await reportPresence(reported, autoAway, reported === chosen ? untilRef.current : null);
      if (!alive.current || token !== beatToken.current) return;
      setSelf(result.success ? (reported === "invisible" ? "offline" : reported) : "offline");
    } catch {
      if (alive.current && token === beatToken.current) setSelf("offline");
    } finally {
      if (token === beatToken.current) {
        beating.current = false;
        if (queued.current) { queued.current = false; void publish(); }
      } else if (alive.current) {
        // This beat was superseded while in flight (see the takeover
        // above), so its write may have reached the server after the
        // newer one. Say the current status again now rather than leave
        // the stale write standing until the next scheduled heartbeat.
        void publish();
      }
    }
  }, [adopt, markInCall]);

  const setPreference = useCallback(
    (status: PresenceStatus, durationMs: number | null = null) => {
      const now = Date.now();
      const next: Preference = {
        status,
        until: status === "online" || !durationMs ? null : now + durationMs,
      };
      adopt(next);
      lastActive.current = now;
      storePreference(next);
      try {
        window.localStorage.setItem(ACTIVITY_KEY, String(now));
      } catch {
        // The channel below still carries this to the other live tabs.
      }
      channel.current?.postMessage({ activity: now, preference: next.status, until: next.until });
      void beat();
    },
    [adopt, beat]
  );

  useEffect(() => { beatRef.current = beat; }, [beat]);
  // A choice read from storage on load ends on time too.
  useEffect(() => {
    armExpiry(untilRef.current);
    return () => armExpiry(null);
  }, [armExpiry]);

  // One browser, one preference: a second tab must not keep republishing the
  // status this one just replaced, or colleagues watch the dot flap. The
  // other tab writes the end and the status as two storage events; adopting
  // on the first could pair the old status with the new end, so both are
  // read together on the next task.
  useEffect(() => {
    let pending = false;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PREFERENCE_KEY && event.key !== PREFERENCE_UNTIL_KEY) return;
      if (pending) return;
      pending = true;
      window.setTimeout(() => {
        pending = false;
        const next = storedPreference();
        if (next.status === preferenceRef.current && next.until === untilRef.current) return;
        adopt(next);
        void beat();
      }, 0);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [adopt, beat]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const open = new BroadcastChannel(ACTIVITY_KEY);
    open.onmessage = (event: MessageEvent<{ activity?: number; call?: number; preference?: string; until?: number | null }>) => {
      const seen = Number(event.data?.activity);
      if (Number.isFinite(seen)) broadcastActivity = Math.max(broadcastActivity, seen);
      const call = Number(event.data?.call);
      if (Number.isFinite(call)) broadcastCall = Math.max(broadcastCall, call);
      const chosen = event.data?.preference;
      if (isPresenceStatus(chosen)) {
        const rawUntil = event.data?.until;
        const until = typeof rawUntil === "number" && Number.isFinite(rawUntil) ? rawUntil : null;
        if (chosen !== preferenceRef.current || until !== untilRef.current) {
          adopt({ status: chosen, until: chosen === "online" ? null : until });
          void beat();
        }
      }
    };
    channel.current = open;
    return () => { channel.current = null; open.close(); };
  }, [adopt, beat]);

  useEffect(() => {
    alive.current = true;
    lastActive.current = 0;
    const activity = markActive;
    for (const event of ["pointerdown", "keydown", "focus", "scroll"] as const) {
      window.addEventListener(event, activity, { passive: true });
    }
    activity();
    void beat();
    const timer = window.setInterval(() => void beat(), PRESENCE_HEARTBEAT_MS);
    const resume = () => { if (document.visibilityState === "visible") { activity(); void beat(); } };
    document.addEventListener("visibilitychange", resume);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
      for (const event of ["pointerdown", "keydown", "focus", "scroll"] as const) {
        window.removeEventListener(event, activity);
      }
    };
  }, [beat, markActive]);

  useEffect(() => {
    let cancelled = false;
    // A poll that never settles (the machine slept, the server restarted,
    // the connection hung) must not wedge every later poll behind it: the
    // dots would keep their last known colours until a reload. The gate
    // starts a fresh poll past the stale bound, and drops the lost
    // request's late answer instead of letting it repaint old dots.
    const gate = createPollGate();
    const load = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      const token = gate.begin();
      if (token === null) return;
      const epoch = lineEpoch.current;
      try {
        const result = await getVisiblePresence();
        if (!cancelled && gate.isCurrent(token) && result.success) {
          setStatuses(result.data.statuses);
          setLoaded(true);
          const next = { ...result.data.lines };
          if (epoch !== lineEpoch.current) {
            if (ownLine.current) next[userId] = ownLine.current;
            else delete next[userId];
          }
          setLines(next);
        }
      } catch {
        // Presence is decoration: a failed poll keeps the last known dots.
      } finally {
        gate.end(token);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), PRESENCE_POLL_MS);
    const resume = () => { void load(); };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [userId]);

  const reportInCall = useCallback((byUser: Record<string, string>) => {
    setInCall((previous) => {
      const keys = Object.keys(byUser);
      const same = keys.length === Object.keys(previous).length
        && keys.every((id) => previous[id] === byUser[id]);
      return same ? previous : byUser;
    });
  }, []);
  const callOf = useCallback((id: string) => inCall[id] ?? null, [inCall]);
  const reportConnected = useCallback((next: boolean) => {
    if (connected.current === next) return;
    connected.current = next;
    if (next) markInCall();
  }, [markInCall]);

  const statusOf = useCallback(
    (id: string): VisiblePresence => (id === userId ? self : statuses[id] ?? "offline"),
    [self, statuses, userId]
  );
  /**
   * A line past its end is gone here and now, not when the next read
   * succeeds: `lineTick` re-renders at the soonest end, and `lineOf` checks
   * the clock, so a line clears on time even while presence cannot be read.
   */
  const [lineTick, setLineTick] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const next = Math.min(...Object.values(lines).map((line) => line.expiresAt ?? Infinity).filter((at) => at > now));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setLineTick((tick) => tick + 1), Math.min(next - now, MAX_TIMER_MS) + 50);
    return () => window.clearTimeout(timer);
  }, [lines, lineTick]);
  const lineOf = useCallback((id: string) => {
    const line = lines[id];
    if (!line || (line.expiresAt !== null && line.expiresAt <= Date.now())) return null;
    return line;
    // lineTick: a new lineOf at each end, so memoized readers ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, lineTick]);

  const setStatusLine = useCallback(async (line: StatusLine | null) => {
    const result = await saveStatusLine(line);
    // Your own bar shows the new line at once, not on the next poll.
    if (result.success) {
      const saved = result.data ? { text: result.data.text, emoji: result.data.emoji, expiresAt: result.data.expiresAt } : null;
      lineEpoch.current += 1;
      ownLine.current = saved;
      setLines((previous) => {
        const next = { ...previous };
        if (saved) next[userId] = saved;
        else delete next[userId];
        return next;
      });
    }
    return result;
  }, [userId]);

  return (
    <PresenceContext.Provider value={{ preference, preferenceUntil, self, setPreference, statuses, statusOf, loaded, lineOf, setStatusLine, callOf, reportInCall, reportConnected }}>
      {children}
    </PresenceContext.Provider>
  );
}
