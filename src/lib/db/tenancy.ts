import { and, eq, max } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { nanoid } from "nanoid";
import * as schema from "./schema";

// Derived from the schema rather than from `db` in ./index, so importing this
// file never opens the database or runs development migrations.
type Database = BetterSQLite3Database<typeof schema>;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Give a tenant their personal office in a workspace, creating it if they do
 * not have one yet. Returns the office id either way, so callers can run it on
 * every path that makes someone a tenant without checking first.
 *
 * Call it inside the same transaction that creates or changes the membership:
 * a tenant without a room is a state the floor cannot draw.
 *
 * The stored name is the tenant's name at the time, and is not held to the
 * 4-29 character rule that applies to rooms people name by hand: a three
 * letter name like "Sam" is a real person, not a typo.
 */
export function ensureTenantOffice(
  tx: Transaction,
  { workspaceId, userId, name }: { workspaceId: string; userId: string; name: string }
): string {
  const existing = tx
    .select({ id: schema.offices.id })
    .from(schema.offices)
    .where(and(eq(schema.offices.workspaceId, workspaceId), eq(schema.offices.ownerId, userId)))
    .get();
  if (existing) return existing.id;

  const last = tx
    .select({ sortOrder: max(schema.offices.sortOrder) })
    .from(schema.offices)
    .where(eq(schema.offices.workspaceId, workspaceId))
    .get();

  const id = nanoid();
  tx.insert(schema.offices)
    .values({
      id,
      workspaceId,
      ownerId: userId,
      name,
      doorState: "open",
      sortOrder: (last?.sortOrder ?? -1) + 1,
    })
    .run();
  return id;
}

/**
 * The other direction: take away someone's room in a workspace and make them a
 * visitor. Still a member, and in other rooms by invitation or an accepted
 * knock, but without a desk of their own.
 *
 * Refused while they run the workspace, because a `workspace_members` CHECK
 * insists owners and admins are tenants and a tenant always has a room.
 * Someone who is no longer a member at all has no tenancy to change, so their
 * leftover office is simply removed.
 *
 * Like `ensureTenantOffice`, call it inside the transaction that changes the
 * membership. The returned office ids still have a live LiveKit room; close
 * them after the commit (`closeRooms` plus `scheduleRoomClosures`).
 */
export function releaseTenantOffice(
  tx: Transaction,
  { workspaceId, userId }: { workspaceId: string; userId: string }
):
  | { released: true; closedOfficeIds: string[] }
  | { released: false; runsWorkspace: string } {
  const workspace = tx
    .select({ ownerId: schema.workspaces.ownerId })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .get();
  const member = tx
    .select({ role: schema.workspaceMembers.role, name: schema.users.name })
    .from(schema.workspaceMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.workspaceMembers.userId))
    .where(
      and(
        eq(schema.workspaceMembers.workspaceId, workspaceId),
        eq(schema.workspaceMembers.userId, userId)
      )
    )
    .get();

  // `workspaces.owner_id` alone decides who the owner is, whatever their
  // member row says.
  if (member && (member.role !== "user" || workspace?.ownerId === userId)) {
    return { released: false, runsWorkspace: member.name };
  }

  const closedOfficeIds = tx
    .delete(schema.offices)
    .where(
      and(eq(schema.offices.workspaceId, workspaceId), eq(schema.offices.ownerId, userId))
    )
    .returning({ id: schema.offices.id })
    .all()
    .map((office) => office.id);

  if (member) {
    tx.update(schema.workspaceMembers)
      .set({ tenancy: "visitor" })
      .where(
        and(
          eq(schema.workspaceMembers.workspaceId, workspaceId),
          eq(schema.workspaceMembers.userId, userId)
        )
      )
      .run();
  }

  return { released: true, closedOfficeIds };
}
