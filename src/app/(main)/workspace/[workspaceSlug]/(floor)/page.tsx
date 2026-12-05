import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { getOffices } from "@/actions/offices";
import { redirect } from "next/navigation";
import { RoomDirectory } from "@/components/office/room-directory";
import { FloorTransition } from "@/components/office/floor-transition";
import { workspacePath } from "@/lib/slug";

interface WorkspacePageProps {
  params: Promise<{ workspaceSlug: string }>;
}

export default async function WorkspacePage({ params }: WorkspacePageProps) {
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
    redirect(workspacePath(workspace.slug));
  }

  const offices = await getOffices(workspace.id);

  return (
    <FloorTransition className="flex min-w-0 flex-1">
      {/* Main Content - the rooms themselves */}
      <div data-office-area className="min-w-0 flex-1 overflow-y-auto bg-canvas">
        <RoomDirectory
          workspaceId={workspace.id}
          workspaceSlug={workspace.slug}
          workspaceName={workspace.name}
          offices={offices}
          canManage={workspace.isOwner || workspace.role === "admin"}
          currentUserId={user.id}
        />
      </div>
    </FloorTransition>
  );
}
