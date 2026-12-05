import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { redirect } from "next/navigation";
import { workspacePath } from "@/lib/slug";
import { WorkspaceSettingsForm } from "@/components/workspace/workspace-settings-form";

interface SettingsPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export default async function SettingsPage({ params }: SettingsPageProps) {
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
    redirect(workspacePath(workspace.slug, "settings"));
  }

  return (
    <WorkspaceSettingsForm
      workspaceId={workspace.id}
      workspaceName={workspace.name}
      theme={workspace.theme}
      workspaceSlug={workspace.slug}
      canManage={workspace.isOwner || workspace.role === "admin"}
      isOwner={workspace.isOwner}
    />
  );
}

