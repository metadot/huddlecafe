import { eq } from "drizzle-orm";
import type { db as database } from "@/lib/db";
import { offices, workspaces } from "@/lib/db/schema";
import { workspaceAccess } from "@/lib/access";
import { workspacePath } from "@/lib/slug";

/** Re-read after the session await. The marker changes consent presentation, never authority. */
export function inviteLanding(store: Pick<typeof database, "select">, userId: string, workspaceId: string): string {
  if (!workspaceAccess(store, userId, workspaceId).ok) return "/";
  const workspace = store.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get();
  if (!workspace) return "/";
  const floor = workspacePath(workspace.slug);
  const room = workspace.defaultOfficeId && store.select().from(offices).where(eq(offices.id, workspace.defaultOfficeId)).get();
  return room && room.workspaceId === workspace.id && room.ownerId === null
    ? `${workspacePath(workspace.slug, "office", encodeURIComponent(room.id))}?entry=invite`
    : floor;
}
