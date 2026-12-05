import { eq } from "drizzle-orm";
import type { db as database } from "@/lib/db";
import { users, workspaces } from "@/lib/db/schema";
import { activeMemberCount, membershipRow } from "@/lib/access";
import { workspacePath } from "@/lib/slug";

/** A valid invite grants limited introduction, never a suspended roster or an owner's address. */
export function readInviteEntry(store: Pick<typeof database, "select">, userId: string, code: string) {
  const actor = store.select({ status: users.status }).from(users).where(eq(users.id, userId)).get();
  if (actor?.status !== "active") return { kind: "invalid" as const };
  const workspace = store.select().from(workspaces).where(eq(workspaces.inviteCode, code)).get();
  if (!workspace || workspace.suspendedAt) return { kind: "invalid" as const };
  if (membershipRow(store, workspace.id, userId)) return { kind: "member" as const, destination: workspacePath(workspace.slug) };
  const count = activeMemberCount(store, workspace.id);
  const full = workspace.memberLimit !== null && count >= workspace.memberLimit;
  const owner = store.select({ name: users.name }).from(users).where(eq(users.id, workspace.ownerId)).get();
  return { kind: "join" as const, workspaceName: workspace.name, ownerName: owner?.name || null, full, memberCount: full ? null : count };
}
