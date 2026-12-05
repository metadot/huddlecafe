import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { redirect } from "next/navigation";
import { workspacePath } from "@/lib/slug";

interface UserSettingsPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

/** Your settings opens on Profile, its first section. */
export default async function UserSettingsPage({ params }: UserSettingsPageProps) {
  const { workspaceSlug } = await params;

  const workspaceResult = await resolveWorkspace(workspaceSlug);

  if (!workspaceResult.success || !workspaceResult.data) {
    redirect("/");
  }

  redirect(workspacePath(workspaceResult.data.slug, "user-settings", "profile"));
}
