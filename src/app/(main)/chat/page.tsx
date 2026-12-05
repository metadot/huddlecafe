import { getMyWorkspaces } from "@/actions/workspaces";
import { workspacePath } from "@/lib/slug";
import { redirect } from "next/navigation";
import { NoConversationRedirect } from "./no-workspace";

/**
 * Messages live under their workspace now. This address predates that, so
 * it settles on the first workspace's Messages; someone in no workspace
 * gets an explanation rather than a dead page.
 */
export default async function LegacyMessagesPage() {
  const workspaces = await getMyWorkspaces();
  const first = workspaces[0];

  if (first) {
    redirect(workspacePath(first.slug, "chat"));
  }

  return <NoConversationRedirect />;
}
