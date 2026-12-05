/**
 * How many knocks are waiting at your doors, shared between the knock inbox
 * that polls for them and the chat panel's UnreadTitle, which owns the tab's
 * title and favicon badge. One badge, so the two never overwrite each other.
 */

let waiting = 0;
const listeners = new Set<() => void>();

export function waitingKnocks(): number {
  return waiting;
}

export function setWaitingKnocks(count: number): void {
  if (count === waiting) return;
  waiting = count;
  for (const listener of listeners) listener();
}

export function subscribeToWaitingKnocks(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The knocks worth a sound: ones that were not waiting at the last look. The
 * first look is never news, the same rule chat follows for history, so a page
 * load with knocks already waiting stays quiet.
 */
export function newArrivals(previous: ReadonlySet<string> | null, current: readonly string[]): string[] {
  if (previous === null) return [];
  return current.filter((id) => !previous.has(id));
}
