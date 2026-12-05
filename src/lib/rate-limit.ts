/**
 * Limits across requests, kept in memory: a sliding window of hit times per
 * key. The app runs as a single instance (SQLite already requires it), so one
 * process sees every request; a restart forgets the counts, which is fine for
 * limits measured in minutes. Redis in the production stack belongs to
 * LiveKit, and the app does not talk to it.
 */

export type RateLimiter = {
  /** Whether `key` may have one more hit now. Counts nothing. */
  hasRoom(key: string): boolean;
  /** Count one hit against `key` now. */
  hit(key: string): void;
  /** How many keys are held, for tests. */
  size(): number;
};

export function createRateLimiter({
  limit,
  windowMs,
  now = () => Date.now(),
  maxKeys = 100_000,
}: {
  limit: number;
  windowMs: number;
  now?: () => number;
  /**
   * Past this many keys, expired ones are dropped, then the oldest. Set high
   * (a few MB at most) so that pushing a live key out takes that many distinct
   * clients; IPv6 clients count once per /64 (clientIp).
   */
  maxKeys?: number;
}): RateLimiter {
  const hits = new Map<string, number[]>();

  // The hits for `key` still inside the window; a key with none is dropped.
  function recent(key: string, at: number): number[] {
    const all = hits.get(key);
    if (!all) return [];
    const live = all.filter((time) => at - time < windowMs);
    if (live.length === 0) hits.delete(key);
    else if (live.length !== all.length) hits.set(key, live);
    return live;
  }

  function prune(at: number) {
    for (const key of [...hits.keys()]) recent(key, at);
    // Map keeps insertion order, and hit() re-inserts, so the first key is
    // the one that went longest without a hit.
    for (const key of hits.keys()) {
      if (hits.size <= maxKeys) break;
      hits.delete(key);
    }
  }

  return {
    hasRoom: (key) => recent(key, now()).length < limit,
    hit(key) {
      const at = now();
      const live = recent(key, at);
      hits.delete(key);
      hits.set(key, [...live, at]);
      if (hits.size > maxKeys) prune(at);
    },
    size: () => hits.size,
  };
}

/**
 * Count one hit against every pair, but only when all of them have room, so a
 * request one limit refuses is not counted against the others. Returns whether
 * it was counted. Synchronous: call it before any await, so requests that
 * arrive together are counted one after another rather than all let through.
 */
export function takeAll(limits: ReadonlyArray<readonly [RateLimiter, string]>): boolean {
  if (!limits.every(([limiter, key]) => limiter.hasRoom(key))) return false;
  for (const [limiter, key] of limits) limiter.hit(key);
  return true;
}

/**
 * The address a request came from, as the reverse proxy in front of the app
 * reported it, or null when there is none (development, or a request that did
 * not come through a proxy).
 *
 * The last X-Forwarded-For entry is the one the nearest proxy wrote; anything
 * before it is whatever the client sent. In the production stack Caddy is that
 * proxy, and it replaces a client's X-Forwarded-For with the address it saw
 * (it trusts no upstream unless configured to), while the app's port is
 * published on 127.0.0.1 only. Behind a further proxy or CDN, the last entry
 * is that proxy's address, and a per-address limit then counts everyone
 * behind it together.
 */
export function clientIp(headers: Pick<Headers, "get">): string | null {
  const entries = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const last = entries.at(-1);
  return last ? clientKey(last.slice(0, 64)) : null;
}

/**
 * An IPv6 address counts by its /64, the block one connection is usually
 * given, so a client cannot rotate through its own addresses for a fresh
 * allowance. An IPv4-mapped address counts as its IPv4 address. Anything
 * else is returned as it is.
 */
function clientKey(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return mapped[1];
  if (!address.includes(":")) return address;
  const groups = expandIpv6(address);
  return groups ? `${groups.slice(0, 4).join(":")}::/64` : address;
}

/** The eight groups of an IPv6 address, lower case without leading zeros, or null. */
function expandIpv6(address: string): string[] | null {
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => parseInt(group, 16).toString(16));
}
