import { db } from "@/lib/db";
import { offices, users } from "@/lib/db/schema";
import { hasAccess, rostersByWorkspace, workspaceAccess, type Roster } from "@/lib/access";
import { eq, inArray } from "drizzle-orm";
import { OFFICE_ROOM_PREFIX } from "./index";
import { canSeeOccupants, decideEntry, type EntryDecision } from "@/lib/doors";
import { hasLiveAdmission, renewAdmission as renewAdmissionFor } from "@/lib/db/knocks";

function officeIdFromRoom(roomName: string): string | null {
  return roomName.startsWith(OFFICE_ROOM_PREFIX)
    ? roomName.slice(OFFICE_ROOM_PREFIX.length)
    : null;
}

/**
 * Whether a user may be in calls of the workspace that owns a LiveKit room.
 * Rooms are named `office-<officeId>`, and only members of that office's
 * workspace with call access (src/lib/access) get in, so removing someone from
 * a workspace, deactivating them, or suspending or closing the workspace also
 * locks them out of its rooms. This is the membership half of joining; the door is the other half,
 * in entryDecisionForRoom. Watching who is in a room goes through
 * memberIdsForRooms and is not affected by doors.
 */
export function canAccessRoom(userId: string, roomName: string): boolean {
  const officeId = officeIdFromRoom(roomName);
  if (!officeId) return false;
  const office = db.select({ workspaceId: offices.workspaceId }).from(offices).where(eq(offices.id, officeId)).get();
  return Boolean(office) && hasAccess(db, userId, office!.workspaceId, "call");
}

/** Stable refusal codes without describing a workspace to a nonmember. */
export function roomAccessRefusal(userId: string, roomName: string): string {
  const id = officeIdFromRoom(roomName);
  const office = id ? db.select({ workspaceId: offices.workspaceId }).from(offices).where(eq(offices.id, id)).get() : null;
  if (!office) return "WORKSPACE_ACCESS_DENIED";
  const access = workspaceAccess(db, userId, office.workspaceId);
  if (!access.ok && access.reason === "suspended") return "WORKSPACE_SUSPENDED";
  if (access.ok && !access.can.call) return "ROOMS_CLOSED";
  return "WORKSPACE_ACCESS_DENIED";
}

/**
 * Whether the office's door lets this person in right now: their own office,
 * a shared room, an open door, or an ask-first door they were let in through.
 * Null when the room is not an existing office, which canAccessRoom already
 * refuses. See src/lib/doors.ts for the rules.
 */
export function entryDecisionForRoom(
  userId: string,
  roomName: string,
  now: Date = new Date()
): EntryDecision | null {
  const officeId = officeIdFromRoom(roomName);
  if (!officeId) return null;
  const office = db
    .select({ ownerId: offices.ownerId, doorState: offices.doorState })
    .from(offices)
    .where(eq(offices.id, officeId))
    .get();
  if (!office) return null;
  return decideEntry(office, userId, hasLiveAdmission(db, officeId, userId, now));
}

/**
 * Renew this person's admission to the office behind a room, as LiveKit lists
 * them in its call (the participants poll and the in-call heartbeat). Only where the admission is what lets them in: an
 * ask-first door that is not their own. An open door renews nothing, so an old
 * admission cannot be kept alive through it and then walk past ask first. See
 * renewAdmission in src/lib/db/knocks.ts.
 */
export function renewAdmission(userId: string, roomName: string, now: Date = new Date()): void {
  const officeId = officeIdFromRoom(roomName);
  if (!officeId) return;
  const office = db
    .select({ ownerId: offices.ownerId, doorState: offices.doorState })
    .from(offices)
    .where(eq(offices.id, officeId))
    .get();
  if (office?.doorState === "ask" && office.ownerId !== null && office.ownerId !== userId) {
    renewAdmissionFor(db, officeId, userId, now);
  }
}

/**
 * For each room, who may watch it and who may be in its call (src/lib/access:
 * a closed workspace has watchers but no callers), or null when the room
 * isn't an existing office. Two queries however many rooms are asked about,
 * for checking everyone in them.
 */
export function memberIdsForRooms(roomNames: string[]): Map<string, Roster | null> {
  const result = new Map<string, Roster | null>(roomNames.map((room) => [room, null]));
  const officeIds = roomNames.map(officeIdFromRoom).filter((id): id is string => Boolean(id));
  if (officeIds.length === 0) return result;

  const officeRows = db
    .select({ id: offices.id, workspaceId: offices.workspaceId })
    .from(offices)
    .where(inArray(offices.id, officeIds))
    .all();
  const workspaceByOffice = new Map(officeRows.map((row) => [row.id, row.workspaceId]));
  const workspaceIds = [...new Set(officeRows.map((row) => row.workspaceId))];
  if (workspaceIds.length === 0) return result;

  const membersByWorkspace = rostersByWorkspace(db, workspaceIds);

  for (const room of roomNames) {
    const officeId = officeIdFromRoom(room);
    const workspaceId = officeId ? workspaceByOffice.get(officeId) : undefined;
    if (workspaceId) result.set(room, membersByWorkspace.get(workspaceId)!);
  }
  return result;
}

/**
 * Which of these IDs belong to app users. Presence polling only disconnects
 * people, never other LiveKit participants such as a recorder or agent.
 */
export function knownUserIds(ids: string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const rows = db
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.id, ids))
    .all();
  return new Set(rows.map((row) => row.id));
}

/**
 * How a caller sees into a room: freely ("open"), only because a knock of
 * theirs was let in ("admitted"), a count ("hidden"), or no occupancy ("presence", using the owner’s status).
 */
export type OccupancyView = "open" | "admitted" | "hidden" | "presence";

/** Resolve the room setting independently of its door. The tenant and
 * people with live admissions see names. The route handles people already
 * inside, and checks workspace membership before applying this policy.
 */
export function occupancyVisibilityForRooms(
  roomNames: string[],
  userId: string,
  now: Date = new Date()
): Map<string, OccupancyView> {
  const result = new Map<string, OccupancyView>(roomNames.map((room) => [room, "open"]));
  const officeIds = roomNames.map(officeIdFromRoom).filter((id): id is string => Boolean(id));
  if (officeIds.length === 0) return result;
  const rows = db
    .select({ id: offices.id, ownerId: offices.ownerId, doorState: offices.doorState, occupancyVisibility: offices.occupancyVisibility })
    .from(offices)
    .where(inArray(offices.id, officeIds))
    .all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const room of roomNames) {
    const office = byId.get(officeIdFromRoom(room) ?? "");
    if (!office || canSeeOccupants(office, userId)) continue;
    result.set(room, hasLiveAdmission(db, office.id, userId, now) ? "admitted" : office.occupancyVisibility === "presence" ? "presence" : "hidden");
  }
  return result;
}
