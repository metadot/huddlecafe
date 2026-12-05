import { and, gte, inArray } from "drizzle-orm";
import type { db as database } from "@/lib/db";
import { mailOutbox } from "@/lib/db/schema";
import { parseLimit } from "./instance.mjs";

/**
 * How much invite mail an account and the whole install may send. Invites go
 * from this install's sending domain to whatever addresses are typed, so each
 * account has its own rolling day, a brand-new account on an open install a
 * much smaller allowance, and the install a budget for all of it. docs/CONFIGURATION.md
 * refers to these numbers. (The plan also named 30 an hour; with 30 a day that
 * window can never be the one that stops a send, so there is none.)
 */
export const INVITES_PER_DAY = 30;
/** Under open sign-up, an account younger than NEW_ACCOUNT_MS sends at most this many. */
export const NEW_ACCOUNT_INVITES = 5;
export const NEW_ACCOUNT_MS = 24 * 60 * 60 * 1000;
/** EMAIL_HOURLY_BUDGET when it is unset: invite and notification mail for the whole install per hour. */
export const DEFAULT_EMAIL_HOURLY_BUDGET = 500;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type InviteLimitCode =
  | "INVITE_LIMIT_NEW_ACCOUNT"
  | "INVITE_LIMIT_DAILY"
  | "INVITE_BUDGET_INSTALL";

/** A limit that stopped some invites: which one, and how many seconds until it allows another. */
export type InviteLimit = { code: InviteLimitCode; retryAfter: number };

type Env = Record<string, string | undefined>;
type Store = Pick<typeof database, "select">;

/** EMAIL_HOURLY_BUDGET, or the default when unset or (refused at start as) invalid. */
export function emailHourlyBudget(env: Env = process.env): number {
  const budget = parseLimit(env.EMAIL_HOURLY_BUDGET);
  return budget === null || Number.isNaN(budget) ? DEFAULT_EMAIL_HOURLY_BUDGET : budget;
}

/** When each invite and notification mail queued for the whole install since `since` was queued, sent or not (ms). */
export function budgetedMailSince(store: Store, since: Date): number[] {
  return store.select({ createdAt: mailOutbox.createdAt }).from(mailOutbox)
    .where(and(inArray(mailOutbox.kind, ["invite", "notification"]), gte(mailOutbox.createdAt, since))).all()
    .map((row) => row.createdAt.getTime());
}

/**
 * Each account's invite sends, in memory: the app runs as one process, and a
 * restart resetting them is accepted (persisting them is in TODOS.md). A send
 * is reserved before its mail is queued and refunded when queuing fails.
 */
const sends = new Map<string, number[]>();

function recent(accountId: string, now: number): number[] {
  const kept = (sends.get(accountId) ?? []).filter((at) => now - at < DAY_MS);
  remember(accountId, kept);
  return kept;
}

/** Store an account's sends, forgetting the account once it has none. */
function remember(accountId: string, times: number[]): void {
  if (times.length > 0) sends.set(accountId, times);
  else sends.delete(accountId);
}

/** Seconds until `count` of `times` have left a window of `windowMs` (all of them when there are fewer), at least 1. */
function untilFree(times: number[], count: number, windowMs: number, now: number): number {
  const sorted = [...times].sort((a, b) => a - b);
  const at = sorted[Math.min(count, sorted.length) - 1] ?? now;
  return Math.max(1, Math.ceil((at + windowMs - now) / 1000));
}

export type InviteAccount = {
  id: string;
  createdAt: Date;
  /** Instance admins have no per-account limits; the install budget still applies. */
  isInstanceAdmin: boolean;
};

/**
 * Reserve up to `wanted` invite sends for `account` now, under the account's
 * windows and the install's budget (`budgetTimes`: when each budgeted mail of
 * the last hour was queued, from `budgetedMailSince`). Returns how many were
 * reserved and, when that is fewer than wanted, the limit that stopped the
 * rest: of the limits that stop any, the one that frees last, with the
 * seconds until all of the rest could go. Call `refundInvites` for any
 * reserved send whose mail could not be queued.
 */
export function reserveInvites(
  account: InviteAccount,
  wanted: number,
  { signupPolicy, budgetTimes, now = Date.now(), env = process.env }: {
    signupPolicy: string;
    budgetTimes: number[];
    now?: number;
    env?: Env;
  },
): { reserved: number; limit: InviteLimit | null } {
  // Each cap's retryAfter(count): seconds until `count` more places are free
  // in it, counting this request's own sends (`taken`) as queued now.
  const caps: { code: InviteLimitCode; left: number; retryAfter: (count: number) => number }[] = [];
  const mine = recent(account.id, now);
  let taken: number[] = [];
  if (!account.isInstanceAdmin) {
    if (signupPolicy === "open" && now - account.createdAt.getTime() < NEW_ACCOUNT_MS) {
      caps.push({
        code: "INVITE_LIMIT_NEW_ACCOUNT",
        left: NEW_ACCOUNT_INVITES - mine.length,
        retryAfter: () => Math.max(1, Math.ceil((account.createdAt.getTime() + NEW_ACCOUNT_MS - now) / 1000)),
      });
    }
    caps.push({
      code: "INVITE_LIMIT_DAILY",
      left: INVITES_PER_DAY - mine.length,
      retryAfter: (count) => untilFree([...mine, ...taken], count, DAY_MS, now),
    });
  }
  caps.push({
    code: "INVITE_BUDGET_INSTALL",
    left: emailHourlyBudget(env) - budgetTimes.length,
    retryAfter: (count) => untilFree([...budgetTimes, ...taken], count, HOUR_MS, now),
  });

  // The tightest cap decides how many go out. Of the caps that stop some, the
  // one that frees last names the limit, so retrying then sends the rest.
  const allowed = Math.max(0, Math.min(wanted, ...caps.map((cap) => cap.left)));
  taken = Array<number>(allowed).fill(now);
  if (allowed > 0) remember(account.id, [...mine, ...taken]);
  if (allowed === wanted) return { reserved: allowed, limit: null };
  const stopping = caps
    .filter((cap) => cap.left < wanted)
    .map((cap) => ({ code: cap.code, retryAfter: cap.retryAfter(wanted - cap.left) }));
  const limit = stopping.reduce((latest, cap) => (cap.retryAfter > latest.retryAfter ? cap : latest));
  return { reserved: allowed, limit };
}

/** Give back `refunded` sends reserved at `at` for `accountId`: their mail never left. */
export function refundInvites(accountId: string, refunded: number, at: number): void {
  if (refunded <= 0) return;
  const kept = [...(sends.get(accountId) ?? [])];
  for (let left = refunded; left > 0; left -= 1) {
    const index = kept.lastIndexOf(at);
    if (index === -1) break;
    kept.splice(index, 1);
  }
  remember(accountId, kept);
}
