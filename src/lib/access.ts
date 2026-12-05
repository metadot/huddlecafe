import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import type { db as database } from "@/lib/db";
import { alias } from "drizzle-orm/sqlite-core";
import { offices, users, workspaceMembers, workspaces } from "@/lib/db/schema";

/**
 * Who may see or do what in a workspace. Every read of `workspace_members`
 * goes through this module (tests/access.test.mjs fails on one that doesn't),
 * so the rules below reach every caller at once:
 *
 * - `workspaces.ownerId` alone says who the owner is; a stale "owner" row for
 *   anyone else counts as an admin.
 * - A deactivated account can do nothing anywhere.
 * - A suspended workspace grants nothing to anyone.
 * - A workspace whose rooms are closed can still be read and managed, but
 *   nobody in it can call or write in chat.
 *
 * Functions take the store (the database or a transaction) and run
 * synchronously, so they fit inside the app's immediate transactions.
 */

type Store = Pick<typeof database, "select">;

export type WorkspaceRole = "owner" | "admin" | "user";
export type WorkspaceTenancy = "tenant" | "visitor";
export type Capability = "read" | "chatWrite" | "call" | "admin";
export type Capabilities = Record<Capability, boolean>;
export type AccessReason = "deactivated" | "suspended" | "closed" | "not_member";

export type WorkspaceAccess =
  | { ok: true; role: WorkspaceRole; tenancy: WorkspaceTenancy; can: Capabilities }
  | { ok: false; reason: Exclude<AccessReason, "closed">; can: Capabilities };

const NOTHING: Capabilities = Object.freeze({ read: false, chatWrite: false, call: false, admin: false });

/**
 * A member's effective role. `workspaces.ownerId` alone decides who the owner
 * is, so a stale "owner" member row for anyone else counts as admin, and a
 * legacy "member" row (e.g. written by the previous image after a rollback)
 * reads as a regular user.
 */
export function effectiveRole(ownerId: string, userId: string, rowRole: string): WorkspaceRole {
  if (userId === ownerId) return "owner";
  if (rowRole === "owner") return "admin";
  return rowRole === "admin" ? "admin" : "user";
}

/** The same rule in SQL, for queries that return many members at once. */
function effectiveRoleSql() {
  return sql<WorkspaceRole>`case
    when ${workspaceMembers.userId} = ${workspaces.ownerId} then 'owner'
    when ${workspaceMembers.role} in ('owner', 'admin') then 'admin'
    else 'user' end`;
}

type AccessFacts = {
  role: string | null;
  tenancy: WorkspaceTenancy | null;
  ownerId: string;
  suspendedAt: Date | null;
  roomsClosedAt: Date | null;
  status: string | null;
};

/** The rules, applied to one member row (null fields: not a member). */
function decide(userId: string, facts: AccessFacts | undefined): WorkspaceAccess {
  if (!facts || facts.role === null || facts.tenancy === null) return { ok: false, reason: "not_member", can: NOTHING };
  if (facts.status !== "active") return { ok: false, reason: "deactivated", can: NOTHING };
  if (facts.suspendedAt) return { ok: false, reason: "suspended", can: NOTHING };
  const role = effectiveRole(facts.ownerId, userId, facts.role);
  const open = !facts.roomsClosedAt;
  return {
    ok: true,
    role,
    tenancy: facts.tenancy,
    can: { read: true, chatWrite: open, call: open, admin: role !== "user" },
  };
}

const accessColumns = {
  role: workspaceMembers.role,
  tenancy: workspaceMembers.tenancy,
  ownerId: workspaces.ownerId,
  suspendedAt: workspaces.suspendedAt,
  roomsClosedAt: workspaces.roomsClosedAt,
  status: users.status,
};

/** What `userId` may do in `workspaceId`, and why not when they may not. */
export function workspaceAccess(store: Store, userId: string, workspaceId: string): WorkspaceAccess {
  const row = store
    .select(accessColumns)
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .get();
  return decide(userId, row);
}

/**
 * An office, its workspace's name and slug, the name of its tenant (null for a
 * shared room), and what `userId` may do in the workspace, in one query. Undefined when there is no
 * such office.
 */
export function officeAccess(store: Store, userId: string, officeId: string) {
  const tenant = alias(users, "office_tenant");
  const row = store
    .select({ office: offices, workspaceName: workspaces.name, workspaceSlug: workspaces.slug, tenantName: tenant.name, ...accessColumns })
    .from(offices)
    .innerJoin(workspaces, eq(workspaces.id, offices.workspaceId))
    .leftJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, offices.workspaceId), eq(workspaceMembers.userId, userId)))
    .leftJoin(users, eq(users.id, workspaceMembers.userId))
    .leftJoin(tenant, eq(tenant.id, offices.ownerId))
    .where(eq(offices.id, officeId))
    .get();
  if (!row) return undefined;
  const { office, workspaceName, workspaceSlug, tenantName, ...facts } = row;
  return { office, workspace: { name: workspaceName, slug: workspaceSlug }, tenantName, access: decide(userId, facts) };
}

/** Whether `userId` has `capability` in `workspaceId`. */
export function hasAccess(store: Store, userId: string, workspaceId: string, capability: Capability): boolean {
  return workspaceAccess(store, userId, workspaceId).can[capability];
}

/**
 * Memberships that count: the account is active and the workspace is not
 * suspended. A subquery, so callers join it instead of passing long id lists:
 *
 *   const m = activeMemberships(db);
 *   db.select(...).from(userPresence).innerJoin(m, eq(m.userId, userPresence.userId))
 *
 * `memberRole` is the effective role. Closed workspaces are included: their
 * members still see each other. Pass a `name` to join it twice in one query.
 */
export function activeMemberships(store: Store, name = "active_memberships") {
  return store
    .select({
      workspaceId: workspaceMembers.workspaceId,
      userId: workspaceMembers.userId,
      memberRole: effectiveRoleSql().as("member_role"),
      tenancy: workspaceMembers.tenancy,
      theme: workspaceMembers.theme,
      joinedAt: workspaceMembers.joinedAt,
    })
    .from(workspaceMembers)
    .innerJoin(users, and(eq(users.id, workspaceMembers.userId), eq(users.status, "active")))
    .innerJoin(workspaces, and(eq(workspaces.id, workspaceMembers.workspaceId), isNull(workspaces.suspendedAt)))
    .as(name);
}

/**
 * The workspaces `userId` can read, as a subquery to embed in another
 * statement: `inArray(conversations.workspaceId, readableWorkspaces(tx, id))`.
 */
export function readableWorkspaces(store: Store, userId: string) {
  const m = activeMemberships(store);
  return store.select({ id: m.workspaceId }).from(m).where(eq(m.userId, userId));
}

/** The workspaces `userId` can read, in no particular order. */
export function accessibleWorkspaceIds(store: Store, userId: string): string[] {
  return readableWorkspaces(store, userId).all().map((row) => row.id);
}

/** The workspaces both people can read, in one query. */
export function sharedWorkspaceIds(store: Store, a: string, b: string): string[] {
  const mine = activeMemberships(store, "mine");
  const theirs = activeMemberships(store, "theirs");
  return store.select({ id: mine.workspaceId }).from(mine)
    .innerJoin(theirs, eq(theirs.workspaceId, mine.workspaceId))
    .where(and(eq(mine.userId, a), eq(theirs.userId, b))).all().map((row) => row.id);
}

/** Whether two people share a workspace both can read: one query, stops at the first. */
export function sharesWorkspace(store: Store, a: string, b: string): boolean {
  const mine = activeMemberships(store, "mine");
  const theirs = activeMemberships(store, "theirs");
  return Boolean(store.select({ id: mine.workspaceId }).from(mine)
    .innerJoin(theirs, eq(theirs.workspaceId, mine.workspaceId))
    .where(and(eq(mine.userId, a), eq(theirs.userId, b))).limit(1).get());
}

/**
 * Whether two people share a workspace where both may write in chat: active
 * accounts, the workspace neither suspended nor closed. One query. Direct
 * messages from before workspaces scoped them answer to this.
 */
export function sharesWritableWorkspace(store: Store, a: string, b: string): boolean {
  const mine = activeMemberships(store, "mine");
  const theirs = activeMemberships(store, "theirs");
  return Boolean(store.select({ id: mine.workspaceId }).from(mine)
    .innerJoin(theirs, eq(theirs.workspaceId, mine.workspaceId))
    .innerJoin(workspaces, and(eq(workspaces.id, mine.workspaceId), isNull(workspaces.roomsClosedAt)))
    .where(and(eq(mine.userId, a), eq(theirs.userId, b))).limit(1).get());
}

/** How many active accounts are members of `workspaceId`. */
export function activeMemberCount(store: Store, workspaceId: string): number {
  const m = activeMemberships(store);
  return store.select({ n: count() }).from(m).where(eq(m.workspaceId, workspaceId)).get()?.n ?? 0;
}

/**
 * Every workspace `userId` belongs to, suspended ones included (their page
 * says so), with the member's effective role and own theme. Their account is
 * assumed active: callers have a signed-in user.
 */
export function memberWorkspaces(store: Store, userId: string) {
  return store
    .select({ workspace: workspaces, rowRole: workspaceMembers.role, theme: workspaceMembers.theme })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(eq(workspaceMembers.userId, userId))
    .all()
    .map(({ workspace, rowRole, theme }) => ({ workspace, theme, role: effectiveRole(workspace.ownerId, userId, rowRole) }));
}

/**
 * The names of every workspace each account belongs to, suspended ones
 * included, whatever the account's state: one query, for the install's
 * accounts list, which describes accounts rather than deciding access. An
 * account in no workspace maps to an empty list.
 */
export function workspaceNamesByMember(store: Store, userIds: string[]): Map<string, string[]> {
  const result = new Map<string, string[]>(userIds.map((id) => [id, []]));
  if (!userIds.length) return result;
  for (const row of store
    .select({ userId: workspaceMembers.userId, name: workspaces.name })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(inArray(workspaceMembers.userId, userIds))
    .orderBy(workspaces.name)
    .all()) {
    result.get(row.userId)?.push(row.name);
  }
  return result;
}

/**
 * The names of every workspace each account owns (`workspaces.ownerId`),
 * suspended ones included: one query, for the install's accounts list. An
 * account that owns none maps to an empty list.
 */
export function workspaceNamesByOwner(store: Store, userIds: string[]): Map<string, string[]> {
  const result = new Map<string, string[]>(userIds.map((id) => [id, []]));
  if (!userIds.length) return result;
  for (const row of store
    .select({ ownerId: workspaces.ownerId, name: workspaces.name })
    .from(workspaces)
    .where(inArray(workspaces.ownerId, userIds))
    .orderBy(workspaces.name)
    .all()) {
    result.get(row.ownerId)?.push(row.name);
  }
  return result;
}

/** How many active accounts each workspace has, in one query. */
export function activeMemberCounts(store: Store, workspaceIds: string[]): Map<string, number> {
  const result = new Map<string, number>(workspaceIds.map((id) => [id, 0]));
  if (!workspaceIds.length) return result;
  const m = activeMemberships(store);
  for (const row of store.select({ id: m.workspaceId, n: count() }).from(m)
    .where(inArray(m.workspaceId, workspaceIds)).groupBy(m.workspaceId).all()) {
    result.set(row.id, row.n);
  }
  return result;
}

/** Operator inventory counts active accounts even while their workspace is suspended. */
export function operatorMemberCounts(store: Store, workspaceIds: string[]): Map<string, number> {
  const result = new Map(workspaceIds.map((id) => [id, 0]));
  if (!workspaceIds.length) return result;
  for (const row of store.select({ id: workspaceMembers.workspaceId, n: count() }).from(workspaceMembers)
    .innerJoin(users, and(eq(users.id, workspaceMembers.userId), eq(users.status, "active")))
    .where(inArray(workspaceMembers.workspaceId, workspaceIds)).groupBy(workspaceMembers.workspaceId).all()) result.set(row.id, row.n);
  return result;
}

/** Presentation-only state for active members, including a suspended boundary. No roster/history authority. */
export function workspacePresentationRows(store: Store, userId: string, workspaceIds: string[]) {
  if (!workspaceIds.length) return [];
  return store.select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug, theme: workspaces.theme,
    memberTheme: workspaceMembers.theme, role: effectiveRoleSql(), suspendedAt: workspaces.suspendedAt,
    suspendedReason: workspaces.suspendedReason, roomsClosedAt: workspaces.roomsClosedAt,
    noticeText: workspaces.noticeText, noticeLinkUrl: workspaces.noticeLinkUrl, noticeLinkLabel: workspaces.noticeLinkLabel })
    .from(workspaceMembers).innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .innerJoin(users, and(eq(users.id, workspaceMembers.userId), eq(users.status, "active")))
    .where(and(eq(workspaceMembers.userId, userId), inArray(workspaces.id, workspaceIds))).all();
}

/** Who may watch a workspace's rooms, and who may be in its calls. */
export type Roster = { readers: Set<string>; callers: Set<string> };

/**
 * For each workspace, who may watch its rooms (active members of a workspace
 * that is not suspended) and who may be in its calls (the same, unless its
 * rooms are closed). One query for any number of workspaces; a workspace with
 * nobody maps to two empty sets. Watching and calling are kept apart so that
 * a member of a closed workspace can still poll its rooms, and that poll
 * removes everyone left in them.
 */
export function rostersByWorkspace(store: Store, workspaceIds: string[]): Map<string, Roster> {
  const result = new Map<string, Roster>(workspaceIds.map((id) => [id, { readers: new Set<string>(), callers: new Set<string>() }]));
  if (!workspaceIds.length) return result;
  const m = activeMemberships(store);
  for (const row of store
    .select({ workspaceId: m.workspaceId, userId: m.userId, roomsClosedAt: workspaces.roomsClosedAt })
    .from(m)
    .innerJoin(workspaces, eq(workspaces.id, m.workspaceId))
    .where(inArray(m.workspaceId, workspaceIds))
    .all()) {
    const roster = result.get(row.workspaceId);
    if (!roster) continue;
    roster.readers.add(row.userId);
    if (!row.roomsClosedAt) roster.callers.add(row.userId);
  }
  return result;
}

/**
 * The member row as stored, with the person's name and account status,
 * whatever state the account or workspace is in. For managing members (role,
 * tenancy, rooms); never for deciding what someone may see or do, which is
 * `workspaceAccess`.
 */
export function membershipRow(store: Store, workspaceId: string, userId: string) {
  const row = store
    .select({
      workspaceId: workspaceMembers.workspaceId,
      userId: workspaceMembers.userId,
      rowRole: workspaceMembers.role,
      tenancy: workspaceMembers.tenancy,
      theme: workspaceMembers.theme,
      joinedAt: workspaceMembers.joinedAt,
      ownerId: workspaces.ownerId,
      name: users.name,
      accountStatus: users.status,
    })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .get();
  if (!row) return undefined;
  const { rowRole, ownerId, ...rest } = row;
  return { ...rest, role: effectiveRole(ownerId, userId, rowRole) };
}
