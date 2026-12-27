import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { getOffice } from "@/actions/offices";
import { redirect } from "next/navigation";
import { OfficeRoom } from "@/components/office/office-room";
import { FloorTransition } from "@/components/office/floor-transition";
import { workspacePath } from "@/lib/slug";
import { officeTitle, placeWordOf } from "@/lib/place-words";

interface OfficePageProps {
  params: Promise<{ workspaceSlug: string; officeId: string }>;
  searchParams?: Promise<{ entry?: string }>;
}

export default async function OfficePage({ params, searchParams }: OfficePageProps) {
  const { workspaceSlug, officeId } = await params;
  const user = await getCurrentUser();

  if (!user) {
    redirect("/login");
  }

  const workspaceResult = await resolveWorkspace(workspaceSlug);

  if (!workspaceResult.success || !workspaceResult.data) {
    redirect("/");
  }

  const workspace = workspaceResult.data;
  const invitePreview = (await searchParams)?.entry === "invite";

  if (!workspace.canonical) {
    redirect(`${workspacePath(workspace.slug, "office", officeId)}${invitePreview ? "?entry=invite" : ""}`);
  }

  const officeResult = await getOffice(officeId);

  if (!officeResult.success || !officeResult.data) {
    redirect(workspacePath(workspace.slug));
  }

  const office = officeResult.data;
  const entryStateKey = [office.id, invitePreview ? "invite" : "call"].join(":");

  // Reached through another workspace's URL: the room is real and the viewer
  // may well be in both, but the page would then hand the call that
  // workspace's name and slug, and the mini call would lead back here rather
  // than to the room's own floor.
  if (office.workspaceId !== workspace.id) {
    redirect(workspacePath(workspace.slug));
  }

  return (
    <FloorTransition className="flex min-w-0 flex-1">
      {/* Main Content - Office Room */}
      <div data-office-area className="min-w-0 flex-1 bg-canvas">
        <OfficeRoom
          key={entryStateKey}
          invitePreview={invitePreview}
          roomSetup={office.ownerId === user.id || (office.ownerId === null && (workspace.isOwner || workspace.role === "admin"))
            ? { office, canDelete: workspace.isOwner || workspace.role === "admin" }
            : undefined}
          // Wider than the settings, as on the server (canControlRoom): whoever
          // runs the workspace may decorate anybody's room.
          canSetWallpaper={office.ownerId === user.id || workspace.isOwner || workspace.role === "admin"}
          officeId={office.id}
          // A personal office goes by its tenant's current name and the sign
          // on their door.
          officeName={officeTitle(office)}
          // What the room is drawn as while its wall is plain.
          sign={office.ownerId ? placeWordOf(office.placeWord) : office.name}
          wallpaper={office.wallpaper}
          // Set only in your own office, so the door control appears nowhere else.
          ownDoorState={office.ownerId === user.id ? office.doorState : undefined}
          // Any person's office shows its door beside its name.
          doorState={office.ownerId ? office.doorState : undefined}
          // Whose door it is, so the knock page can say whether they are around.
          ownerId={office.ownerId}
          ownerName={office.ownerName ?? null}
          ownerAvatarUrl={office.ownerAvatarUrl}
          officeDescription={office.description}
          workspaceId={workspace.id}
          workspaceSlug={workspace.slug}
          workspaceName={workspace.name}
        />
      </div>
    </FloorTransition>
  );
}
