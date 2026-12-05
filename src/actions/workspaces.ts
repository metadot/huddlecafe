"use server";

import { db } from "@/lib/db";
import { workspaces, workspaceMembers, users, offices, knocks, refusalEvents } from "@/lib/db/schema";
import { inviteLanding } from "@/lib/invite-landing";
import { createHash } from "node:crypto";
import { withEntryFeedback, unexpectedEntryFailure } from "@/lib/stage5-feedback";
import { eq, and, inArray, isNull, ne, or } from "drizzle-orm";
import { ensureTenantOffice, releaseTenantOffice } from "@/lib/db/tenancy";
import { transferWorkspaceOwner } from "@/lib/db/workspace-owner";
import { nanoid } from "nanoid";
import { generateWorkspaceId } from "@/lib/ids";
import { isSlug, MAX_SLUG_LENGTH, slugify, uniqueSlug, workspacePath } from "@/lib/slug";
import { isThemeId } from "@/lib/themes";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import {
  activeMemberCount,
  activeMemberCounts,
  activeMemberships,
  hasAccess,
  memberWorkspaces,
  membershipRow,
  workspaceAccess,
  type WorkspaceRole,
  type WorkspaceTenancy,
} from "@/lib/access";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { readInstanceSettings } from "@/lib/instance-settings";
import { workspaceCreationRefusal, type CreationRefusal } from "@/lib/workspace-creation";
import {
  closeRooms,
  scheduleRoomClosures,
  disconnectFromWorkspaceRooms,
  scheduleFollowUpDisconnects,
} from "@/lib/livekit/eviction";
import { scheduleWorkspaceCallEnforcement } from "@/lib/livekit/workspace-effects";
import { getOfficeRoomName } from "@/lib/livekit";
import { revalidatePath } from "next/cache";

/** Sanitizes a name by removing invalid characters and normalizing whitespace */
function sanitizeName(value: string): string {
  return value
    .trim()
    // Remove characters that aren't letters, numbers, emojis, or allowed punctuation
    .replace(/[^\p{L}\p{N}\p{Emoji}\s\-_&'.,!]/gu, "")
    // Collapse multiple spaces into single space
    .replace(/\s+/g, " ")
    .trim();
}

const createWorkspaceSchema = z.object({
  name: z
    .string()
    .transform(sanitizeName)
    .refine((val) => val.length >= 1, "Name is required")
    .refine((val) => val.length <= 50, "Name must be 50 characters or less"),
});

export type WorkspaceWithMemberCount = {
  id: string;
  name: string;
  slug: string;
  inviteCode: string;
  accessMode: "invite_only" | "public";
  /** The palette the workspace is drawn in; see src/lib/themes.ts. */
  theme: string;
  /** The current user's own palette in this workspace, or null to follow `theme`. */
  myTheme: string | null;
  /** What someone who joins by the invite link becomes. */
  defaultTenancy: WorkspaceTenancy;
  ownerId: string;
  createdAt: Date;
  memberCount: number;
  isOwner: boolean;
  role: WorkspaceRole | null;
};

export type ActionResult<T = void> = {
  success: boolean;
  data?: T;
  error?: string;
  /** Why it was refused, for the few refusals a caller tells apart. */
  code?: CreationRefusal["code"] | "WORKSPACE_FULL";
};

export type { WorkspaceRole, WorkspaceTenancy } from "@/lib/access";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];


/**
 * Whether `candidate` is already spoken for. A slug has to clear two
 * namespaces, not one: `resolveWorkspace` tries slugs and then legacy ids, so
 * a slug equal to another workspace's id would quietly capture every old link
 * to it. Ids generated today are `0x` + uppercase hex and can never collide,
 * but seeded and imported ids are slug-shaped, so both namespaces are checked.
 */
function slugTaken(tx: Transaction, candidate: string, exceptId?: string): boolean {
  // One query, excluding the caller's own row in SQL rather than after the
  // fetch, so a second matching row cannot hide behind a single-row read. The
  // id comparison is exact because URL resolution is: a lowercase slug can
  // only ever capture a lowercase id.
  const mine = exceptId ?? "";
  const row = tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        ne(workspaces.id, mine),
        or(eq(workspaces.slug, candidate), eq(workspaces.id, candidate))
      )
    )
    .get();
  return Boolean(row);
}

/**
 * A slug no other workspace holds. Synchronous, for use inside the
 * transaction that writes it, so two creations can't pick the same one.
 */
function freeSlug(tx: Transaction, name: string, exceptId?: string): string {
  return uniqueSlug(name, (candidate) => slugTaken(tx, candidate, exceptId));
}

/** Refresh every route that renders a workspace under its current slug. */
function revalidateWorkspace(slug: string | null | undefined) {
  revalidatePath("/");
  if (slug) revalidatePath(workspacePath(slug), "layout");
}

/** The workspace's current URL key, for revalidating its routes. */
async function currentSlug(workspaceId: string): Promise<string | null> {
  const [row] = await db
    .select({ slug: workspaces.slug })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return row?.slug ?? null;
}

/**
 * The workspace if `userId` currently owns it. Synchronous, for use inside a
 * transaction, so an ownership transfer can't land between check and write.
 */
function ownedWorkspace(tx: Transaction, workspaceId: string, userId: string) {
  const workspace = tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get();
  return actorRole(tx, workspace, userId) === "owner" ? workspace : null;
}

/**
 * The workspace if `userId` currently runs it, as its owner or an admin. Admins
 * can do everything the owner can except demote or remove an admin, hand over
 * ownership, and delete the workspace; the one role change an admin may make
 * is user to admin. Synchronous, like `ownedWorkspace`.
 */
function managedWorkspace(tx: Transaction, workspaceId: string, userId: string) {
  const workspace = tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get();
  const role = actorRole(tx, workspace, userId);
  return workspace && (role === "owner" || role === "admin") ? workspace : null;
}

/**
 * A member's role as stored, whatever their account's state: for the member
 * being changed. Synchronous, for use inside a transaction.
 */
function memberRole(
  tx: Transaction,
  workspace: { id: string; ownerId: string } | undefined,
  userId: string
): WorkspaceRole | null {
  if (!workspace) return null;
  return membershipRow(tx, workspace.id, userId)?.role ?? null;
}

/**
 * The acting user's role, or null when they may not act in the workspace at
 * all (src/lib/access: not a member, deactivated, or the workspace suspended).
 */
function actorRole(
  tx: Transaction,
  workspace: { id: string; ownerId: string } | undefined,
  userId: string
): WorkspaceRole | null {
  if (!workspace) return null;
  const access = workspaceAccess(tx, userId, workspace.id);
  return access.ok ? access.role : null;
}

/**
 * Create a new workspace
 */
export async function createWorkspace(
  formData: FormData
): Promise<ActionResult<{ id: string; slug: string }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const name = formData.get("name") as string;
  const parsed = createWorkspaceSchema.safeParse({ name });

  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }

  try {
    // Refused before the write lock is taken when the answer is already no;
    // the transaction below asks again, and its answer is the one that counts.
    const early = workspaceCreationRefusal(db, user, readInstanceSettings(db));
    if (early) return { success: false, code: early.code, error: early.error };

    const workspaceId = generateWorkspaceId();
    const inviteCode = nanoid(10);
    const commonRoomId = nanoid();

    // One transaction: picking a free slug and claiming it must not be
    // separated by an await, or two creations with the same name collide. The
    // install's rules are read in it too, so two creations at once cannot both
    // fit under a cap of one more.
    const created = db.transaction((tx): { slug: string } | CreationRefusal => {
      const refusal = workspaceCreationRefusal(tx, user, readInstanceSettings(tx));
      if (refusal) return refusal;
      const chosen = freeSlug(tx, parsed.data.name);
      tx.insert(workspaces).values({
        id: workspaceId,
        name: parsed.data.name,
        slug: chosen,
        inviteCode,
        ownerId: user.id,
        createdBy: user.id,
        firstTeamPending: true,
      }).run();
      tx.insert(workspaceMembers).values({
        workspaceId,
        userId: user.id,
        role: "owner",
      }).run();
      // Every workspace opens with somewhere shared to drop in...
      tx.insert(offices).values({
        id: commonRoomId,
        name: "Common Room",
        workspaceId,
        sortOrder: 0,
      }).run();
      // The room exists only now, so the workspace points at it afterwards.
      tx.update(workspaces).set({ defaultOfficeId: commonRoomId }).where(eq(workspaces.id, workspaceId)).run();
      // ...and the owner, who is always a tenant, gets their own room.
      ensureTenantOffice(tx, { workspaceId, userId: user.id, name: user.name });
      return { slug: chosen };
    }, { behavior: "immediate" });
    if ("code" in created) return { success: false, code: created.code, error: created.error };

    revalidatePath("/");
    return { success: true, data: { id: workspaceId, slug: created.slug } };
  } catch (error) {
    console.error("Failed to create workspace:", error);
    return { success: false, error: "Failed to create workspace" };
  }
}

/**
 * Join a workspace via invite code
 */
export async function joinWorkspaceByInvite(
  inviteCode: string,
  reference?: string,
): Promise<ActionResult<{ id: string; slug: string; joined: boolean; destination: string }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  try {
    // Look up the code and add the membership in one synchronous transaction,
    // so a join can't use a code that a removal rotated in the meantime.
    const workspace = db.transaction((tx) => {
      // The session await is not authority for a later writing transaction.
      const actor = tx.select().from(users).where(eq(users.id, user.id)).get();
      if (actor?.status !== "active") return null;
      const found = tx
        .select()
        .from(workspaces)
        .where(eq(workspaces.inviteCode, inviteCode))
        .get();
      if (!found) return null;
      // A suspended workspace takes nobody new; its members keep what they have.
      if (found.suspendedAt) return null;
      // A member limit counts active members; someone already in takes no new seat.
      if (found.memberLimit !== null && !membershipRow(tx, found.id, user.id)
        && activeMemberCount(tx, found.id) >= found.memberLimit) {
        const now = new Date();
        const inviteFingerprint = createHash("sha256").update(inviteCode).digest("hex");
        tx.insert(refusalEvents).values({
          id: nanoid(), workspaceId: found.id, requesterId: user.id,
          inviteFingerprint,
          utcDay: now.toISOString().slice(0, 10), attemptedAt: now,
          expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
        }).onConflictDoUpdate({
          target: [refusalEvents.workspaceId, refusalEvents.requesterId, refusalEvents.utcDay],
          // A new attempt through today's current link can replace an obsolete
          // fingerprint, but never the original identity, lifetime or manifest.
          set: { inviteFingerprint, nextEligibleAt: new Date(0) },
          setWhere: isNull(refusalEvents.notificationId),
        }).run();
        return "full" as const;
      }

      const joined = tx.insert(workspaceMembers)
        .values({ workspaceId: found.id, userId: user.id, role: "user", tenancy: found.defaultTenancy })
        .onConflictDoNothing()
        .run().changes > 0;
      // A team invites colleagues and a class invites students, so what a new
      // member becomes is the workspace's own setting (`defaultTenancy`,
      // "tenant" unless its owner says otherwise). An existing member keeps
      // the membership they have, tenancy included: a visitor who opens this
      // link again stays a visitor, and a tenant keeps their room.
      const membership = membershipRow(tx, found.id, user.id);
      if (membership?.tenancy === "tenant") {
        ensureTenantOffice(tx, { workspaceId: found.id, userId: user.id, name: user.name });
      }
      return { ...found, joined };
    }, { behavior: "immediate" });

    if (!workspace) {
      return { success: false, error: "Invalid invite code" };
    }
    if (workspace === "full") {
      return { success: false, code: "WORKSPACE_FULL", error: "This workspace has no free seats. Ask whoever sent the invite to make room." };
    }

    revalidatePath("/");
    return { success: true, data: {
      id: workspace.id, slug: workspace.slug, joined: workspace.joined,
      destination: workspace.joined ? inviteLanding(db, user.id, workspace.id) : workspacePath(workspace.slug),
    } };
  } catch (error) {
    unexpectedEntryFailure("join-workspace", "WORKSPACE_JOIN_UNAVAILABLE", "Failed to join workspace", error, reference, { result: "unknown", recovery: "read-first" });
    return { success: false, error: "Failed to join workspace" };
  }
}

/**
 * Get all workspaces for the current user
 */
export async function getMyWorkspaces(): Promise<WorkspaceWithMemberCount[]> {
  const user = await getCurrentUser();
  if (!user) {
    return [];
  }

  const mine = memberWorkspaces(db, user.id);
  const counts = activeMemberCounts(db, mine.map(({ workspace }) => workspace.id));
  return mine.map(({ workspace, theme, role }) => ({
    ...workspace,
    myTheme: theme ?? null,
    memberCount: counts.get(workspace.id) ?? 0,
    isOwner: workspace.ownerId === user.id,
    role,
  }));
}

/**
 * Get a specific workspace by ID
 */
export async function getWorkspace(
  workspaceId: string
): Promise<ActionResult<WorkspaceWithMemberCount>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const access = workspaceAccess(db, user.id, workspaceId);
  const membership = access.ok ? membershipRow(db, workspaceId, user.id) : undefined;
  if (!access.ok || !membership) {
    return { success: false, error: "Not a member of this workspace" };
  }

  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);

  if (!workspace) {
    return { success: false, error: "Workspace not found" };
  }

  return {
    success: true,
    data: {
      ...workspace,
      myTheme: membership.theme ?? null,
      memberCount: activeMemberCount(db, workspaceId),
      isOwner: workspace.ownerId === user.id,
      role: access.role,
    },
  };
}

/**
 * Resolve a `/workspace/<segment>` URL. `segment` is normally a slug; links
 * saved before slugs existed carry the opaque key instead, so those still
 * resolve and the page redirects to the canonical URL.
 */
export async function resolveWorkspace(
  segment: string
): Promise<ActionResult<WorkspaceWithMemberCount & { canonical: boolean }>> {
  const [found] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.slug, segment))
    .limit(1);

  const [legacy] = found
    ? []
    : await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, segment)).limit(1);

  const workspaceId = found?.id ?? legacy?.id;
  const result = workspaceId ? await getWorkspace(workspaceId) : null;
  // Slugs are guessable in a way the old opaque keys were not, so a
  // non-member gets the same answer as someone asking about a workspace that
  // does not exist. Callers redirect to "/" either way.
  if (!result || !result.success || !result.data) {
    return { success: false, error: "Workspace not found" };
  }
  return { success: true, data: { ...result.data, canonical: Boolean(found) } };
}

const slugSchema = z.object({
  slug: z
    .string()
    .transform((value) => slugify(value))
    .refine((value) => value.length > 0, "Use at least one letter or number")
    .refine(isSlug, `Use lowercase letters, numbers and hyphens (max ${MAX_SLUG_LENGTH} characters)`),
});

/**
 * Change a workspace's URL (owner or admin). The old URL stops working, so this
 * is deliberately a separate action from renaming.
 */
export async function updateWorkspaceSlug(
  workspaceId: string,
  formData: FormData
): Promise<ActionResult<{ slug: string }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const parsed = slugSchema.safeParse({ slug: String(formData.get("slug") ?? "") });
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }

  try {
    // Check ownership, uniqueness and write in one synchronous transaction, so
    // two workspaces can't claim the same URL.
    const result = db.transaction((tx): ActionResult<{ slug: string }> => {
      const workspace = managedWorkspace(tx, workspaceId, user.id);
      if (!workspace) {
        return { success: false, error: "Only owners and admins can change the workspace URL" };
      }
      if (workspace.slug === parsed.data.slug) {
        return { success: true, data: { slug: workspace.slug } };
      }
      if (slugTaken(tx, parsed.data.slug, workspaceId)) {
        return { success: false, error: "That URL is already taken. Try another." };
      }
      tx.update(workspaces).set({ slug: parsed.data.slug }).where(eq(workspaces.id, workspaceId)).run();
      return { success: true, data: { slug: parsed.data.slug } };
    }, { behavior: "immediate" });

    if (result.success && result.data) {
      revalidateWorkspace(result.data.slug);
    }
    return result;
  } catch (error) {
    console.error("Failed to update workspace URL:", error);
    return { success: false, error: "Failed to update the workspace URL" };
  }
}

/**
 * Get members of a workspace
 */
export async function getWorkspaceMembers(workspaceId: string) {
  const user = await getCurrentUser();
  if (!user) {
    return [];
  }

  // Only someone who can read the workspace sees who is in it.
  if (!hasAccess(db, user.id, workspaceId, "read")) {
    return [];
  }

  const m = activeMemberships(db);
  const members = await db
    .select({ user: users, role: m.memberRole, tenancy: m.tenancy, joinedAt: m.joinedAt })
    .from(m)
    .innerJoin(users, eq(m.userId, users.id))
    .where(eq(m.workspaceId, workspaceId));

  return members.map(({ user, role, tenancy, joinedAt }) => ({
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: resolvedAvatarUrl(user),
    role,
    tenancy,
    joinedAt,
  }));
}

/**
 * Regenerate invite code for a workspace (owner or admin)
 */
export async function regenerateInviteCode(
  workspaceId: string,
  reference?: string,
): Promise<ActionResult<{ inviteCode: string }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  try {
    // Owners and admins (admins remove members, so they can also rotate the
    // code). Check and write in one synchronous transaction, so a removal or
    // demotion can't land in between.
    const result = db.transaction((tx): ActionResult<{ inviteCode: string }> => {
      const workspace = tx
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .get();
      // A missing workspace gets the same answer, so IDs can't be probed.
      const role = actorRole(tx, workspace, user.id);
      if (!workspace || (role !== "owner" && role !== "admin")) {
        return { success: false, error: "Only owners and admins can regenerate the invite code" };
      }
      const inviteCode = nanoid(10);
      tx.update(workspaces).set({ inviteCode }).where(eq(workspaces.id, workspaceId)).run();
      return { success: true, data: { inviteCode } };
    });
    if (result.success) {
      // Refreshing presentation cannot undo a committed replacement.
      try { revalidateWorkspace(await currentSlug(workspaceId)); }
      catch { console.warn("workspace_refresh_failed operation=replace_invite"); }
    }
    return result;
  } catch (error) {
    unexpectedEntryFailure("replace-invite-link", "INVITE_LINK_UNAVAILABLE", "Failed to regenerate invite code", error, reference, { result: "unknown", recovery: "read-first" });
    return { success: false, error: "Failed to regenerate invite code" };
  }
}

/**
 * Rename a workspace (owner or admin)
 */
export async function updateWorkspace(
  workspaceId: string,
  formData: FormData
): Promise<ActionResult<{ name: string }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const name = formData.get("name") as string;
  const parsed = createWorkspaceSchema.safeParse({ name });

  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }

  try {
    // Check and write in one synchronous transaction, so a demotion can't
    // land in between.
    const owned = db.transaction((tx) => {
      if (!managedWorkspace(tx, workspaceId, user.id)) return false;
      tx.update(workspaces)
        .set({ name: parsed.data.name })
        .where(eq(workspaces.id, workspaceId))
        .run();
      return true;
    });
    if (!owned) {
      return { success: false, error: "Only owners and admins can update the workspace" };
    }

    revalidateWorkspace(await currentSlug(workspaceId));
    return { success: true, data: { name: parsed.data.name } };
  } catch (error) {
    console.error("Failed to update workspace:", error);
    return { success: false, error: "Failed to update workspace" };
  }
}

/**
 * Set the default palette this workspace is drawn in.
 *
 * This is the default for every member; a member's own choice
 * (`updateMyTheme`) wins for them and is untouched by a change here. Same
 * permission as the rest of workspace settings, and the same one-transaction
 * check-then-write so a demotion cannot land in between. An unknown id is
 * rejected here rather than stored and quietly ignored at render.
 */
export async function updateWorkspaceTheme(
  workspaceId: string,
  theme: string
): Promise<ActionResult<{ theme: string }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  if (!isThemeId(theme)) {
    return { success: false, error: "That theme does not exist" };
  }

  try {
    const owned = db.transaction((tx) => {
      if (!managedWorkspace(tx, workspaceId, user.id)) return false;
      tx.update(workspaces)
        .set({ theme })
        .where(eq(workspaces.id, workspaceId))
        .run();
      return true;
    });
    if (!owned) {
      return { success: false, error: "Only owners and admins can change the theme" };
    }

    revalidateWorkspace(await currentSlug(workspaceId));
    return { success: true, data: { theme } };
  } catch (error) {
    console.error("Failed to update workspace theme:", error);
    return { success: false, error: "Failed to update the theme" };
  }
}

/**
 * Set the current member's own palette in a workspace, or clear it (`null`)
 * to follow the workspace's theme again.
 *
 * Any member may do this, and it touches only their own membership row: the
 * workspace theme stays the default for everyone who has not chosen. Same
 * one-transaction check-then-write as the workspace theme, so a removal
 * cannot land in between. An unknown id is rejected rather than stored.
 */
export async function updateMyTheme(
  workspaceId: string,
  theme: string | null
): Promise<ActionResult<{ theme: string | null }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  if (theme !== null && !isThemeId(theme)) {
    return { success: false, error: "That theme does not exist" };
  }

  try {
    const updated = db.transaction((tx) => {
      if (!hasAccess(tx, user.id, workspaceId, "read")) return false;
      tx.update(workspaceMembers)
        .set({ theme })
        .where(
          and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, user.id))
        )
        .run();
      return true;
    });
    if (!updated) {
      return { success: false, error: "Not a member of this workspace" };
    }

    revalidateWorkspace(await currentSlug(workspaceId));
    return { success: true, data: { theme } };
  } catch (error) {
    console.error("Failed to update personal theme:", error);
    return { success: false, error: "Failed to update the theme" };
  }
}

/**
 * Delete a workspace. Owner only, even though admins can do everything else:
 * it takes every room and its history with it.
 */
export async function deleteWorkspace(
  workspaceId: string
): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  try {
    // BEFORE DELETE triggers retain trusted room targets through token expiry.
    const deleted = db.transaction((tx) => {
      // A suspended workspace is kept as it is, so its owner can't delete it.
      if (!ownedWorkspace(tx, workspaceId, user.id)) {
        const found = tx.select({ ownerId: workspaces.ownerId, suspendedAt: workspaces.suspendedAt })
          .from(workspaces).where(eq(workspaces.id, workspaceId)).get();
        return found?.ownerId === user.id && found.suspendedAt ? "suspended" : null;
      }
      tx.delete(workspaces).where(eq(workspaces.id, workspaceId)).run();
      return true;
    }, { behavior: "immediate" });
    if (deleted === "suspended") {
      return { success: false, error: "This workspace is suspended, so it can't be deleted." };
    }
    if (!deleted) {
      return { success: false, error: "Only the owner can delete the workspace" };
    }
    try { scheduleWorkspaceCallEnforcement(workspaceId); }
    catch { console.error("Deleted workspace call cleanup will retry from durable targets."); }
    revalidatePath("/");
    return { success: true };
  } catch (error) {
    console.error("Failed to delete workspace:", error);
    return { success: false, error: "Failed to delete workspace" };
  }
}

/**
 * Remove a member from a workspace (owner or admin only)
 */
export async function removeWorkspaceMember(
  workspaceId: string,
  memberId: string
): Promise<ActionResult<{ disconnected: boolean }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  try {
    // Check and delete in one synchronous transaction so a concurrent
    // ownership transfer can't make this member the owner in between.
    const result = db.transaction((tx): ActionResult<{ removedOfficeIds: string[] }> => {
      const workspace = tx
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .get();

      const role = actorRole(tx, workspace, user.id);
      if (!workspace || (role !== "owner" && role !== "admin")) {
        return { success: false, error: "Only owners and admins can remove members" };
      }

      // Cannot remove the owner
      if (memberId === workspace.ownerId) {
        return { success: false, error: "Cannot remove the workspace owner" };
      }

      const targetRole = memberRole(tx, workspace, memberId);
      if (!targetRole) {
        return { success: false, error: "Member not found" };
      }
      // Only the owner unmakes admins (an admin may promote a user, never
      // demote or remove an admin), so two admins can never remove each other.
      if (targetRole === "admin" && role !== "owner") {
        return { success: false, error: "Only the owner can remove an admin" };
      }

      tx.delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.userId, memberId)
          )
        )
        .run();
      // Their knocks on doors here go too, so nobody can let in someone who
      // is no longer a member. (Knocks on their own office go with it below.)
      const workspaceOfficeIds = tx
        .select({ id: offices.id })
        .from(offices)
        .where(eq(offices.workspaceId, workspaceId));
      tx.delete(knocks)
        .where(and(eq(knocks.knockerId, memberId), inArray(knocks.officeId, workspaceOfficeIds)))
        .run();
      // A personal office belongs to its tenant, so it leaves with them. This
      // has to be explicit: removing a membership never deletes the user, so
      // the owner_id cascade (which is on users) does not fire here.
      const removedOfficeIds = tx
        .delete(offices)
        .where(and(eq(offices.workspaceId, workspaceId), eq(offices.ownerId, memberId)))
        .returning({ id: offices.id })
        .all()
        .map((office) => office.id);
      // The removed member already has the invite code; rotate it so they
      // can't rejoin with it.
      tx.update(workspaces)
        .set({ inviteCode: nanoid(10) })
        .where(eq(workspaces.id, workspaceId))
        .run();
      return { success: true, data: { removedOfficeIds } };
    });

    if (!result.success) {
      return { success: false, error: result.error };
    }

    // Anyone visiting their office is now in a room that no longer exists. End
    // the call now and again later, as deleting an office does.
    const removedRooms = (result.data?.removedOfficeIds ?? []).map(getOfficeRoomName);
    if (removedRooms.length > 0) {
      await closeRooms(removedRooms).catch((error) => {
        console.error("Failed to close a removed member's office:", error);
      });
      scheduleRoomClosures(removedRooms);
    }

    // A removed member can't get new tokens; also end a session that is live
    // now. A failure keeps the removal and is reported to the caller.
    const disconnected = await disconnectFromWorkspaceRooms(memberId, workspaceId).catch(
      (error) => {
        console.error("Failed to disconnect a removed member:", error);
        return false;
      }
    );
    // Try again shortly: catches a failed disconnect and a token fetched just
    // before the removal that connects afterwards.
    scheduleFollowUpDisconnects(memberId, workspaceId);
    // The invite code rotated: refresh every page that shows it.
    revalidateWorkspace(await currentSlug(workspaceId));
    return { success: true, data: { disconnected } };
  } catch (error) {
    console.error("Failed to remove member:", error);
    return { success: false, error: "Failed to remove member" };
  }
}

/**
 * Change a workspace member's role. The owner may make any change; an admin
 * may only make a user an admin. Demoting an admin (themselves included) and
 * handing over ownership stay with the owner, so two admins can never demote
 * each other and the owner remains the one who unmakes admins.
 *
 * Invariant: a workspace always has exactly one owner.
 * - Promoting a member to owner transfers ownership and demotes the previous
 *   owner to admin, so there can never be two owners.
 * - The owner's role cannot be changed directly, so there can never be zero
 *   owners. Only the owner may grant ownership (transfer).
 */
export async function updateWorkspaceMemberRole(
  workspaceId: string,
  memberId: string,
  role: WorkspaceRole
): Promise<ActionResult<{ role: WorkspaceRole }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const parsed = z.enum(["owner", "admin", "user"]).safeParse(role);
  if (!parsed.success) {
    return { success: false, error: "Invalid role" };
  }
  const nextRole = parsed.data;

  try {
    // Read, validate, and write in one synchronous transaction. Validating
    // first and writing later let overlapping transfers each demote the same
    // old owner and leave two owners.
    const result = db.transaction((tx): ActionResult<{ role: WorkspaceRole }> => {
      const workspace = tx
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .get();

      // A missing workspace gets the same answer, so IDs can't be probed.
      const actingRole = workspace ? actorRole(tx, workspace, user.id) : null;
      if (!workspace || (actingRole !== "owner" && actingRole !== "admin")) {
        return { success: false, error: "Only the owner or an admin can change roles" };
      }

      const targetRole = memberRole(tx, workspace, memberId);
      if (!targetRole) {
        return { success: false, error: "Member not found" };
      }

      if (targetRole === nextRole) {
        return { success: true, data: { role: nextRole } };
      }

      if (actingRole === "admin" && !(targetRole === "user" && nextRole === "admin")) {
        return { success: false, error: "Only the owner can demote an admin or transfer ownership" };
      }

      // The owner's role is changed only by transferring ownership to someone else.
      if (memberId === workspace.ownerId) {
        return {
          success: false,
          error:
            "There must always be one owner. Transfer ownership to another member instead.",
        };
      }

      // Whoever runs the workspace is a tenant with a room of their own (a
      // CHECK insists), so promoting a visitor gives them one first.
      if (nextRole !== "user" && nextRole !== "owner") {
        const member = membershipRow(tx, workspaceId, memberId);
        if (member?.tenancy === "visitor") {
          tx.update(workspaceMembers)
            .set({ tenancy: "tenant" })
            .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, memberId)))
            .run();
          ensureTenantOffice(tx, { workspaceId, userId: memberId, name: member.name });
        }
      }

      if (nextRole === "owner") {
        if (!transferWorkspaceOwner(tx, workspace, memberId, { repairMissingOffice: false })) return { success: false, error: "Choose a current active member as the owner" };
        return { success: true, data: { role: nextRole } };
      }

      tx.update(workspaceMembers)
        .set({ role: nextRole })
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.userId, memberId)
          )
        )
        .run();
      return { success: true, data: { role: nextRole } };
    });

    if (result.success) {
      revalidateWorkspace(await currentSlug(workspaceId));
    }
    return result;
  } catch (error) {
    console.error("Failed to update member role:", error);
    return { success: false, error: "Failed to update member role" };
  }
}

/**
 * Give a member a room of their own, or take it away (owner or admin).
 *
 * Tenancy is a different axis from role: role is authority over the workspace,
 * tenancy is whether you get a room. A teacher is a tenant and her students
 * are visitors, all of them regular users.
 *
 * Making someone a visitor deletes their personal office, and with it that
 * room's chat. Anyone who runs the workspace keeps a room whatever this says,
 * so they are refused until their role changes.
 */
export async function setMemberTenancy(
  workspaceId: string,
  memberId: string,
  tenancy: WorkspaceTenancy
): Promise<ActionResult<{ tenancy: WorkspaceTenancy }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const parsed = z.enum(["tenant", "visitor"]).safeParse(tenancy);
  if (!parsed.success) {
    return { success: false, error: "Invalid tenancy" };
  }
  const next = parsed.data;

  try {
    // Read, decide and write in one synchronous transaction: whether a member
    // may lose their room depends on their role at this moment.
    const result = db.transaction((tx): ActionResult<{ tenancy: WorkspaceTenancy; closedOfficeIds: string[] }> => {
      if (!managedWorkspace(tx, workspaceId, user.id)) {
        return { success: false, error: "Only owners and admins can give or take away a room" };
      }
      const member = membershipRow(tx, workspaceId, memberId);
      if (!member) {
        return { success: false, error: "Member not found" };
      }

      // Both branches are idempotent, so neither checks the tenancy it finds:
      // setting what is already set also repairs a tenant whose room is
      // missing, or a visitor who somehow kept one.
      if (next === "tenant") {
        tx.update(workspaceMembers)
          .set({ tenancy: "tenant" })
          .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, memberId)))
          .run();
        ensureTenantOffice(tx, { workspaceId, userId: memberId, name: member.name });
        return { success: true, data: { tenancy: next, closedOfficeIds: [] } };
      }

      const released = releaseTenantOffice(tx, { workspaceId, userId: memberId });
      if (!released.released) {
        return {
          success: false,
          error: `${released.runsWorkspace} runs this workspace, and anyone who does always keeps a room. Change their role first.`,
        };
      }
      return { success: true, data: { tenancy: next, closedOfficeIds: released.closedOfficeIds } };
    }, { behavior: "immediate" });

    if (!result.success) {
      return result;
    }

    // Anyone still in the room they just lost is in a room that no longer
    // exists. End the call now and again later, as deleting an office does.
    const rooms = (result.data?.closedOfficeIds ?? []).map(getOfficeRoomName);
    if (rooms.length > 0) {
      await closeRooms(rooms).catch((error) => {
        console.error("Failed to close a released office's room:", error);
      });
      scheduleRoomClosures(rooms);
    }

    revalidateWorkspace(await currentSlug(workspaceId));
    return { success: true, data: { tenancy: next } };
  } catch (error) {
    console.error("Failed to update member tenancy:", error);
    return { success: false, error: "Failed to update whether they have a room" };
  }
}

/**
 * What someone who joins by the invite link becomes (owner or admin). New
 * members only: it never changes anyone who has already joined.
 */
export async function updateDefaultTenancy(
  workspaceId: string,
  defaultTenancy: WorkspaceTenancy,
  reference?: string,
): Promise<ActionResult<{ defaultTenancy: WorkspaceTenancy }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const parsed = z.enum(["tenant", "visitor"]).safeParse(defaultTenancy);
  if (!parsed.success) {
    return { success: false, error: "Invalid tenancy" };
  }

  try {
    const managed = db.transaction((tx) => {
      if (!managedWorkspace(tx, workspaceId, user.id)) return false;
      tx.update(workspaces).set({ defaultTenancy: parsed.data }).where(eq(workspaces.id, workspaceId)).run();
      return true;
    });
    if (!managed) {
      return { success: false, error: "Only owners and admins can update access settings" };
    }

    try { revalidateWorkspace(await currentSlug(workspaceId)); }
    catch { console.warn("workspace_refresh_failed operation=default_tenancy"); }
    return { success: true, data: { defaultTenancy: parsed.data } };
  } catch (error) {
    unexpectedEntryFailure("save-new-member-tenancy", "NEW_MEMBER_SETTING_UNAVAILABLE", "Failed to update default tenancy", error, reference, { result: "unknown", recovery: "read-first" });
    return { success: false, error: "Failed to update access settings" };
  }
}

/** Read-only reconciliation for independently committed invitation controls. */
export async function getWorkspaceInviteSettings(workspaceId: string) {
  try { return await readWorkspaceInviteSettings(workspaceId); }
  catch (cause) { return unexpectedEntryFailure("read-invite-settings", "INVITE_SETTINGS_UNAVAILABLE", "Couldn’t check current invitation settings.", cause); }
}

async function readWorkspaceInviteSettings(workspaceId: string) {
  const user = await getCurrentUser();
  if (!user) return withEntryFeedback("read-invite-settings", { success: false as const, data: undefined, error: "Workspace not found" }, { code: "WORKSPACE_UNAVAILABLE", recovery: "ask-human" });
  return db.transaction((tx) => {
    const access = workspaceAccess(tx, user.id, workspaceId);
    if (!access.ok) return withEntryFeedback("read-invite-settings", { success: false as const, data: undefined, error: "Workspace not found" }, { code: "WORKSPACE_UNAVAILABLE", recovery: "ask-human" });
    const workspace = tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get();
    if (!workspace) return withEntryFeedback("read-invite-settings", { success: false as const, data: undefined, error: "Workspace not found" }, { code: "WORKSPACE_UNAVAILABLE", recovery: "ask-human" });
    return { success: true as const, error: undefined, data: { inviteCode: workspace.inviteCode, defaultTenancy: workspace.defaultTenancy,
      memberLimit: workspace.memberLimit, memberCount: activeMemberCount(tx, workspaceId),
      isOwner: access.role === "owner", canManage: access.role !== "user", slug: workspace.slug } };
  });
}
