import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspace } from "@/actions/workspaces";
import { memberWorkspaceStateForSegment } from "@/lib/workspace-state";
import { notFound, redirect } from "next/navigation";
import { workspacePath } from "./slug";

/** Each leaf/layout checks before fetching descendants; a parent layout alone is insufficient. */
export async function resolveWorkspaceForPage(segment: string) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const state = memberWorkspaceStateForSegment(user.id, segment);
  if (!state) notFound();
  if (state.status === "suspended") redirect(workspacePath(state.slug, "suspended"));
  const resolved = await resolveWorkspace(segment);
  if (!resolved.success) {
    const current = memberWorkspaceStateForSegment(user.id, segment);
    if (current?.status === "suspended") redirect(workspacePath(current.slug, "suspended"));
  }
  return resolved;
}
