import { and, eq, inArray, isNull } from "drizzle-orm";
import { membershipRow } from "../access";
import { workspaces, workspaceMembers, refusalEvents, digestNotifications } from "./schema";
import { ensureTenantOffice, type Transaction } from "./tenancy";

/** All owner/role/tenant writes belong to the caller's one synchronous transaction. */
export function transferWorkspaceOwner(tx: Transaction, workspace: { id: string; ownerId: string }, userId: string, options: { repairMissingOffice?: boolean } = {}): boolean {
  const member = membershipRow(tx, workspace.id, userId);
  if (!member || member.accountStatus !== "active") return false;
  if (workspace.ownerId === userId) return true;
  if (member.tenancy !== "tenant") tx.update(workspaceMembers).set({ tenancy: "tenant" })
    .where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, userId))).run();
  if (member.tenancy !== "tenant" || options.repairMissingOffice !== false) ensureTenantOffice(tx, { workspaceId: workspace.id, userId, name: member.name });
  // Release only unattempted assignments before an old owner's deletion can
  // cascade its jobs. Attempted manifests are never reassigned to a successor.
  tx.update(refusalEvents).set({ notificationId: null, nextEligibleAt: new Date(0) }).where(and(eq(refusalEvents.workspaceId, workspace.id),
    inArray(refusalEvents.notificationId, tx.select({ id: digestNotifications.id }).from(digestNotifications).where(isNull(digestNotifications.sealedAt))))).run();
  tx.update(workspaces).set({ ownerId: userId }).where(eq(workspaces.id, workspace.id)).run();
  tx.update(workspaceMembers).set({ role: "admin" }).where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, workspace.ownerId))).run();
  tx.update(workspaceMembers).set({ role: "owner" }).where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, userId))).run();
  return true;
}
