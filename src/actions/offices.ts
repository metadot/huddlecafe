"use server";

import { db } from "@/lib/db";
import { knocks, offices, users, workspaceMembers } from "@/lib/db/schema";
import { activeMemberships, hasAccess, membershipRow, workspaceAccess } from "@/lib/access";
import { radioOnAir } from "@/lib/room-radio/store";
import { eq, and, asc, getTableColumns, gt } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { ensureTenantOffice, releaseTenantOffice } from "@/lib/db/tenancy";
import { ADMISSION_WINDOW_MS, KNOCK_TTL_MS, canMoveInto } from "@/lib/doors";
import { PLACE_WORD_MAX, PLACE_WORD_MIN, officeTitle, parsePlaceWord } from "@/lib/place-words";
import { getOfficeRoomName } from "@/lib/livekit";
import { askSessionsToMove, closeRooms, scheduleRoomClosures } from "@/lib/livekit/eviction";
import { revalidatePath } from "next/cache";
import { extensionsPatchSchema, revisionSchema } from "@/lib/room-extensions/validation";
import { applySelectionDiff, canControlRoom, conflict, readRoomExtensions, roomAuthority, unexpectedFailure } from "@/lib/room-extensions/server";
import { failure, type ExtensionResult, type RoomPatch } from "@/lib/room-extensions/types";
import { roomExtensionsEnabled } from "@/lib/room-extensions/config";
import { isPickableWallpaper } from "@/lib/wallpapers";
import { discardWallpaper, swapWallpaper } from "@/lib/wallpaper-files";

import { sanitizeOfficeName } from "@/lib/office-name";

/** Schema for validating office names */
const officeNameSchema = z
  .string()
  .transform(sanitizeOfficeName)
  .refine((val) => val.length >= 4, "Name must be at least 4 characters")
  .refine((val) => val.length <= 29, "Name must be 29 characters or less");

/** Schema for validating office descriptions. An empty value clears it. */
const officeDescriptionSchema = z
  .string()
  .transform((val) => val.trim())
  .refine(
    (val) => val.length <= 500,
    "Description must be 500 characters or less"
  )
  .transform((val) => (val.length === 0 ? null : val));

const createOfficeSchema = z.object({
  name: officeNameSchema,
  workspaceId: z.string().min(1, "Workspace is required"),
});

// Ids are opaque, non-empty and short; server actions are callable with anything.
const idSchema = z.string().min(1).max(64);

const roomForSchema = z.object({
  workspaceId: idSchema,
  forUserId: idSchema,
});

/** The sign on a person's door; see `src/lib/place-words.ts`. */
const placeWordSchema = z
  .string()
  .transform((value) => parsePlaceWord(value))
  .refine(
    (value): value is string => value !== null,
    `A sign is ${PLACE_WORD_MIN}–${PLACE_WORD_MAX} characters: a word like Den or Art Room`
  );

const updateOfficeSchema = z.object({
  occupancyVisibility: z.enum(["people", "count", "presence"]).optional(),
  name: officeNameSchema.optional(),
  description: officeDescriptionSchema.optional(),
  placeWord: placeWordSchema.optional(),
  baselines: z.object({
    occupancyVisibility: z.object({ value: z.enum(["people", "count", "presence"]), revision: revisionSchema }).strict().optional(),
    name: z.object({ value: z.string(), revision: revisionSchema }).strict().optional(),
    description: z.object({ value: z.string().nullable(), revision: revisionSchema }).strict().optional(),
    placeWord: z.object({ value: z.string().nullable(), revision: revisionSchema }).strict().optional(),
  }).strict().optional(),
  extensions: extensionsPatchSchema.optional(),
}).strict();

export type Office = {
  id: string;
  occupancyVisibility: "people" | "count" | "presence";
  occupancyVisibilityRevision: number;
  nameRevision: number;
  descriptionRevision: number;
  placeWordRevision: number;
  name: string;
  description: string | null;
  /** The sign on a person's door, read after their name. Null means Office. */
  placeWord: string | null;
  workspaceId: string;
  sortOrder: number;
  createdAt: Date;
  /** The tenant whose office this is, or null for a shared room. */
  ownerId: string | null;
  doorState: "open" | "ask" | "closed";
  /** What hangs behind the call (src/lib/wallpapers.ts); null is a plain wall. */
  wallpaper: string | null;
  /**
   * The owner's current name and picture, read live so a personal office
   * follows a rename. Null for shared rooms.
   */
  ownerName: string | null;
  ownerAvatarUrl: string | null;
};

/** Office columns plus the owner's live name and picture; see Office. */
const officeWithOwner = {
  ...getTableColumns(offices),
  ownerName: users.name,
  ownerAvatarUrl: users.avatarUrl,
  ownerEmail: users.email,
};

/** An office row as the client sees it: the owner's email stays server-side. */
function officeForClient<T extends { ownerEmail: string | null; ownerAvatarUrl: string | null }>(
  row: T
): Omit<T, "ownerEmail"> {
  const { ownerEmail, ...office } = row;
  return { ...office, ownerAvatarUrl: resolvedAvatarUrl({ email: ownerEmail, avatarUrl: row.ownerAvatarUrl }) };
}

export type ActionResult<T = void> = {
  success: boolean;
  data?: T;
  error?: string;
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Whether `userId` runs the workspace: its owner, or a member with the admin
 * role. Admins manage rooms exactly as the owner does. Synchronous, so the
 * check and the write share one transaction and a demotion or ownership
 * transfer can't land in between.
 */
function canManageWorkspace(
  tx: Transaction,
  userId: string,
  workspaceId: string
): boolean {
  return hasAccess(tx, userId, workspaceId, "admin");
}

/**
 * Check if user is a member of a workspace
 */
async function isWorkspaceMember(
  userId: string,
  workspaceId: string
): Promise<boolean> {
  return hasAccess(db, userId, workspaceId, "read");
}

/**
 * Create a new office in a workspace
 */
export async function createOffice(
  formData: FormData
): Promise<ActionResult<{ id: string }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const name = formData.get("name") as string;
  const workspaceId = formData.get("workspaceId") as string;
  const forUserId = formData.get("forUserId");

  // A room for a person is named after them, so it needs no name; giving one
  // to a visitor makes them a tenant.
  if (forUserId !== null && forUserId !== "") {
    const roomFor = roomForSchema.safeParse({ workspaceId, forUserId });
    if (!roomFor.success) {
      return { success: false, error: "Choose who the room is for" };
    }
    return createRoomFor(user.id, roomFor.data.workspaceId, roomFor.data.forUserId);
  }

  const parsed = createOfficeSchema.safeParse({ name, workspaceId });
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }

  try {
    const officeId = nanoid();
    const created = db.transaction((tx) => {
      if (!canManageWorkspace(tx, user.id, workspaceId)) return false;

      // Put the new office last.
      const existingOffices = tx
        .select()
        .from(offices)
        .where(eq(offices.workspaceId, workspaceId))
        .all();
      const maxSortOrder = existingOffices.reduce(
        (max, office) => Math.max(max, office.sortOrder),
        0
      );

      tx.insert(offices)
        .values({
          id: officeId,
          name: parsed.data.name,
          workspaceId,
          sortOrder: maxSortOrder + 1,
        })
        .run();
      return true;
    });
    if (!created) {
      return { success: false, error: "Only the workspace owner or an admin can create offices" };
    }

    revalidatePath("/");
    return { success: true, data: { id: officeId } };
  } catch (error) {
    console.error("Failed to create office:", error);
    return { success: false, error: "Failed to create office" };
  }
}

/**
 * Get all offices for a workspace
 */
export async function getOffices(workspaceId: string): Promise<Office[]> {
  const user = await getCurrentUser();
  if (!user) {
    return [];
  }

  // Verify user is a member
  const isMember = await isWorkspaceMember(user.id, workspaceId);
  if (!isMember) {
    return [];
  }

  const rows = await db
    .select(officeWithOwner)
    .from(offices)
    .leftJoin(users, eq(users.id, offices.ownerId))
    .where(eq(offices.workspaceId, workspaceId))
    .orderBy(asc(offices.sortOrder));
  return rows.map(officeForClient);
}

/**
 * Give a member a room of their own. A visitor becomes a tenant; someone who
 * already has a room is refused rather than given a second one.
 */
async function createRoomFor(
  actorId: string,
  workspaceId: string,
  forUserId: string
): Promise<ActionResult<{ id: string }>> {
  if (!workspaceId) {
    return { success: false, error: "Workspace is required" };
  }
  try {
    const result = db.transaction((tx): ActionResult<{ id: string }> => {
      if (!canManageWorkspace(tx, actorId, workspaceId)) {
        return { success: false, error: "Only the workspace owner or an admin can create offices" };
      }
      const member = membershipRow(tx, workspaceId, forUserId);
      if (!member) {
        return { success: false, error: "They are not a member of this workspace" };
      }
      const existing = tx
        .select({ id: offices.id })
        .from(offices)
        .where(and(eq(offices.workspaceId, workspaceId), eq(offices.ownerId, forUserId)))
        .get();
      if (existing) {
        return { success: false, error: `${member.name} already has a room` };
      }
      tx.update(workspaceMembers)
        .set({ tenancy: "tenant" })
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, forUserId)))
        .run();
      const id = ensureTenantOffice(tx, { workspaceId, userId: forUserId, name: member.name });
      return { success: true, data: { id } };
    });
    if (result.success) revalidatePath("/");
    return result;
  } catch (error) {
    console.error("Failed to create a room for a member:", error);
    return { success: false, error: "Failed to create office" };
  }
}

/**
 * Members without a room of their own, for the owner choosing who a new room
 * is for. Only those who run the workspace, since only they create rooms.
 */
export async function getWorkspaceVisitors(workspaceId: string): Promise<{ id: string; name: string }[]> {
  const user = await getCurrentUser();
  if (!user || !idSchema.safeParse(workspaceId).success) return [];
  const members = activeMemberships(db);
  return db.transaction((tx) =>
    canManageWorkspace(tx, user.id, workspaceId)
      ? tx
          .select({ id: users.id, name: users.name })
          .from(members)
          .innerJoin(users, eq(users.id, members.userId))
          .where(and(eq(members.workspaceId, workspaceId), eq(members.tenancy, "visitor")))
          .orderBy(asc(users.name))
          .all()
      : []
  );
}

/**
 * Get a specific office by ID
 */
export async function getOffice(
  officeId: string
): Promise<ActionResult<Office>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const [office] = await db
    .select(officeWithOwner)
    .from(offices)
    .leftJoin(users, eq(users.id, offices.ownerId))
    .where(eq(offices.id, officeId))
    .limit(1);

  if (!office) {
    return { success: false, error: "Office not found" };
  }

  // Verify user is a member of the workspace
  const isMember = await isWorkspaceMember(user.id, office.workspaceId);
  if (!isMember) {
    return { success: false, error: "Not a member of this workspace" };
  }

  return { success: true, data: officeForClient(office) };
}

/**
 * Update an office: a shared room's name, anyone's description, and the sign on
 * a person's door. One action and one transaction, so a dialog that changes two
 * of them cannot land half of it and then report that the save failed.
 *
 * Whoever runs the workspace may update any room. The tenant of a personal
 * room may also update their own room's sign and description through this
 * same save — the room settings dialog is the one place a sign changes —
 * but nothing wider: a person's room is named after them, and other rooms
 * are not theirs to relabel.
 */
export async function updateOffice(officeId: string, data: RoomPatch): Promise<ExtensionResult> {
  const user = await getCurrentUser();
  if (!user) return failure("unauthenticated", "Not authenticated");
  if (!idSchema.safeParse(officeId).success) return failure("not_found", "Office not found");
  const parsed = updateOfficeSchema.safeParse(data);
  if (!parsed.success) return failure("validation", parsed.error.issues[0].message);
  const patch = parsed.data;
  const fields = (["name", "description", "placeWord", "occupancyVisibility"] as const).filter(field => patch[field] !== undefined);
  if (!fields.length && !patch.extensions) return failure("validation", "Nothing to update");
  try {
    const result = db.transaction((tx): ExtensionResult => {
      const authority = roomAuthority(tx, user.id, officeId);
      if (!authority) return failure("forbidden", "Only the workspace owner or an admin can update offices");
      const { office, role } = authority;
      const manages = role === "owner" || role === "admin";
      if (!manages && !(office.ownerId === user.id && patch.name === undefined)) return failure("forbidden", "Only the workspace owner or an admin can update offices");
      if (office.ownerId && patch.name !== undefined) return failure("validation", "A person's office is named after them");
      if (!office.ownerId && patch.placeWord !== undefined) return failure("validation", "A shared room goes by its name, not a sign");
      if (patch.extensions && !roomExtensionsEnabled()) return failure("disabled", "Room extensions are temporarily unavailable. Your saved choices are kept.");
      if (Object.keys(patch.baselines ?? {}).length !== fields.length || fields.some(field => !patch.baselines?.[field])) return failure("validation", "Refresh the room and review your changes before saving.");
      const conflicts: string[] = fields.filter(field => {
        const baseline = patch.baselines![field]!;
        return baseline.value !== office[field] || baseline.revision !== office[`${field}Revision`];
      });
      if (patch.extensions && patch.extensions.expectedExtensionsRevision !== office.extensionsRevision) conflicts.push("extensions");
      if (conflicts.length) {
        const current = readRoomExtensions(tx, user.id, officeId);
        return current.success ? conflict(current.data, conflicts) : current;
      }
      // Validate and apply extensions before ordinary writes. A refused patch changes nothing.
      if (patch.extensions) {
        const changed = applySelectionDiff(tx, officeId, office.extensionsRevision, patch.extensions.selections);
        if (!changed.success) return changed;
      }
      const updates: Partial<typeof offices.$inferInsert> = {};
      for (const field of fields) {
        const value = patch[field]!;
        if (office[field] !== value) {
          Object.assign(updates, { [field]: value, [`${field}Revision`]: office[`${field}Revision`] + 1 });
        }
      }
      if (Object.keys(updates).length) tx.update(offices).set(updates).where(eq(offices.id, officeId)).run();
      return readRoomExtensions(tx, user.id, officeId);
    });
    if (result.success) {
      // The commit is already final. A failed refresh must not turn it into a failed save.
      try { revalidatePath("/"); } catch { /* a later read refreshes the committed room */ }
    }
    return result;
  } catch (cause) { return unexpectedFailure("save", officeId,cause); }
}

/**
 * Delete an office
 */
export async function deleteOffice(officeId: string): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  try {
    // Read, decide and write in one synchronous transaction: whether a room's
    // tenant may lose it depends on their role at this moment.
    const result = db.transaction((tx): ActionResult => {
      const office = tx.select().from(offices).where(eq(offices.id, officeId)).get();
      if (!office) {
        return { success: false, error: "Office not found" };
      }
      if (!canManageWorkspace(tx, user.id, office.workspaceId)) {
        return { success: false, error: "Only the workspace owner or an admin can delete offices" };
      }

      if (office.ownerId) {
        // Someone who runs the workspace must be a tenant (a CHECK says so),
        // and a tenant always has a room, so their room cannot go while they
        // hold that role. Losing it makes them a visitor: still a member, and
        // in other rooms by invitation or an accepted knock.
        const released = releaseTenantOffice(tx, { workspaceId: office.workspaceId, userId: office.ownerId });
        if (!released.released) {
          return {
            success: false,
            error: `${released.runsWorkspace} runs this workspace, and anyone who does always keeps a room. Change their role first.`,
          };
        }
      } else {
        tx.delete(offices).where(eq(offices.id, officeId)).run();
      }
      return { success: true };
    });
    if (!result.success) {
      return result;
    }

    // End any call still running in the deleted office, now and again later
    // in case LiveKit is briefly unavailable.
    const rooms = [getOfficeRoomName(officeId)];
    await closeRooms(rooms).catch((error) => {
      console.error("Failed to close a deleted office's room:", error);
    });
    scheduleRoomClosures(rooms);
    revalidatePath("/");
    return { success: true };
  } catch (error) {
    console.error("Failed to delete office:", error);
    return { success: false, error: "Failed to delete office" };
  }
}

const doorStateSchema = z.enum(["open", "ask", "closed"]);

/**
 * Set the door on your own office: open lets anyone walk in, ask requires an
 * accepted knock, closed turns knocks away.
 *
 * A door is personal, so only the tenant whose office it is may change it, not
 * an owner or admin. Shared rooms have no door and are always open.
 */
export async function setDoorState(officeId: string, doorState: string): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  if (!idSchema.safeParse(officeId).success) {
    return { success: false, error: "Office not found" };
  }
  const parsed = doorStateSchema.safeParse(doorState);
  if (!parsed.success) {
    return { success: false, error: "Door must be open, ask, or closed" };
  }

  try {
    // Check ownership and write in one synchronous transaction, so the office
    // cannot change hands or disappear between the check and the update.
    const result = db.transaction((tx): ActionResult => {
      const office = tx.select().from(offices).where(eq(offices.id, officeId)).get();
      // The door stays yours to set once rooms close, as the room's other
      // settings do; a suspended workspace freezes it with everything else.
      if (!office || !hasAccess(tx, user.id, office.workspaceId, "read")) {
        return { success: false, error: "Office not found" };
      }
      if (office.ownerId === null) {
        return { success: false, error: "A shared room is always open and has no door" };
      }
      if (office.ownerId !== user.id) {
        return { success: false, error: "You can only set the door on your own office" };
      }
      tx.update(offices).set({ doorState: parsed.data }).where(eq(offices.id, officeId)).run();
      // Opening or closing the door answers everyone waiting at it, now, so
      // setting it back to ask first later cannot bring their knocks back.
      // Only live knocks: a lapsed one is nobody waiting, and accepting it
      // would hand out an admission nobody asked the tenant for.
      // Once the workspace's rooms are closed nobody can be let in, so opening
      // the door turns them away too, as answerKnock would.
      if (parsed.data !== "ask") {
        const now = new Date();
        const letIn = parsed.data === "open" && hasAccess(tx, user.id, office.workspaceId, "call");
        tx.update(knocks)
          .set({ status: letIn ? "accepted" : "declined", respondedAt: now })
          .where(and(
            eq(knocks.officeId, officeId),
            eq(knocks.status, "pending"),
            gt(knocks.createdAt, new Date(now.getTime() - KNOCK_TTL_MS))
          ))
          .run();
      }
      // Closing also ends the admissions it gave earlier: closing is the later,
      // stronger signal, so setting the door back to ask first does not let
      // those people walk straight in.
      if (parsed.data === "closed") {
        const now = new Date();
        tx.update(knocks)
          .set({ status: "declined", respondedAt: now })
          .where(and(
            eq(knocks.officeId, officeId),
            eq(knocks.status, "accepted"),
            gt(knocks.respondedAt, new Date(now.getTime() - ADMISSION_WINDOW_MS))
          ))
          .run();
      }
      return { success: true };
    });
    if (!result.success) return result;

    revalidatePath("/");
    return { success: true };
  } catch (error) {
    console.error("Failed to set door state:", error);
    return { success: false, error: "Failed to set door state" };
  }
}

/**
 * Hang one of the bundled wallpapers in a room, or take the wallpaper down
 * (null). An uploaded picture goes through its own route, which carries the
 * file. The same people as the room's other settings: its tenant, and whoever
 * runs the workspace.
 */
export async function setRoomWallpaper(officeId: string, wallpaper: string | null): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return { success: false, error: "Your session expired. Sign in again." };
  if (!idSchema.safeParse(officeId).success) return { success: false, error: "Office not found" };
  if (!isPickableWallpaper(wallpaper)) return { success: false, error: "Pick one of the wallpapers." };

  try {
    const result = db.transaction((tx) => {
      const authority = roomAuthority(tx, user.id, officeId);
      if (!authority) return { success: false as const, error: "Office not found" };
      if (!canControlRoom(authority, user.id)) {
        return { success: false as const, error: "Only the person whose room it is, or whoever runs the workspace, can change its wallpaper." };
      }
      return { success: true as const, replaced: swapWallpaper(tx, officeId, wallpaper) };
    });
    if (!result.success) return result;
    await discardWallpaper(officeId, result.replaced);
    revalidatePath("/");
    return { success: true };
  } catch (error) {
    console.error("Failed to change a room's wallpaper:", error);
    return { success: false, error: "The wallpaper could not be saved. Please try again." };
  }
}

/** What anyone passing a room can see of it. Tuning persists even in an empty room. */
export async function getOfficeDoors(workspaceId: string): Promise<Record<string, {
  doorState: Office["doorState"];
  wallpaper: string | null;
  radioOn?: true;
}>> {
  const user = await getCurrentUser();
  if (!user) return {};
  const { can } = workspaceAccess(db, user.id, workspaceId);
  if (!can.read) return {};

  const rows = db
    .select({ id: offices.id, doorState: offices.doorState, wallpaper: offices.wallpaper })
    .from(offices)
    .where(eq(offices.workspaceId, workspaceId))
    .all();
  return Object.fromEntries(rows.map(({ id, doorState, wallpaper }) => [
    id, { doorState, wallpaper, ...(can.call && radioOnAir(id) && { radioOn: true as const }) },
  ]));
}

/** How many moves one person may make in a minute. */
const MOVES_PER_MINUTE = 20;
const recentMoves = new Map<string, number[]>();

/** Whether this mover is under the limit, counting this move if so. */
function takeMove(actorId: string, now = Date.now()): boolean {
  const recent = (recentMoves.get(actorId) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= MOVES_PER_MINUTE) {
    recentMoves.set(actorId, recent);
    return false;
  }
  recentMoves.set(actorId, [...recent, now]);
  return true;
}

const moveSchema = z.object({ userId: z.string().min(1).max(64), officeId: z.string().min(1).max(64) });

/**
 * Move someone who is in a call to another room of the workspace: an owner
 * or admin only, and only into a room the person could walk into themselves
 * (a shared room, an open door, or their own office). A door is its
 * tenant's call, so a knock-first or closed office is never a target.
 *
 * Their tab does the walking: the server asks each of their sessions to move
 * (`askSessionsToMove`), and the tab joins the new room through the token
 * route, which checks the door again.
 */
export async function moveMemberToOffice(userId: string, officeId: string): Promise<ActionResult> {
  const actor = await getCurrentUser();
  if (!actor) return { success: false, error: "Your session expired. Sign in again." };
  const input = moveSchema.safeParse({ userId, officeId });
  if (!input.success) return { success: false, error: "Pick someone and a room." };
  if (userId === actor.id) return { success: false, error: "Walk into the room yourself." };

  const plan = db.transaction((tx) => {
    const office = tx.select({
      id: offices.id, workspaceId: offices.workspaceId, name: offices.name, ownerId: offices.ownerId,
      placeWord: offices.placeWord, doorState: offices.doorState, ownerName: users.name,
    }).from(offices).leftJoin(users, eq(users.id, offices.ownerId)).where(eq(offices.id, officeId)).get();
    // A room in a workspace you do not run does not exist for this.
    if (!office || !canManageWorkspace(tx, actor.id, office.workspaceId)) {
      return { error: "Only the owner or an admin can move people." } as const;
    }
    // Moving someone puts them in a call, so they must be allowed in its calls.
    const member = hasAccess(tx, userId, office.workspaceId, "call") ? membershipRow(tx, office.workspaceId, userId) : undefined;
    if (!member) return { error: "They are not in this workspace." } as const;
    if (!canMoveInto(office, userId)) {
      return { error: `${member.name} could not walk into ${officeTitle(office)} themselves, so they cannot be moved there.` } as const;
    }
    const rooms = tx.select({ id: offices.id }).from(offices).where(eq(offices.workspaceId, office.workspaceId)).all()
      .map((room) => getOfficeRoomName(room.id));
    return { office, name: member.name, rooms } as const;
  });
  if ("error" in plan) return { success: false, error: plan.error };
  if (!takeMove(actor.id)) return { success: false, error: "That is a lot of moves. Give it a minute." };

  const title = officeTitle(plan.office);
  const { found, told, unchecked } = await askSessionsToMove(userId, plan.rooms, { type: "move", officeId: plan.office.id, name: title, by: actor.name });
  const target = getOfficeRoomName(plan.office.id);
  if (found.length === 0) {
    return unchecked.length > 0
      ? { success: false, error: `Could not check where ${plan.name} is. Try again.` }
      : { success: false, error: `${plan.name} is not in a room right now.` };
  }
  if (found.every((room) => room === target)) return { success: false, error: `${plan.name} is already in ${title}.` };
  if (told.length === 0) return { success: false, error: `Could not reach ${plan.name}. Try again.` };
  return { success: true };
}
