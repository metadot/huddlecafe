/**
 * The installed app has one icon, but can have several windows open, each
 * with its own unread count (two workspaces, say). Each window used to write
 * its own count to the badge, so a window with nothing unread cleared the
 * badge another window had set. Windows now tell each other their counts and
 * every one shows the highest: the same workspace open twice is not counted
 * twice, and the badge stays while any window has something waiting.
 *
 * A window can vanish without a goodbye (a discarded tab, a killed process),
 * so a window with something waiting repeats its count on every `tick`, and a
 * count not repeated within STALE_MS is dropped.
 */

/** The part of a BroadcastChannel this needs. */
export interface BadgeChannel {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(data: unknown): void;
  close(): void;
}

type Message = { type: "count"; id: string; count: number } | { type: "ask" };

/** How often a window should call `tick`. */
export const BADGE_TICK_MS = 30_000;
const STALE_MS = 75_000;

export interface SharedBadge {
  /** This window's own count changed. */
  set(count: number): void;
  /** Repeat this window's count and drop peers that stopped repeating theirs. */
  tick(): void;
  /** This window stops counting (closing, or signing out). Safe to call twice. */
  close(): void;
}

export function createSharedBadge({
  channel,
  id,
  setBadge,
  now = () => Date.now(),
}: {
  channel: BadgeChannel;
  /** This window, unique among those open. */
  id: string;
  setBadge: (count: number) => void;
  now?: () => number;
}): SharedBadge {
  const others = new Map<string, { count: number; at: number }>();
  let own = 0;
  let shown: number | null = null;
  let closed = false;
  const apply = () => {
    let count = own;
    for (const peer of others.values()) count = Math.max(count, peer.count);
    if (count === shown) return;
    shown = count;
    setBadge(count);
  };
  const post = (message: Message) => {
    if (!closed) channel.postMessage(message);
  };

  channel.onmessage = ({ data }) => {
    const message = data as Message;
    if (message?.type === "ask") {
      if (own > 0) post({ type: "count", id, count: own });
      return;
    }
    if (message?.type !== "count") return;
    if (message.count > 0) others.set(message.id, { count: message.count, at: now() });
    else others.delete(message.id);
    apply();
  };
  // Learn what the windows already open have waiting.
  post({ type: "ask" });

  return {
    set(count) {
      if (closed) return;
      own = count;
      post({ type: "count", id, count });
      apply();
    },
    tick() {
      if (closed) return;
      if (own > 0) post({ type: "count", id, count: own });
      const cutoff = now() - STALE_MS;
      for (const [peer, { at }] of others) if (at < cutoff) others.delete(peer);
      apply();
    },
    close() {
      if (closed) return;
      post({ type: "count", id, count: 0 });
      closed = true;
      channel.onmessage = null;
      channel.close();
      // The icon is shared: leave it showing what the other windows still have.
      own = 0;
      apply();
      others.clear();
    },
  };
}

createSharedBadge.STALE_MS = STALE_MS;
