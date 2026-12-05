import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { redirect } from "next/navigation";
import { workspacePath } from "@/lib/slug";
import { SettingsSection } from "@/components/workspace/settings-section";
import { ChatSoundsSetting } from "@/components/workspace/user-settings-controls";

interface SoundsPageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export default async function SoundsPage({ params }: SoundsPageProps) {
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

  if (!workspace.canonical) {
    redirect(workspacePath(workspace.slug, "user-settings", "sounds"));
  }

  return (
    <div className="max-w-2xl space-y-10 p-4 sm:p-6 lg:p-8">
      <SettingsSection title="Chat sounds">
        <ChatSoundsSetting />
      </SettingsSection>
    </div>
  );
}
