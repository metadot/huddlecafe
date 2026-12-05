import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { redirect } from "next/navigation";
import { workspacePath } from "@/lib/slug";
import { getWorkspaceInviteSettings } from "@/actions/workspaces";
import { readSettingsLinkConfig } from "@/lib/workspace-settings-link.mjs";
import { AccessSettingsForm } from "@/components/workspace/access-settings-form";

interface AccessPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export default async function AccessPage({ params }: AccessPageProps) {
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
    redirect(workspacePath(workspace.slug, "settings", "access"));
  }

  const current = await getWorkspaceInviteSettings(workspace.id);
  if (!current.success || !current.data) redirect("/");

  return (
    <AccessSettingsForm
      key={workspace.id}
      initial={current.data}
      settingsLinkLabel={current.data.isOwner ? readSettingsLinkConfig()?.label ?? null : null}
      workspaceId={workspace.id}
      canManage={workspace.isOwner || workspace.role === "admin"}
    />
  );
}

