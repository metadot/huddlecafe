import { getCurrentUser } from "@/lib/auth";
import { getMyWorkspaces } from "@/actions/workspaces";
import { redirect } from "next/navigation";
import Link from "next/link";
import { Building2, Plus } from "lucide-react";
import { CreateWorkspaceDialog } from "@/components/workspace/create-workspace-dialog";
import { workspacePath } from "@/lib/slug";
import { SourceCodeLink } from "@/components/source-code-link";
import { db } from "@/lib/db";
import { offersWorkspaceCreation } from "@/lib/workspace-creation";
import { isInstanceAdmin } from "@/lib/instance-admins";

export default async function HomePage() {
  const user = await getCurrentUser();

  if (!user) {
    redirect("/login");
  }

  const workspaces = await getMyWorkspaces();

  // If user has workspaces, redirect to the first one
  if (workspaces.length > 0) {
    redirect(workspacePath(workspaces[0].slug));
  }

  // Otherwise, show empty state. An install that keeps workspace creation to
  // its administrators shows everyone else how to get into one instead.
  const canCreate = offersWorkspaceCreation(db, user);
  return (
    <div className="flex flex-1 items-center justify-center bg-canvas px-6">
      <div className="max-w-md text-center">
        <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-panel border border-line bg-surface shadow-panel">
          <Building2 className="h-6 w-6 text-accent-text" aria-hidden />
        </div>
        <h1 className="text-[24px] font-semibold tracking-[-0.02em] text-ink">
          You are not in a workspace yet
        </h1>
        {canCreate ? (
          <>
            <p className="mx-auto mt-2 max-w-sm text-[14px] leading-6 text-ink-2">
              A workspace is your team’s floor: rooms people drop into, and the
              chat around them. Create one, or open the invite someone sent you.
            </p>
            <div className="mt-6 flex items-center justify-center gap-2">
              <CreateWorkspaceDialog>
                <button className="inline-flex h-10 items-center gap-2 rounded-row bg-accent px-4 text-[13px] font-semibold text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text">
                  <Plus className="h-4 w-4" aria-hidden />
                  Create a workspace
                </button>
              </CreateWorkspaceDialog>
            </div>
            <p className="mt-4 text-[12px] text-ink-3">
              Got an invite link? Open it and you will land straight in the team.
            </p>
          </>
        ) : (
          <p className="mx-auto mt-2 max-w-sm text-[14px] leading-6 text-ink-2">
            Ask your administrator to add you to a workspace, or open an invite link.
          </p>
        )}
        {isInstanceAdmin(user) ? (
          <p className="mt-6 text-[13px] text-ink-2">
            You run this install.{" "}
            <Link
              href="/admin"
              className="font-medium text-accent-text underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
            >
              Instance settings
            </Link>{" "}
            decide who may sign up and create workspaces.
          </p>
        ) : null}
        <p className="mt-8">
          <SourceCodeLink />
        </p>
      </div>
    </div>
  );
}
