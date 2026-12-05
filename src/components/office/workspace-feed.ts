"use client";

import { beginWorkspaceStateRead, refreshWorkspaceState, subscribeWorkspaceStates, workspaceState, workspaceStateReadCurrent, workspaceUnavailable } from "@/components/workspace/workspace-state-store";
import { createPollGate } from "@/lib/poll-gate";

/**
 * One poll per workspace, however many components ask for it.
 *
 * Doors and unread counts are both read for a whole workspace at once and both
 * shown in several places at the same time — the room list, the floor, the room
 * header. A hook that owned its own interval asked the server the same question
 * once per caller: every tab sitting in a room ran two unread polls, because the
 * floor layout keeps the room list mounted above the room. So the poll belongs
 * to the workspace, not to the component reading it. The first subscriber opens
 * the feed, the last one closes it, and a late subscriber reads the value the
 * feed already holds instead of waiting a tick.
 *
 * This was written twice before it was written once. `use-office-doors.ts` and
 * `use-office-unread.ts` each grew their own copy — registry, subscriber set,
 * interval, poll gate, shared empty snapshot, identity-guarded eviction — and
 * had already drifted: only one of them could recover from a refusal.
 */

/** What a read says about the value it did not return. */
export type FeedRead<T> =
  /** A new value. Subscribers are told. */
  | { kind: "value"; value: T }
  /** Nothing usable; keep what we have and look again next tick. */
  | { kind: "keep" }
  /** This answer will not change by asking again; stop until something revives the feed. */
  | { kind: "stop" };

export interface WorkspaceFeedOptions<T> {
  /**
   * Reads the workspace's current value. It must not throw for an ordinary
   * failure — return `keep`; the factory catches anything that escapes and
   * treats it the same way.
   */
  read: (workspaceId: string) => Promise<FeedRead<T>>;
  intervalMs: number;
  /**
   * The value before the first answer, and the server snapshot. One shared
   * object: a fresh `{}` per render would loop the store subscription, and a
   * fresh one per feed forces an extra render on first mount, when the snapshot
   * changes between render and subscribe.
   */
  empty: T;
  pauseWhenClosed?: boolean;
}

interface Feed<T> {
  value: T;
  subscribers: Set<() => void>;
  timer: number | null;
  /** Set by a `stop` read; cleared by anything that gives the feed a reason to try again. */
  stopped: boolean;
  resume: () => void;
  unsubscribeState: () => void;
}

export interface WorkspaceFeed<T> {
  subscribe: (workspaceId: string, onChange: () => void) => () => void;
  snapshot: (workspaceId: string) => T;
  serverSnapshot: () => T;
}

export function createWorkspaceFeed<T>({ read, intervalMs, empty, pauseWhenClosed = false }: WorkspaceFeedOptions<T>): WorkspaceFeed<T> {
  const feeds = new Map<string, Feed<T>>();

  function open(workspaceId: string): Feed<T> {
    const existing = feeds.get(workspaceId);
    if (existing) return existing;

    const feed: Feed<T> = {
      value: empty,
      subscribers: new Set(),
      timer: null,
      stopped: false,
      resume: () => {},
      unsubscribeState: () => {},
    };
    const gate = createPollGate();
    const identity = beginWorkspaceStateRead();
    const blocked = () => workspaceUnavailable(workspaceId) || workspaceState(workspaceId)?.status === "suspended" || (pauseWhenClosed && workspaceState(workspaceId)?.status === "closed");

    const load = async () => {
      if (feed.stopped || blocked() || !workspaceStateReadCurrent(identity) || document.visibilityState !== "visible") return;
      const token = gate.begin();
      if (token === null) return;
      try {
        const result = await read(workspaceId);
        if (!gate.isCurrent(token) || blocked() || !workspaceStateReadCurrent(identity) || feeds.get(workspaceId) !== feed) return;
        if (result.kind === "value") {
          feed.value = result.value;
          for (const notify of feed.subscribers) notify();
        } else if (result.kind === "stop") {
          feed.stopped = true;
        }
      } catch {
        // A value that fails to refresh keeps the one we have.
      } finally {
        gate.end(token);
      }
    };

    // Coming back to the tab is also the moment to retry a feed that gave up:
    // that is when a session has most likely been renewed in another one.
    feed.resume = () => { feed.stopped = false; if (blocked()) void refreshWorkspaceState(workspaceId); else void load(); };
    let previousState = workspaceState(workspaceId), previousUnavailable = workspaceUnavailable(workspaceId);
    feed.unsubscribeState = subscribeWorkspaceStates(() => {
      const nextState = workspaceState(workspaceId), nextUnavailable = workspaceUnavailable(workspaceId);
      if (!workspaceStateReadCurrent(identity)) { feed.stopped = true; feed.value = empty; for (const notify of feed.subscribers) notify(); return; }
      if (nextState === previousState && nextUnavailable === previousUnavailable) return;
      previousState = nextState; previousUnavailable = nextUnavailable;
      if (blocked()) { feed.value = empty; for (const notify of feed.subscribers) notify(); }
      else feed.resume();
    });
    feed.timer = window.setInterval(() => void load(), intervalMs);
    window.addEventListener("focus", feed.resume);
    document.addEventListener("visibilitychange", feed.resume);
    feeds.set(workspaceId, feed);
    void load();
    return feed;
  }

  function close(workspaceId: string, feed: Feed<T>) {
    if (feed.subscribers.size > 0) return;
    if (feed.timer !== null) window.clearInterval(feed.timer);
    feed.unsubscribeState();
    window.removeEventListener("focus", feed.resume);
    document.removeEventListener("visibilitychange", feed.resume);
    // Only if it is still ours: never evict a newer feed for this workspace.
    if (feeds.get(workspaceId) === feed) feeds.delete(workspaceId);
  }

  return {
    subscribe(workspaceId, onChange) {
      const feed = open(workspaceId);
      // A reader arriving is a reason to try again.
      if (feed.stopped) feed.resume();
      feed.subscribers.add(onChange);
      return () => {
        feed.subscribers.delete(onChange);
        close(workspaceId, feed);
      };
    },
    snapshot: (workspaceId) => feeds.get(workspaceId)?.value ?? empty,
    serverSnapshot: () => empty,
  };
}
