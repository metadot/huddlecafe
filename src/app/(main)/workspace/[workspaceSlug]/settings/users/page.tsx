import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspace, getWorkspaceMembers } from "@/actions/workspaces";
import { redirect } from "next/navigation";
import { workspacePath } from "@/lib/slug";
import { WorkspaceUsersContent } from "@/components/workspace/workspace-users-content";

interface UsersPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export default async function UsersPage({ params }: UsersPageProps) {
  const { workspaceSlug } = await params;
  const user = await getCurrentUser();

  if (!user) {
    redirect("/login");
  }

  const workspaceResult = await resolveWorkspace(workspaceSlug);

  if (!workspaceResult.success || !workspaceResult.data) {
    redirect("/");
  }

  const workspace = workspaceResult.data;

  // A link saved before slugs existed still works, then settles on the slug.
  if (!workspace.canonical) {
    redirect(workspacePath(workspace.slug, "settings", "users"));
  }
  const members = await getWorkspaceMembers(workspace.id);

  return (
    <WorkspaceUsersContent
      workspaceId={workspace.id}
      inviteCode={workspace.inviteCode}
      isOwner={workspace.isOwner}
      canManage={workspace.isOwner || workspace.role === "admin"}
      members={members}
      currentUserId={user.id}
    />
  );
}

