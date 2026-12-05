/**
 * How many sign-in requests were refused in the last 24 hours, by reason, for
 * the Instance settings page. Kept in memory, so a restart starts from zero
 * (the page says so); the `signup_refused` log lines are the durable record.
 * Counts are kept per minute, so the window is exact to the minute and the
 * memory is bounded (at most 1,440 buckets a reason) however many requests
 * come in.
 */

export const SIGNUP_REFUSAL_REASONS = [
  "policy",
  "domain_not_allowed",
  "blocked_domain",
  "invite_invalid",
  "daily_limit",
  "domain_cap",
  "deactivated",
] as const;

export type SignupRefusalCountReason = (typeof SIGNUP_REFUSAL_REASONS)[number];

export const REFUSAL_WINDOW_MS = 24 * 60 * 60 * 1000;
const BUCKET_MS = 60 * 1000;

// On globalThis, not in this module: Next.js bundles server actions and pages
// separately, each with its own copy of this module, and the count the sign-in
// action keeps must be the one the settings page reads.
const COUNTS = Symbol.for("huddlecafe.signup-refusals");
type Holder = { [COUNTS]?: Map<string, Map<number, number>> };
const holder = globalThis as Holder;

function buckets(): Map<string, Map<number, number>> {
  holder[COUNTS] ??= new Map();
  return holder[COUNTS];
}

/** Whether a minute bucket is still inside the 24 hours that end at `now`. */
const live = (bucket: number, now: number) => bucket * BUCKET_MS > now - REFUSAL_WINDOW_MS;

/** Count one refused request. */
export function countSignupRefusal(reason: string, now: number = Date.now()): void {
  const byMinute = buckets().get(reason) ?? new Map<number, number>();
  const bucket = Math.floor(now / BUCKET_MS);
  byMinute.set(bucket, (byMinute.get(bucket) ?? 0) + 1);
  for (const old of byMinute.keys()) if (!live(old, now)) byMinute.delete(old);
  buckets().set(reason, byMinute);
}

/** Refusals in the 24 hours that end at `now`, every known reason present (zero when none). */
export function signupRefusalCounts(now: number = Date.now()): Record<SignupRefusalCountReason, number> {
  const counts = Object.fromEntries(SIGNUP_REFUSAL_REASONS.map((reason) => [reason, 0])) as Record<SignupRefusalCountReason, number>;
  for (const [reason, byMinute] of buckets()) {
    if (!(SIGNUP_REFUSAL_REASONS as readonly string[]).includes(reason)) continue;
    let total = 0;
    for (const [bucket, n] of byMinute) if (live(bucket, now)) total += n;
    counts[reason as SignupRefusalCountReason] = total;
  }
  return counts;
}
