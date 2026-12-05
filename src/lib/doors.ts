/**
 * Doors and knocks: who may walk into whose office, and the timings that make
 * a knock quiet. Pure functions and constants only; the database side lives in
 * src/lib/db/knocks.ts and src/actions/knocks.ts, and the token route applies
 * the rules through src/lib/livekit/access.ts.
 *
 * A personal office has a door its tenant sets. Shared rooms have none and are
 * always open. The rules, in order:
 *
 *   - your own office:            always enter
 *   - a shared room:              always enter
 *   - door open:                  enter
 *   - door closed:                no entry, and knocks are turned away; this
 *                                 overrides an earlier accepted knock, because
 *                                 closing the door is the later, stronger signal
 *   - door ask:                   enter only with a live admission (an accepted
 *                                 knock); otherwise knock first
 *
 * The door is about availability, not security. getCurrentUser() and workspace
 * membership are what protect data; a token issued before a door closes stays
 * valid until it expires, the same as after a removal.
 */

/** How long an unanswered knock waits before it quietly lapses. */
export const KNOCK_TTL_MS = 10 * 60 * 1000;

/** How long an accepted knock lets the knocker in, including coming back. */
export const ADMISSION_WINDOW_MS = 10 * 60 * 1000;

/** Knocks one person may make on one office in RATE_WINDOW_MS. */
export const KNOCKS_PER_WINDOW = 6;
export const RATE_WINDOW_MS = 60 * 60 * 1000;

export type DoorState = "open" | "ask" | "closed";

export type EntryDecision =
  | { allowed: true }
  | { allowed: false; reason: "knock" | "closed" };

export function decideEntry(
  office: { ownerId: string | null; doorState: DoorState },
  userId: string,
  hasAdmission: boolean
): EntryDecision {
  if (office.ownerId === null || office.ownerId === userId) return { allowed: true };
  switch (office.doorState) {
    case "open":
      return { allowed: true };
    case "closed":
      return { allowed: false, reason: "closed" };
    case "ask":
      return hasAdmission ? { allowed: true } : { allowed: false, reason: "knock" };
  }
}

/**
 * Whether an owner or admin may move this person into this office: only
 * where they could walk in themselves without knocking (a shared room, an
 * open door, or their own office). A door is its tenant's call.
 */
export function canMoveInto(office: { ownerId: string | null; doorState: DoorState }, userId: string): boolean {
  return decideEntry(office, userId, false).allowed;
}

export const OCCUPANCY_VISIBILITY_LABELS = {
  people: "Show who is in",
  count: "Show number of people",
  presence: "Presence only",
} as const;

/** Room visibility controls what workspace members outside the room see.
 * The tenant and people already admitted or inside see the participants.
 * Entry is independently controlled by decideEntry.
 */
export function canSeeOccupants(
  office: { ownerId: string | null; doorState: DoorState; occupancyVisibility?: "people" | "count" | "presence" },
  userId: string,
  { hasAdmission = false, isInside = false }: { hasAdmission?: boolean; isInside?: boolean } = {}
): boolean {
  return office.ownerId === userId || (office.occupancyVisibility ?? "people") === "people" || hasAdmission || isInside;
}

/** An unanswered knock still waiting, as opposed to one that has lapsed. */
export function isKnockLive(createdAt: Date, now: Date): boolean {
  return now.getTime() - createdAt.getTime() < KNOCK_TTL_MS;
}

/**
 * Answers the client acts on, not just shows: a knock that is gone or no
 * longer waiting leaves the inbox and ends the wait. Shared so a rewording on
 * the server cannot silently strand a card.
 */
export const KNOCK_NOT_FOUND = "Knock not found";
export const KNOCK_NOT_WAITING = "That knock is no longer waiting";
