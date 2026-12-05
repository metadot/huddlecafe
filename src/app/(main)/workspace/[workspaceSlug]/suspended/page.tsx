import { getCurrentUser } from "@/lib/auth";
import { memberWorkspaceStateForSegment } from "@/lib/workspace-state";
import { notFound, redirect } from "next/navigation";
import { workspacePath } from "@/lib/slug";
import { WorkspaceRecovery } from "@/components/workspace/workspace-state-provider";

export default async function SuspendedWorkspace({ params }: { params: Promise<{ workspaceSlug: string }> }) {
  const user = await getCurrentUser(); if (!user) redirect("/login");
  const { workspaceSlug } = await params;
  const state = memberWorkspaceStateForSegment(user.id, workspaceSlug); if (!state) notFound();
  if (state.status !== "suspended") redirect(workspacePath(state.slug));
  return <WorkspaceRecovery state={state} />;
}
