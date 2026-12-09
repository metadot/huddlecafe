/**
 * The installed app has one icon, but can have several windows open, each
 * with its own unread count (two workspaces, say). Each window used to write
 * its own count to the badge, so a window with nothing unread cleared the
 * badge another window had set. Windows now tell each other their counts and
 * every one shows the highest: the same workspace open twice is not counted
 * twice, and the badge stays while any window has something waiting.
 */

/** The part of a BroadcastChannel this needs. */
export interface BadgeChannel {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(data: unknown): void;
  close(): void;
}

type Message = { type: "count"; id: string; count: number } | { type: "ask" };

export function createSharedBadge({
  channel,
  id,
  setBadge,
}: {
  channel: BadgeChannel;
  /** This window, unique among those open. */
  id: string;
  setBadge: (count: number) => void;
}): {
  /** This window's own count changed. */
  set(count: number): void;
  /** This window stops counting (closing, or signing out). */
  close(): void;
} {
  const others = new Map<string, number>();
  let own = 0;
  let shown: number | null = null;
  const apply = () => {
    const count = Math.max(own, 0, ...others.values());
    if (count === shown) return;
    shown = count;
    setBadge(count);
  };

  channel.onmessage = ({ data }) => {
    const message = data as Message;
    if (message?.type === "ask") {
      if (own > 0) channel.postMessage({ type: "count", id, count: own } satisfies Message);
      return;
    }
    if (message?.type !== "count") return;
    if (message.count > 0) others.set(message.id, message.count);
    else others.delete(message.id);
    apply();
  };
  // Learn what the windows already open have waiting.
  channel.postMessage({ type: "ask" } satisfies Message);

  return {
    set(count) {
      own = count;
      channel.postMessage({ type: "count", id, count } satisfies Message);
      apply();
    },
    close() {
      own = 0;
      channel.postMessage({ type: "count", id, count: 0 } satisfies Message);
      channel.onmessage = null;
      channel.close();
      apply();
    },
  };
}
