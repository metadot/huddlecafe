import { getCurrentUser } from "@/lib/auth";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { ThemeSync } from "@/components/workspace/theme-sync";
import { effectiveTheme } from "@/lib/effective-theme";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { getOffices } from "@/actions/offices";
import { redirect } from "next/navigation";
import { OfficesSidebar } from "@/components/office/offices-sidebar";

/**
 * The floor: the workspace landing and the rooms off it. The room list
 * lives here, in a layout, so walking from the landing into a room (or
 * room to room) never remounts it — its occupancy polls, its scroll
 * position and the voice panel at its foot all survive the walk, and
 * only the main view changes. Settings and Messages are siblings of
 * this group with columns of their own, so they never see this one.
 *
 * Canonicalising a legacy `0x…` URL is left to the leaf pages, which
 * know which room was asked for; the list links by slug either way.
 */
export default async function FloorLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspaceSlug: string }>;
}) {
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
  const offices = await getOffices(workspace.id);

  return (
    <>
      <ThemeSync theme={effectiveTheme(workspace.myTheme, workspace.theme)} />
      {/* Middle Sidebar - Offices */}
      <OfficesSidebar
        workspace={workspace}
        offices={offices}
        isOwner={workspace.isOwner}
        currentUserId={user.id}
        userName={user.name}
        userAvatarUrl={resolvedAvatarUrl(user)}
      />
      {children}
    </>
  );
}
