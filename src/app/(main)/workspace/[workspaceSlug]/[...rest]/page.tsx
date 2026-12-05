import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { redirect } from "next/navigation";
import { workspacePath } from "@/lib/slug";

interface CatchAllPageProps {
  params: Promise<{ workspaceSlug: string; rest: string[] }>;
}

/**
 * Anything under a workspace that no route matches: a mistyped or stale
 * link lands on the workspace home instead of a 404. A workspace the
 * person cannot see goes to the root, which sends them to their first
 * workspace — the same answer a bad slug gets from the floor itself.
 */
export default async function CatchAllPage({ params }: CatchAllPageProps) {
  const { workspaceSlug } = await params;
  const user = await getCurrentUser();

  if (!user) {
    redirect("/login");
  }

  const workspaceResult = await resolveWorkspace(workspaceSlug);

  if (!workspaceResult.success || !workspaceResult.data) {
    redirect("/");
  }

  redirect(workspacePath(workspaceResult.data.slug));
}
