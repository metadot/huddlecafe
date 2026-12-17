import { getCurrentUser } from "@/lib/auth";
import { getMyWorkspaces } from "@/actions/workspaces";
import { redirect } from "next/navigation";
import Link from "next/link";
import { CreateWorkspaceForm } from "@/components/workspace/create-workspace-dialog";
import { StarterRooms } from "@/components/workspace/starter-rooms";
import { workspacePath } from "@/lib/slug";
import { SourceCodeLink } from "@/components/source-code-link";
import { db } from "@/lib/db";
import { offersWorkspaceCreation } from "@/lib/workspace-creation";
import { isInstanceAdmin } from "@/lib/instance-admins";

export default async function HomePage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const workspaces = await getMyWorkspaces();
  if (workspaces.length > 0) redirect(workspacePath(workspaces[0].slug));

  const canCreate = offersWorkspaceCreation(db, user);
  return (
    <div data-office-area className="mt-14 flex min-w-0 flex-1 flex-col overflow-y-auto bg-canvas px-5 pb-8 sm:px-10 md:mt-0 md:py-10">
      <div className={`m-auto w-full ${canCreate ? "max-w-md lg:max-w-4xl" : "max-w-md"}`}>
        {canCreate ? (
          <div className="grid items-center gap-8 lg:grid-cols-[1fr_1.1fr] lg:gap-16">
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
                Set up your team’s office
              </h1>
              <p className="mt-3 text-pretty text-base leading-6 text-ink-2">
                In Huddle Cafe, a workspace is your team’s virtual office.
                See who’s around and join a room for voice or video.
              </p>
              <div className="mt-7">
                <CreateWorkspaceForm />
              </div>
              <p className="mt-3 text-center text-sm text-ink-2">
                Next, you’ll get a link to invite your team.
              </p>
            </div>
            <StarterRooms ownerId={user.id} name={user.name} />
          </div>
        ) : (
          <>
            <h1 className="text-xl font-semibold tracking-tight text-ink">Join your team’s workspace</h1>
            <p className="mt-3 text-base leading-6 text-ink-2">
              Ask your administrator to add you to a workspace, or open an invite link.
            </p>
          </>
        )}
        <footer className="mt-8 flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-line pt-3 text-sm text-ink-3">
          {canCreate && (
            <p className="mr-auto">
              Already invited? Open the link your teammate sent you.
            </p>
          )}
          {isInstanceAdmin(user) && (
            <Link href="/admin" className="inline-flex min-h-11 items-center text-accent-text underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text">
              Instance settings
            </Link>
          )}
          <SourceCodeLink className="inline-flex min-h-11 items-center text-sm" />
        </footer>
      </div>
    </div>
  );
}
