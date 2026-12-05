import { getCurrentUser } from "@/lib/auth";
import { getMyWorkspaces } from "@/actions/workspaces";
import { redirect } from "next/navigation";
import { MessagesSidebar } from "@/components/chat/messages-sidebar";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { VoicePanel } from "@/components/office/voice-panel";
import { workspacePath } from "@/lib/slug";

/**
 * Private messages, laid out like a workspace: the Messages column stands
 * where a room list stands, and the conversation itself fills the main view.
 */
export default async function MessagesLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();

  if (!user) {
    redirect("/login");
  }

  // Pre-scoping threads belong to no workspace; the cog leads to the first
  // workspace's own settings, as the Messages list answers to that one.
  const [firstWorkspace] = await getMyWorkspaces();

  return (
    <>
      <MessagesSidebar />
      {children}
      {/*
        The same bottom-left user bar as the room list, for the same reason
        as in the workspace Messages layout: clicking the badge opens the
        presence menu here too, not the rail's different avatar menu.
      */}
      <div data-chat-user-bar>
        <VoicePanel
          userId={user.id}
          userName={user.name}
          userAvatarUrl={resolvedAvatarUrl(user)}
          userSettingsHref={firstWorkspace ? workspacePath(firstWorkspace.slug, "user-settings") : "/"}
        />
      </div>
    </>
  );
}
