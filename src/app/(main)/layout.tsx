import { WorkspaceStateIdentity } from "@/components/workspace/workspace-state-provider";
import { RoomExtensionsProvider } from "@/components/office/extensions/provider";
import { getCurrentUser } from "@/lib/auth";
import { redirect } from "next/navigation";
import { getMyWorkspaces } from "@/actions/workspaces";
import { WorkspacesSidebar } from "@/components/workspace/workspaces-sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionWatcher } from "@/components/session-watcher";
import { PresenceProvider } from "@/components/presence/presence-provider";
import { CallPresence } from "@/components/presence/call-presence";
import { NavDrawerProvider, NavDrawerScrim, NavDrawerToggle } from "@/components/layout/nav-drawer";
import { VoicePanelProvider } from "@/components/office/voice-panel-context";
import { CallModerationProvider } from "@/components/office/call-moderation";
import { CallProvider } from "@/components/office/call-provider";
import { AppOriginProvider } from "@/components/app-origin";
import { appUrl, liveKitUrl } from "@/lib/public-urls";
import { ChatLauncher, ChatPanel, ChatPanelProvider } from "@/components/chat/chat-panel";
import { PushNotifications } from "@/components/push/push-notifications";
import { KnockInbox } from "@/components/office/knock-inbox";
import { InstallBand } from "@/components/install/install-band";
import { UpdateBand } from "@/components/update/update-band";
import { buildCommit } from "@/lib/build-info";
import { getPushConfig } from "@/lib/push/config";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { db } from "@/lib/db";
import { offersWorkspaceCreation } from "@/lib/workspace-creation";
import { isInstanceAdmin } from "@/lib/instance-admins";
import { readOnboarding } from "@/lib/onboarding";
import { SelfOnboarding } from "@/components/workspace/onboarding-provider";
import { InviteRecoveryProvider } from "@/components/workspace/invite-recovery-provider";
import { MeetingRecordingProvider } from "@/components/office/meeting-recording-notice";
import { meetingRecordingConfig } from "@/lib/meeting-recordings/config";

export default async function MainLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const user = await getCurrentUser();

  if (!user) {
    redirect("/login");
  }

  const workspaces = await getMyWorkspaces();
  const displayUser = { ...user, avatarUrl: resolvedAvatarUrl(user) };
  const pilotId = meetingRecordingConfig()?.workspaceId;
  const recordingWorkspaceId = workspaces.find(({ id }) => id === pilotId)?.id;

  return (
    <AppOriginProvider origin={appUrl()}>
    <PresenceProvider userId={user.id}>
      <WorkspaceStateIdentity userId={user.id} />
      {/* Only in a browser tab, never in the installed app. Outside the shell,
          which gives up the band's height (globals.css). A new build on the
          server takes its place, in the installed app too. */}
      <UpdateBand build={buildCommit()}>
      {workspaces.length > 0 && <InstallBand />}
      </UpdateBand>
      <ChatPanelProvider
        key={user.id}
        user={displayUser}
        workspaces={workspaces.map(({ id, name, slug }) => ({ id, name, slug }))}
      >
        <RoomExtensionsProvider actorId={user.id}>
        <InviteRecoveryProvider key={user.id}>
        <TooltipProvider>
          <NavDrawerProvider>
          {/* The call sits above every page: walking off the floor, into a
              private conversation or into settings no longer ends it. */}
          <VoicePanelProvider>
          {/* Runtime, not build time: one image serves every domain. */}
          <CallProvider liveKitUrl={liveKitUrl()}>
          <CallModerationProvider canModerate={isInstanceAdmin(user)} currentUserId={user.id}>
            <SessionWatcher userId={user.id} />
            {/* A call is being here: talking in a meeting never reads as Away. */}
            <CallPresence />
            {/* Here, not on the floor: whoever is knocked on is usually in their own office. */}
            <KnockInbox />
            {/* The public key is read per request, so keys can change without a rebuild. */}
            <PushNotifications publicKey={getPushConfig()?.publicKey ?? null} userId={user.id} />
            {/* Left Sidebar - Workspaces */}
            <WorkspacesSidebar workspaces={workspaces} user={displayUser} canCreateWorkspace={offersWorkspaceCreation(db, user)}
              instanceAdmin={isInstanceAdmin(user)} recordingWorkspaceId={recordingWorkspaceId} />

            {/* Main Content */}
            <main className="chat-main flex min-h-0 min-w-0 flex-1">
              {/* A tall room scrolls independently of the conversation beside it. */}
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
                <SelfOnboarding initial={readOnboarding(db, user.id)} />
                <MeetingRecordingProvider workspaceId={recordingWorkspaceId}>
                  <div className="flex min-h-0 min-w-0 flex-1">{children}</div>
                </MeetingRecordingProvider>
              </div>
              <ChatPanel />
            </main>

            {/* These three only appear where the columns do not fit (globals.css) */}
            <NavDrawerScrim />
            <NavDrawerToggle />
            <ChatLauncher />
          </CallModerationProvider>
          </CallProvider>
          </VoicePanelProvider>
          </NavDrawerProvider>
        </TooltipProvider>
        </InviteRecoveryProvider>
        </RoomExtensionsProvider>
      </ChatPanelProvider>
    </PresenceProvider>
    </AppOriginProvider>
  );
}
