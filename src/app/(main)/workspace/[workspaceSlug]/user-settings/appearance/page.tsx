import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { redirect } from "next/navigation";
import { workspacePath } from "@/lib/slug";
import { SettingsSection } from "@/components/workspace/settings-section";
import { ThemePicker } from "@/components/workspace/theme-picker";

interface AppearancePageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export default async function AppearancePage({ params }: AppearancePageProps) {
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
    redirect(workspacePath(workspace.slug, "user-settings", "appearance"));
  }

  return (
    <div className="max-w-2xl space-y-10 p-4 sm:p-6 lg:p-8">
      <SettingsSection
        title="Theme"
        description="The palette you see in this workspace. The workspace theme is the default for everyone; your choice here changes it only for you."
      >
        <ThemePicker
          workspaceId={workspace.id}
          current={workspace.myTheme}
          workspaceTheme={workspace.theme}
        />
      </SettingsSection>
    </div>
  );
}
