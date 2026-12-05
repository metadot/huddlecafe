import { and, count, desc, eq, gt, lt, ne } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { ADMISSION_WINDOW_MS, KNOCK_TTL_MS, RATE_WINDOW_MS } from "../doors";
import * as schema from "./schema";
import type { Transaction } from "./tenancy";

// Either the database or a transaction on it; these only read.
type Reader = BetterSQLite3Database<typeof schema> | Transaction;

const before = (now: Date, ms: number) => new Date(now.getTime() - ms);

/**
 * Whether this person was let into this office recently enough to walk in:
 * an accepted knock whose `respondedAt` (the answer, or their latest sighting
 * in the call, see renewAdmission) is within ADMISSION_WINDOW_MS.
 */
export function hasLiveAdmission(reader: Reader, officeId: string, userId: string, now: Date): boolean {
  const row = reader
    .select({ id: schema.knocks.id })
    .from(schema.knocks)
    .where(
      and(
        eq(schema.knocks.officeId, officeId),
        eq(schema.knocks.knockerId, userId),
        eq(schema.knocks.status, "accepted"),
        gt(schema.knocks.respondedAt, before(now, ADMISSION_WINDOW_MS))
      )
    )
    .get();
  return Boolean(row);
}

/**
 * Restart a live admission's window, for someone LiveKit lists in the call.
 * Being in the call is being let in, so a reload or a reconnect keeps their
 * place instead of sending them back to knock. Asking for a token is not
 * enough: that would let an admitted visitor keep the door open without ever
 * joining. Does nothing for someone
 * without a live admission, so nothing lapsed, pending or declined comes back.
 * Only once half the window has passed, so a poll every few seconds writes
 * rarely; there is always at least half a window left after a renewal check.
 */
export function renewAdmission(
  database: BetterSQLite3Database<typeof schema>,
  officeId: string,
  userId: string,
  now: Date
): void {
  database
    .update(schema.knocks)
    .set({ respondedAt: now })
    .where(
      and(
        eq(schema.knocks.officeId, officeId),
        eq(schema.knocks.knockerId, userId),
        eq(schema.knocks.status, "accepted"),
        gt(schema.knocks.respondedAt, before(now, ADMISSION_WINDOW_MS)),
        lt(schema.knocks.respondedAt, before(now, ADMISSION_WINDOW_MS / 2))
      )
    )
    .run();
}

/** This person's unanswered knock on this office, if it has not lapsed. */
export function livePendingKnock(reader: Reader, officeId: string, knockerId: string, now: Date) {
  return reader
    .select()
    .from(schema.knocks)
    .where(
      and(
        eq(schema.knocks.officeId, officeId),
        eq(schema.knocks.knockerId, knockerId),
        eq(schema.knocks.status, "pending"),
        gt(schema.knocks.createdAt, before(now, KNOCK_TTL_MS))
      )
    )
    .orderBy(desc(schema.knocks.createdAt))
    .get();
}

/** How many times this person knocked on this office in the rate window, leaving out the ones let in. */
export function recentKnockCount(reader: Reader, officeId: string, knockerId: string, now: Date): number {
  const row = reader
    .select({ n: count() })
    .from(schema.knocks)
    .where(
      and(
        eq(schema.knocks.officeId, officeId),
        eq(schema.knocks.knockerId, knockerId),
        // A yes is not pestering: an accepted knock, or the admission a
        // tenant's invite records, never spends the allowance.
        ne(schema.knocks.status, "accepted"),
        gt(schema.knocks.createdAt, before(now, RATE_WINDOW_MS))
      )
    )
    .get();
  return row?.n ?? 0;
}
