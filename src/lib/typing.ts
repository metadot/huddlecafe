/**
 * "Alex is typing…" is a hint, not a record: it is worth nothing a second
 * after it was true and nothing at all after a restart. It lives in memory on
 * the single app instance (see PRODUCTION.md: SQLite keeps this to one), so it
 * costs no table, no migration and no write amplification on every keystroke.
 */

export type TypingKind = "dm" | "office";
export type Typist = { id: string; name: string };

/** How long one report stands for. The client re-reports while still typing. */
export const TYPING_TTL_MS = 6_000;
/** How often a typing client re-reports, comfortably inside the TTL. */
export const TYPING_REPORT_MS = 3_000;
/** How often a reader refreshes who is typing. */
export const TYPING_POLL_MS = 2_000;

const typists = new Map<string, Map<string, { name: string; until: number }>>();

export function typingKey(kind: TypingKind, targetId: string): string {
  return `${kind}:${targetId}`;
}

/** Record that `user` is composing in `key`, or has stopped. */
export function noteTyping(key: string, user: Typist, typing: boolean, now = Date.now()): void {
  const scope = typists.get(key);
  if (!typing) {
    scope?.delete(user.id);
    if (scope && scope.size === 0) typists.delete(key);
    return;
  }
  const next = scope ?? new Map<string, { name: string; until: number }>();
  next.set(user.id, { name: user.name, until: now + TYPING_TTL_MS });
  typists.set(key, next);
  sweep(now);
}

// Reads sweep the key they read, which leaves behind every conversation
// somebody typed in and nobody reopened: a tab killed mid-sentence never sends
// its stop. Writes amortise a full sweep so the map cannot grow without bound.
let sweptAt = 0;
function sweep(now: number, force = false): void {
  if (!force && now - sweptAt < TYPING_TTL_MS) return;
  sweptAt = now;
  for (const [key, scope] of typists) {
    for (const [id, entry] of scope) if (entry.until <= now) scope.delete(id);
    if (scope.size === 0) typists.delete(key);
  }
}

/** Who is currently typing in `key`, excluding the asker. Sweeps as it reads. */
export function activeTypists(key: string, exceptUserId: string, now = Date.now()): Typist[] {
  const scope = typists.get(key);
  if (!scope) return [];
  const live: Typist[] = [];
  for (const [id, entry] of scope) {
    if (entry.until <= now) scope.delete(id);
    else if (id !== exceptUserId) live.push({ id, name: entry.name });
  }
  if (scope.size === 0) typists.delete(key);
  return live.sort((a, b) => a.name.localeCompare(b.name));
}

/** The sentence under the composer. Keeps long rooms from naming everyone. */
export function typingMessage(people: Typist[]): string {
  if (people.length === 0) return "";
  if (people.length === 1) return `${people[0].name} is typing…`;
  if (people.length === 2) return `${people[0].name} and ${people[1].name} are typing…`;
  if (people.length === 3) return `${people[0].name}, ${people[1].name} and 1 other are typing…`;
  return `${people[0].name}, ${people[1].name} and ${people.length - 2} others are typing…`;
}

/**
 * Every scope with someone currently typing, as `kind:id` keys. The caller
 * filters these against what the asker is allowed to see; nothing here is
 * authorised on its own.
 */
export function typingScopes(now = Date.now()): Map<string, Typist[]> {
  sweep(now, true);
  const live = new Map<string, Typist[]>();
  for (const [key, scope] of typists) {
    const people: Typist[] = [];
    for (const [id, entry] of scope) if (entry.until > now) people.push({ id, name: entry.name });
    if (people.length) live.set(key, people.sort((a, b) => a.name.localeCompare(b.name)));
  }
  return live;
}

/** Test seam: forget every signal. */
export function resetTyping(): void {
  typists.clear();
  sweptAt = 0;
}
