import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { redirect } from "next/navigation";
import { workspacePath } from "@/lib/slug";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { SettingsSection } from "@/components/workspace/settings-section";
import { ProfilePictureSetting } from "@/components/workspace/profile-picture-setting";

interface ProfilePageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export default async function ProfilePage({ params }: ProfilePageProps) {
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
    redirect(workspacePath(workspace.slug, "user-settings", "profile"));
  }

  return (
    <div className="max-w-2xl space-y-10 p-4 sm:p-6 lg:p-8">
      <SettingsSection
        title="Profile picture"
        description="Shown beside your name everywhere in Huddle Cafe, to everyone you share a workspace with."
      >
        <ProfilePictureSetting
          userId={user.id}
          name={user.name}
          avatarUrl={resolvedAvatarUrl(user)}
          // Only an uploaded picture can be removed; a Gravatar is managed there.
          uploaded={!!user.avatarUrl}
        />
      </SettingsSection>
    </div>
  );
}
