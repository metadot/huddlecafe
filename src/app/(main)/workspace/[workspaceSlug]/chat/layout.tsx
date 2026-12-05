import { getCurrentUser } from "@/lib/auth";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { redirect } from "next/navigation";
import { MessagesSidebar } from "@/components/chat/messages-sidebar";
import { ThemeSync } from "@/components/workspace/theme-sync";
import { effectiveTheme } from "@/lib/effective-theme";
import { workspacePath } from "@/lib/slug";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { VoicePanel } from "@/components/office/voice-panel";

/**
 * Private messages for one workspace, laid out like the workspace itself:
 * the Messages column stands where a room list stands, and the conversation
 * fills the main view. A thread belongs to this workspace, so its list,
 * its people picker, and its unread all answer to it.
 */
export default async function WorkspaceMessagesLayout({ children, params }: {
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

  if (!workspace.canonical) {
    redirect(workspacePath(workspace.slug, "chat"));
  }

  return (
    <>
      <ThemeSync theme={effectiveTheme(workspace.myTheme, workspace.theme)} />
      <MessagesSidebar workspaceSlug={workspace.slug} />
      {children}
      {/*
        The same bottom-left user bar as the room list, reused rather than
        rebuilt: avatar, presence menu, mic/deafen (a call outlives this
        page) and the cog. Messages is a sibling of the floor, so without
        this the badge falls back to the rail's different avatar menu and
        clicking it means something else here. Its presence is also what
        hides the rail's own user menu (globals.css), so there is only
        ever one. The panel is fixed and spans rail + column; here the
        column is the 16rem Messages list, which is the panel's default
        width. On a phone it has no drawer column to ride, so globals.css
        lifts the marked bar above the rail and scrim when the drawer opens.
      */}
      <div data-chat-user-bar>
        <VoicePanel
          userId={user.id}
          userName={user.name}
          userAvatarUrl={resolvedAvatarUrl(user)}
          userSettingsHref={workspacePath(workspace.slug, "user-settings")}
        />
      </div>
    </>
  );
}
