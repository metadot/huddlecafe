import { and, asc, eq, gt, gte, inArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { deletedWorkspaces, instanceSettings, users, workspaces, workspaceCallDays, type User, type Workspace } from "@/lib/db/schema";
import { memberWorkspaces, operatorMemberCounts } from "@/lib/access";
import { deactivationRefusal, signOutEverywhere } from "@/lib/db/account-state";
import { transferWorkspaceOwner } from "@/lib/db/workspace-owner";
import { escapeLike } from "@/lib/signup";
import { AdminApiError, decodeCursor, encodeCursor, identifier, objectBody, pageLimit, parseEntitlement, parseWorkspaceDeletion, reason, type CursorTuple } from "./protocol";
import packageJson from "../../../package.json";
import { readWorkspaceHistory } from "./history";

const iso = (at: Date | null) => at?.toISOString() ?? null;
const notFound = (kind: "WORKSPACE" | "ACCOUNT") => new AdminApiError(404, `${kind}_NOT_FOUND`, "Read current resource IDs or the deletion list before retrying.");
type Store = Pick<typeof db, "select" | "all">;
export type AdminResult = { status: number; data: unknown; effects: string[] };
const result = (data: unknown, effects: string[] = [], status = 200): AdminResult => ({ status, data, effects });

function workspaceResources(store: Store, rows: Workspace[]) {
  const counts = operatorMemberCounts(store, rows.map((row) => row.id));
  const ids = [...new Set(rows.map((row) => row.ownerId))];
  const owners = new Map(ids.length ? store.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, ids)).all().map((row) => [row.id, row]) : []);
  return rows.map((row) => ({
    id: row.id, name: row.name, slug: row.slug, owner: owners.get(row.ownerId) ?? { id: row.ownerId }, created_by: row.createdBy,
    created_at: iso(row.createdAt), active_member_count: counts.get(row.id) ?? 0, last_active_at: iso(row.lastActiveAt),
    default_office_id: row.defaultOfficeId, member_limit: row.memberLimit, max_participants: row.maxParticipants,
    upload_quota_mb: row.uploadQuotaMb, invite_signups_per_day: row.inviteSignupsPerDay,
    notice: row.noticeText === null ? null : { text: row.noticeText, link_url: row.noticeLinkUrl, link_label: row.noticeLinkLabel ?? "Open" },
    rooms_closed_at: iso(row.roomsClosedAt), suspended_at: iso(row.suspendedAt), suspended_reason: row.suspendedReason,
    entitlement_generation: row.entitlementGeneration,
  }));
}

function accountResources(store: Store, rows: User[]) {
  const ids = rows.map((row) => row.id);
  // Window functions bound summaries per account without one query per account.
  const owned = ids.length ? store.all<{ id: string; name: string; owner_id: string; n: number }>(sql`
    select id, name, owner_id, n from (
      select id, name, owner_id, count(*) over(partition by owner_id) as n,
        row_number() over(partition by owner_id order by created_at, id) as rn
      from workspaces where owner_id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
    ) where rn <= 100`) : [];
  return rows.map((row) => {
    const summaries = owned.filter((ws) => ws.owner_id === row.id);
    const count = Number(summaries[0]?.n ?? 0);
    return { id: row.id, email: row.email, name: row.name, status: row.status, instance_admin_source: row.instanceAdminSource,
      created_at: iso(row.createdAt), deactivated_at: iso(row.deactivatedAt), owned_workspace_count: count,
      owned_workspaces: summaries.map(({ id, name }) => ({ id, name })), owned_workspaces_truncated: count > 100 };
  });
}

function afterCursor(url: URL, kind: string, filter: string): CursorTuple | null {
  const value = url.searchParams.get("cursor"); return value ? decodeCursor(value, kind, filter) : null;
}
function timeCursor(cursor: CursorTuple | null): [Date, string] | null {
  if (!cursor) return null;
  if (typeof cursor[0] !== "number" || !Number.isSafeInteger(cursor[0]) || cursor[0] < 0 || cursor[0] > 8_640_000_000_000) throw new AdminApiError(400, "INVALID_CURSOR");
  return [new Date(cursor[0] * 1000), cursor[1]];
}
function paged<T>(rows: T[], limit: number, kind: string, filter: string, tuple: (row: T) => CursorTuple, serialize: (rows: T[]) => unknown[]) {
  const visible = rows.slice(0, limit);
  return { items: serialize(visible), next_cursor: rows.length > limit ? encodeCursor(kind, filter, tuple(visible.at(-1)!)) : null };
}
function workspace(id: string) {
  const row = db.select().from(workspaces).where(eq(workspaces.id, id)).get(); if (!row) throw notFound("WORKSPACE"); return row;
}

export function readAdminResource(parts: string[], url: URL): AdminResult {
  if (parts[0] === "workspace-history") return result(readWorkspaceHistory(db.$client, parts, url));
  const limit = pageLimit(url);
  if (parts.join("/") === "install") {
    const row = db.select().from(instanceSettings).where(eq(instanceSettings.id, 1)).get();
    return result({ api_version: 1, install_id: row?.installId ?? null, version: packageJson.version,
      commit: process.env.APP_COMMIT ?? "unknown", status: !row || row.recreatedAt ? "degraded" : "ok",
      policy: { signup_policy: row?.signupPolicy ?? "invite_only", workspace_creation: row?.workspaceCreation ?? "admins" } });
  }
  if (parts[0] === "workspaces" && parts.length === 1) {
    const cursor = timeCursor(afterCursor(url, "workspaces", ""));
    const rows = db.select().from(workspaces).where(cursor ? or(gt(workspaces.createdAt, cursor[0]), and(eq(workspaces.createdAt, cursor[0]), gt(workspaces.id, cursor[1]))) : undefined)
      .orderBy(asc(workspaces.createdAt), asc(workspaces.id)).limit(limit + 1).all();
    return result(paged(rows, limit, "workspaces", "", (row) => [Math.floor(row.createdAt.getTime() / 1000), row.id], (rows) => workspaceResources(db, rows)));
  }
  if (parts[0] === "workspaces" && parts.length >= 2) {
    const row = workspace(identifier(parts[1]));
    if (parts.length === 2) return result(workspaceResources(db, [row])[0]);
    if (parts.length === 3 && parts[2] === "activity") {
      const cursor = afterCursor(url, "activity", row.id);
      if (cursor && (typeof cursor[0] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(cursor[0]))) throw new AdminApiError(400, "INVALID_CURSOR");
      const rows = db.select().from(workspaceCallDays).where(and(eq(workspaceCallDays.workspaceId, row.id), cursor ? gt(workspaceCallDays.day, String(cursor[0])) : undefined))
        .orderBy(asc(workspaceCallDays.day)).limit(limit + 1).all();
      return result({ last_active_at: iso(row.lastActiveAt), observed_activity_only: true,
        ...paged(rows, limit, "activity", row.id, (item) => [item.day, row.id], (items) => items.map((item) => ({ day: item.day }))) });
    }
  }
  if (parts[0] === "accounts") {
    if (parts.length === 2) { const row = db.select().from(users).where(eq(users.id, identifier(parts[1]))).get(); if (!row) throw notFound("ACCOUNT"); return result(accountResources(db, [row])[0]); }
    if (parts.length === 1) {
      const q = url.searchParams.get("q") ?? ""; if (q.length > 254) throw new AdminApiError(400, "INVALID_FIELD", "Use at most 254 search characters.", "q");
      const cursor = timeCursor(afterCursor(url, "accounts", q));
      const filters: (SQL | undefined)[] = [q ? sql`${users.email} like ${`%${escapeLike(q)}%`} escape char(92)` : undefined,
        cursor ? or(gt(users.createdAt, cursor[0]), and(eq(users.createdAt, cursor[0]), gt(users.id, cursor[1]))) : undefined];
      const rows = db.select().from(users).where(and(...filters)).orderBy(asc(users.createdAt), asc(users.id)).limit(limit + 1).all();
      return result(paged(rows, limit, "accounts", q, (row) => [Math.floor(row.createdAt.getTime() / 1000), row.id], (rows) => accountResources(db, rows)));
    }
  }
  if (parts.join("/") === "deleted-workspaces") {
    const since = url.searchParams.get("since") ?? "1970-01-01T00:00:00.000Z";
    const date = new Date(since); if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(since) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== since.slice(0, 19)) throw new AdminApiError(400, "INVALID_FIELD", "Use an ISO 8601 UTC since value.", "since");
    const cursor = timeCursor(afterCursor(url, "deleted-workspaces", since));
    const rows = db.select().from(deletedWorkspaces).where(and(gte(deletedWorkspaces.deletedAt, date), cursor ? or(gt(deletedWorkspaces.deletedAt, cursor[0]), and(eq(deletedWorkspaces.deletedAt, cursor[0]), gt(deletedWorkspaces.id, cursor[1]))) : undefined))
      .orderBy(asc(deletedWorkspaces.deletedAt), asc(deletedWorkspaces.id)).limit(limit + 1).all();
    return result(paged(rows, limit, "deleted-workspaces", since, (row) => [Math.floor(row.deletedAt.getTime() / 1000), row.id], (items) => items.map((row) => ({ id: row.id, deleted_at: iso(row.deletedAt) }))));
  }
  throw new AdminApiError(404, "ADMIN_API_NOT_FOUND", "Use a documented Admin API route.");
}

export function writeAdminResource(method: string, parts: string[], input: unknown, now = new Date()): AdminResult {
  if (method === "PUT" && parts.length === 3 && parts[0] === "workspaces" && parts[2] === "entitlement") {
    const id = identifier(parts[1]), desired = parseEntitlement(input);
    return db.transaction((tx) => {
      const current = tx.select().from(workspaces).where(eq(workspaces.id, id)).get(); if (!current) throw notFound("WORKSPACE");
      const applied = desired.generation > current.entitlementGeneration;
      if (applied) tx.update(workspaces).set({ entitlementGeneration: desired.generation, memberLimit: desired.member_limit,
        noticeText: desired.notice?.text ?? null, noticeLinkUrl: desired.notice?.link_url ?? null, noticeLinkLabel: desired.notice?.link_label ?? null,
        roomsClosedAt: desired.rooms_closed ? current.roomsClosedAt ?? now : null, maxParticipants: desired.max_participants,
        uploadQuotaMb: desired.upload_quota_mb, inviteSignupsPerDay: desired.invite_signups_per_day }).where(eq(workspaces.id, id)).run();
      const stored = tx.select().from(workspaces).where(eq(workspaces.id, id)).get()!;
      return result({ workspace: workspaceResources(tx, [stored])[0], applied }, applied && desired.rooms_closed ? [id] : []);
    }, { behavior: "immediate" });
  }
  if (parts[0] === "workspaces" && parts.length >= 2) {
    const id = identifier(parts[1]);
    return db.transaction((tx) => {
      const current = tx.select().from(workspaces).where(eq(workspaces.id, id)).get();
      if (method === "DELETE" && parts.length === 2) {
        const { if_match: expected } = parseWorkspaceDeletion(input);
        if (current && expected && (current.entitlementGeneration !== expected.entitlement_generation
          || iso(current.roomsClosedAt) !== new Date(expected.rooms_closed_at).toISOString() || current.ownerId !== expected.owner_id)) {
          throw new AdminApiError(412, "WORKSPACE_CHANGED", "Read the workspace again and reconcile current state before proposing another deletion.");
        }
        if (current) tx.delete(workspaces).where(eq(workspaces.id, id)).run();
        const tombstone = tx.select().from(deletedWorkspaces).where(eq(deletedWorkspaces.id, id)).get();
        if (!tombstone) throw notFound("WORKSPACE");
        return result({ id: tombstone.id, deleted_at: iso(tombstone.deletedAt) }, current ? [id] : []);
      }
      if (!current) throw notFound("WORKSPACE");
      if (method === "POST" && parts.length === 3) {
        if (parts[2] === "suspend") { const value = reason(objectBody(input, ["reason"]).reason); tx.update(workspaces).set({ suspendedAt: current.suspendedAt ?? now, suspendedReason: value }).where(eq(workspaces.id, id)).run(); }
        else if (parts[2] === "unsuspend") { objectBody(input, []); tx.update(workspaces).set({ suspendedAt: null, suspendedReason: null }).where(eq(workspaces.id, id)).run(); }
        else if (parts[2] === "owner") { const next = identifier(objectBody(input, ["user_id"]).user_id); if (!transferWorkspaceOwner(tx, current, next)) throw new AdminApiError(409, "OWNER_PROTECTED", "Choose a current active member as the owner."); }
        else throw new AdminApiError(404, "ADMIN_API_NOT_FOUND");
        return result(workspaceResources(tx, [tx.select().from(workspaces).where(eq(workspaces.id, id)).get()!])[0], parts[2] === "unsuspend" ? [] : [id]);
      }
      throw new AdminApiError(405, "METHOD_NOT_ALLOWED");
    }, { behavior: "immediate" });
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "accounts" && ["deactivate", "reactivate"].includes(parts[2])) {
    objectBody(input, []); const id = identifier(parts[1]);
    return db.transaction((tx) => {
      const current = tx.select().from(users).where(eq(users.id, id)).get(); if (!current) throw notFound("ACCOUNT");
      const deactivate = parts[2] === "deactivate";
      if (deactivate) {
        const protectedCode = deactivationRefusal(tx, current); if (protectedCode) throw new AdminApiError(409, protectedCode, "Retain an active administrator and transfer owned workspaces before retrying.");
        if (tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.ownerId, id)).limit(1).get()) throw new AdminApiError(409, "OWNER_PROTECTED", "Transfer this account's workspaces to active members first.");
      }
      const effects = deactivate ? memberWorkspaces(tx, id).map((row) => row.workspace.id) : [];
      if (deactivate || current.status === "deactivated") signOutEverywhere(tx, id);
      tx.update(users).set({ status: deactivate ? "deactivated" : "active", deactivatedAt: deactivate ? current.deactivatedAt ?? now : null }).where(eq(users.id, id)).run();
      return result(accountResources(tx, [tx.select().from(users).where(eq(users.id, id)).get()!])[0], effects);
    }, { behavior: "immediate" });
  }
  throw new AdminApiError(404, "ADMIN_API_NOT_FOUND", "Use a documented Admin API route.");
}
