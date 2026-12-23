"use client";

import { useRoomPath } from "./extensions/use-room-path";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type WorkspaceWithMemberCount } from "@/actions/workspaces";
import { moveMemberToOffice, type Office } from "@/actions/offices";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { CreateOfficeDialog } from "./create-office-dialog";
import { OfficeSettingsDialog } from "./office-settings-dialog";
import { InviteDialog } from "./invite-dialog";
import { VoicePanel } from "./voice-panel";
import { useRoomOccupancy } from "./use-room-participants";
import { useVoicePanel } from "./voice-panel-context";
import { useOfficeDoors } from "./use-office-doors";
import { OfficeRadioIndicator } from "./radio-indicator";
import { useCallModeration } from "./call-moderation";
import { UserProfilePopup } from "@/components/chat/user-profile-popup";
import { TypingDots, useChatPanel } from "@/components/chat/chat-panel";
import { useDrawerHidden } from "@/components/layout/nav-drawer";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { AnimatePresence, motion } from "motion/react";
import { itemVariants, listVariants } from "@/lib/motion";
import { PRESENCE_LABEL } from "@/lib/presence";
import { usePresence } from "@/components/presence/presence-provider";
import {
  Volume2,
  Plus,
  Users,
  Link as LinkIcon,
  Mic,
  MicOff,
  Video,
  MonitorUp,
  Hand,
  Settings,
  MessageCircle,
} from "lucide-react";
import { DoorGlyph } from "./door-glyph";
import { officeTitle } from "@/lib/place-words";
import { canMoveInto, canSeeOccupants } from "@/lib/doors";
import { cn } from "@/lib/utils";
import { getOfficeRoomName } from "@/lib/livekit";
import { isHandRaised } from "@/lib/livekit/hands";
import { workspacePath } from "@/lib/slug";

/** The drag payload for a person's row: who, and the room they are in. */
const PERSON_DRAG_TYPE = "application/x-huddlecafe-person";
/** How long "Sent Jo to Focus." stays up. */
const MOVE_NOTE_MS = 5_000;

interface OfficesSidebarProps {
  workspace: WorkspaceWithMemberCount;
  offices: Office[];
  isOwner: boolean;
  currentUserId: string;
  userName: string;
  userAvatarUrl: string | null;
}

/**
 * The row's leading icon. A person's office shows its door, so the room list
 * says at a glance who is open, who asks first and who is shut; a shared room,
 * which has no door, keeps the speaker.
 */
function RoomGlyph({ door, className }: { door: Office["doorState"] | null; className: string }) {
  if (!door) return <Volume2 aria-hidden className={className} />;
  return <DoorGlyph door={door} className={className} />;
}

export function OfficesSidebar({
  workspace,
  offices,
  isOwner,
  currentUserId,
  userName,
  userAvatarUrl,
}: OfficesSidebarProps) {
  const pathname = usePathname();
  const roomPath = useRoomPath();
  const chat = useChatPanel();
  const moderation = useCallModeration();
  const presence = usePresence();
  // Off the screen in the closed drawer: visible to nobody, so not tabbable.
  const drawerHidden = useDrawerHidden();
  // Admins run the workspace like the owner: rooms, settings, members. Only
  // demoting or removing admins, handing over ownership and deleting the
  // workspace stay with the owner.
  const isAdmin = workspace.role === "admin";
  const canManageOffices = isOwner || isAdmin;
  const [isInviteDialogOpen, setIsInviteDialogOpen] = useState(false);
  const voice = useVoicePanel();
  const liveDoors = useOfficeDoors(workspace.id);
  // Your own place comes from this tab's call, at once, rather than waiting a
  // poll; a tab that is not in a call passes nothing and trusts the poll.
  const { people: participantsByRoom, headcounts, admitted, visibility = {} } = useRoomOccupancy(
    offices,
    voice.state.connected && voice.state.officeId
      ? {
          identity: currentUserId,
          name: userName,
          officeId: voice.state.officeId,
          isMicOn: voice.state.micEnabled,
          isCameraOn: voice.state.cameraEnabled,
          isScreenSharing: voice.state.screenShareEnabled,
          handRaisedAt: voice.state.handRaisedAt,
          avatarUrl: userAvatarUrl,
        }
      : null
  );
  // A knock-first door hides who is inside until you are let in (an accepted
  // knock, which only the poll knows about) or are inside yourself.
  // Owners and admins move people: drag a row onto a room, or "Move to" in
  // their profile. Only into rooms the person could walk into themselves
  // (`canMoveInto`); the server checks the same, and their tab walks there.
  const [dragging, setDragging] = useState<{ userId: string; fromOfficeId: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [moveNote, setMoveNote] = useState<string | null>(null);
  useEffect(() => {
    if (!moveNote) return;
    const timer = window.setTimeout(() => setMoveNote(null), MOVE_NOTE_MS);
    return () => window.clearTimeout(timer);
  }, [moveNote]);
  const canMovePerson = (office: Office, userId: string, fromOfficeId: string) =>
    canManageOffices && userId !== currentUserId && office.id !== fromOfficeId
    && canMoveInto({ ownerId: office.ownerId, doorState: liveDoors[office.id]?.doorState ?? office.doorState }, userId);
  const movePerson = async (person: { userId: string; name: string }, office: Office) => {
    const title = officeTitle(office);
    setMoveNote(`Sending ${person.name} to ${title}…`);
    try {
      const result = await moveMemberToOffice(person.userId, office.id);
      setMoveNote(result.success ? `Sent ${person.name} to ${title}.` : result.error ?? "The move did not go through.");
    } catch {
      setMoveNote("The move did not go through. Try again.");
    }
  };

  const occupantsHiddenIn = (office: Office) => {
    const roomName = getOfficeRoomName(office.id);
    return !canSeeOccupants(
      { ownerId: office.ownerId, doorState: liveDoors[office.id]?.doorState ?? office.doorState, occupancyVisibility: visibility[roomName] ?? office.occupancyVisibility },
      currentUserId,
      {
        isInside: (participantsByRoom[roomName] ?? []).some((person) => person.identity === currentUserId),
        hasAdmission: admitted.has(roomName),
      }
    );
  };
  // No unread counts here: room chat is the room's conversation, not mail
  // for you, so only private messages badge anything (the rail and the tab).
  // A room still shows its own count on its chat button, in its header.

  // Everyone in a room, by user, so a face anywhere in the app can say which
  // room rather than just "Online".
  useEffect(() => {
    const byUser: Record<string, string> = {};
    for (const office of offices) {
      if (occupantsHiddenIn(office)) continue;
      for (const person of participantsByRoom[getOfficeRoomName(office.id)] ?? []) {
        byUser[person.identity] = officeTitle(office);
      }
    }
    presence.reportInCall(byUser);
  }, [offices, participantsByRoom, presence, liveDoors, currentUserId, admitted, visibility]);

  // Only this workspace's rooms: the poll's map can still hold entries for a
  // workspace we navigated away from. Hidden rooms count by their headcount,
  // as on their rows and the floor.
  const totalInRooms = offices.reduce((count, office) => {
    const roomName = getOfficeRoomName(office.id);
    return count + (occupantsHiddenIn(office) ? headcounts[roomName] ?? 0 : (participantsByRoom[roomName] ?? []).length);
  }, 0);

  const hasPresenceOnly = offices.some(office => (visibility[getOfficeRoomName(office.id)] ?? office.occupancyVisibility) === "presence" && occupantsHiddenIn(office));

  return (
    <div
      data-offices-sidebar
      data-nav-column
      inert={drawerHidden}
      className="flex w-64 shrink-0 flex-col border-r border-line bg-surface"
    >
      {/* Workspace header */}
      <div className="shrink-0 border-b border-line px-3 py-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-[15px] font-semibold tracking-[-0.01em] text-ink">
              {workspace.name}
            </h2>
            {/*
              Each fact is one unbreakable chunk, and the line wraps between
              them rather than inside them. As a plain flex row with bare text
              nodes, a narrow rail shrank the anonymous items instead of
              moving them, and the counts broke mid-phrase: "3 / members" over
              "1 in a / room". The middle dot went with it — it would dangle at
              a line end once the facts separate, and the two already read
              apart by colour and weight.
            */}
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-ink-3">
              <Users aria-hidden className="h-3 w-3 shrink-0" />
              <span className="whitespace-nowrap">
                {workspace.memberCount} {workspace.memberCount === 1 ? "member" : "members"}
              </span>
              {totalInRooms > 0 && !hasPresenceOnly ? (
                <span className="whitespace-nowrap font-medium text-open">{totalInRooms} in a room</span>
              ) : null}
            </p>
            {/* What a move did, for the eye and for screen readers. */}
            <p role="status" aria-live="polite" className="mt-1 text-[11px] leading-4 text-ink-2 empty:hidden">
              {moveNote}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  onClick={() => setIsInviteDialogOpen(true)}
                  aria-label="Invite link"
                  className="flex h-8 w-8 items-center justify-center rounded-row text-ink-3 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
                >
                  <LinkIcon className="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent>Invite link</TooltipContent>
            </Tooltip>
            {canManageOffices && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Link
                    href={workspacePath(workspace.slug, "settings")}
                    aria-label="Workspace settings"
                    className="flex h-8 w-8 items-center justify-center rounded-row text-ink-3 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
                  >
                    <Settings className="h-4 w-4" />
                  </Link>
                </TooltipTrigger>
                <TooltipContent>Workspace settings</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>
      </div>

      {/* Offices list */}
      <div
        className="min-h-0 flex-1 overflow-y-auto px-2 py-3"
        style={{ paddingBottom: "var(--voice-panel-height, 4.5rem)" }}
      >
        <div className="flex items-center justify-between px-2 pb-1">
          <h3 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-ink-3">
            Rooms
          </h3>
          {canManageOffices && (
            <CreateOfficeDialog workspaceId={workspace.id}>
              <button
                aria-label="Create a room"
                className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-3 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
              >
                <Plus className="h-4 w-4" />
              </button>
            </CreateOfficeDialog>
          )}
        </div>

        <motion.div className="space-y-0.5" variants={listVariants} initial="hidden" animate="visible">
          {offices.length === 0 ? (
            <p className="rounded-row border border-dashed border-line px-3 py-4 text-center text-[12px] leading-5 text-ink-3">
              No rooms yet.
              {canManageOffices && " Create one to get started."}
            </p>
          ) : (
            offices.map((office, index) => {
              const isActive = pathname.includes(`/office/${office.id}`);
              const roomName = getOfficeRoomName(office.id);
              // A person's office has a door and goes by their current name
              // plus the sign on it; a shared room has neither.
              const door = office.ownerId ? liveDoors[office.id]?.doorState ?? office.doorState : null;
              const title = officeTitle(office);
              // Restricted room views contain no participant identities.
              const occupantsHidden = occupantsHiddenIn(office);
              const presenceOnly = occupantsHidden && (visibility[roomName] ?? office.occupancyVisibility) === "presence";
              const participants = occupantsHidden ? [] : participantsByRoom[roomName] || [];
              // Presence-only views never provide a numeric headcount.
              const headcount = occupantsHidden ? headcounts[roomName] ?? 0 : participants.length;
              const typing = chat.typistsFor({ kind: "office", id: office.id }).length > 0;

              return (
                <motion.div key={office.id} className="pb-0.5" variants={itemVariants} custom={index}>
                  {/* The whole room takes a dragged person: its name and the
                      people listed under it, which is where a person looks like
                      they belong. The outline marks that whole block. */}
                  <div
                    data-office-drop={office.id}
                    className={cn(
                      "rounded-row",
                      // While someone is being dragged: the rooms they can go to, and the one under the pointer.
                      dragging && canMovePerson(office, dragging.userId, dragging.fromOfficeId)
                        && "outline-1 -outline-offset-1 outline-dashed outline-accent-text/60",
                      dropTarget === office.id && "bg-raised-hover outline-solid"
                    )}
                    {...(canManageOffices ? {
                      onDragOver: (event: React.DragEvent) => {
                        if (!dragging || !canMovePerson(office, dragging.userId, dragging.fromOfficeId)) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        setDropTarget(office.id);
                      },
                      // Moving between the name and the people inside fires a leave
                      // on the way; only leaving the block clears it.
                      onDragLeave: (event: React.DragEvent) => {
                        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                        setDropTarget((target) => (target === office.id ? null : target));
                      },
                      onDrop: (event: React.DragEvent) => {
                        event.preventDefault();
                        setDropTarget(null);
                        setDragging(null);
                        let person: { userId?: unknown; name?: unknown; fromOfficeId?: unknown };
                        try {
                          person = JSON.parse(event.dataTransfer.getData(PERSON_DRAG_TYPE));
                        } catch {
                          return;
                        }
                        if (typeof person.userId !== "string" || typeof person.name !== "string"
                          || typeof person.fromOfficeId !== "string"
                          || !canMovePerson(office, person.userId, person.fromOfficeId)) return;
                        void movePerson({ userId: person.userId, name: person.name }, office);
                      },
                    } : {})}
                  >
                  {/* Office row: link plus a visible settings cog for the tenant/manager */}
                  <div
                    data-office-row={office.id}
                    className={cn(
                      "group relative flex items-center rounded-row transition-colors",
                      isActive
                        ? "bg-raised text-ink"
                        : "text-ink-2 hover:bg-raised hover:text-ink"
                    )}
                  >
                    {isActive ? (
                      <motion.span
                        layoutId="active-office"
                        aria-hidden
                        className="absolute inset-y-1.5 left-0 w-0.5 bg-accent"
                      />
                    ) : null}
                    <Link
                      href={roomPath(workspace.slug, office.id)}
                      className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-row px-2.5 py-1.5 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-text"
                    >
                      <RoomGlyph
                        door={door}
                        className={cn(
                          "h-4 w-4 shrink-0 transition-colors",
                          // A door keeps its own colour; a shared room's speaker
                          // follows the row.
                          !door && (isActive ? "text-accent-text" : "text-ink-3 group-hover:text-ink-2")
                        )}
                      />
                      <span className="truncate text-[13px] font-medium">
                        {title}
                      </span>
                      {door && door !== "open" ? (
                        <span className="sr-only">, {door === "ask" ? "knock first" : "door closed"}</span>
                      ) : null}
                      <span className="ml-auto flex shrink-0 items-center gap-1.5">
                        <OfficeRadioIndicator officeId={office.id} radioOn={liveDoors[office.id]?.radioOn} />
                        {typing ? <TypingDots className="text-accent-text" /> : null}
                        {presenceOnly ? (
                          <span className="text-[10px] text-ink-3">{office.ownerId && presence.loaded ? PRESENCE_LABEL[presence.statusOf(office.ownerId)] : "Presence only"}</span>
                        ) : headcount > 0 && (
                          <span className="rounded-xs bg-raised px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-ink-2">
                            <span aria-hidden>{headcount}</span>
                            <span className="sr-only">{headcount} inside</span>
                          </span>
                        )}
                      </span>
                    </Link>
                    {(canManageOffices || office.ownerId === currentUserId) && (
                      <OfficeSettingsDialog
                        office={office}
                        workspaceSlug={workspace.slug}
                        canDelete={canManageOffices}
                      >
                        <button
                          type="button"
                          aria-label={`Settings for ${title}`}
                          className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors hover:bg-raised-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
                        >
                          <Settings className="h-3.5 w-3.5" />
                        </button>
                      </OfficeSettingsDialog>
                    )}
                  </div>

                  {/* Who is in the room right now */}
                  {participants.length > 0 && (
                    <ul className="mt-0.5 space-y-0.5 pl-3">
                      <AnimatePresence initial={false}>
                      {participants.map((participant) => (
                        <motion.li initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }} key={participant.identity} className="group/person flex min-w-0 items-center">
                          {/* The native drag lives on a plain element: motion claims onDragStart for its own gestures. */}
                          <div
                            data-person-row={participant.identity}
                            className={cn("flex min-w-0 flex-1 items-center", dragging?.userId === participant.identity && "opacity-50")}
                            {...(canManageOffices && participant.identity !== currentUserId ? {
                              draggable: true,
                              onDragStart: (event: React.DragEvent) => {
                                event.dataTransfer.setData(PERSON_DRAG_TYPE, JSON.stringify({
                                  userId: participant.identity, name: participant.name, fromOfficeId: office.id,
                                }));
                                event.dataTransfer.effectAllowed = "move";
                                setDragging({ userId: participant.identity, fromOfficeId: office.id });
                              },
                              onDragEnd: () => { setDragging(null); setDropTarget(null); },
                            } : {})}
                            onContextMenu={moderation ? (event) => moderation.openMenu(event, {
                              officeId: office.id, identity: participant.identity, name: participant.name, micOn: participant.isMicOn,
                            }) : undefined}
                          >
                            <UserProfilePopup
                              user={{
                                id: participant.identity,
                                name: participant.name,
                                avatarUrl: participant.avatarUrl,
                              }}
                              currentUserId={currentUserId}
                              voiceRoom={{
                                name: title,
                                workspaceName: workspace.name,
                                href: roomPath(workspace.slug, office.id),
                              }}
                              inCall={{ officeId: office.id, micOn: participant.isMicOn }}
                              moveTo={canManageOffices && participant.identity !== currentUserId ? {
                                rooms: offices
                                  .filter((room) => canMovePerson(room, participant.identity, office.id))
                                  .map((room) => ({ id: room.id, title: officeTitle(room) })),
                                onMove: (officeId: string) => {
                                  const room = offices.find((candidate) => candidate.id === officeId);
                                  if (room) void movePerson({ userId: participant.identity, name: participant.name }, room);
                                },
                              } : undefined}
                              side="right"
                              align="start"
                            >
                              <button
                                type="button"
                                aria-label={`Profile for ${participant.name}`}
                                className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-row px-2 py-1 text-left transition-colors hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-text"
                              >
                                <PresenceAvatar
                                  size="sm"
                                  name={participant.name}
                                  seed={participant.identity}
                                  avatarUrl={participant.avatarUrl}
                                  status={presence.statusOf(participant.identity)}
                                  className={cn(
                                    "rounded-sm",
                                    participant.isMicOn && "ring-2 ring-open/70"
                                  )}
                                />
                                <span className="min-w-0 flex-1 truncate text-[12px] text-ink-2">
                                  {participant.name}
                                </span>
                                <span className="ml-auto flex shrink-0 items-center gap-1">
                                  {isHandRaised(participant.handRaisedAt) && (
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <Hand className="size-3.5 text-ask" />
                                      </TooltipTrigger>
                                      <TooltipContent side="top">Hand up</TooltipContent>
                                    </Tooltip>
                                  )}
                                  {participant.isScreenSharing && (
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <MonitorUp className="h-3.5 w-3.5 text-open" />
                                      </TooltipTrigger>
                                      <TooltipContent side="top">Sharing screen</TooltipContent>
                                    </Tooltip>
                                  )}
                                  {participant.isCameraOn && (
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <Video className="h-3.5 w-3.5 text-open" />
                                      </TooltipTrigger>
                                      <TooltipContent side="top">Camera on</TooltipContent>
                                    </Tooltip>
                                  )}
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      {participant.isMicOn ? (
                                        <Mic className="h-3.5 w-3.5 text-open" />
                                      ) : (
                                        <MicOff className="h-3.5 w-3.5 text-ink-3" />
                                      )}
                                    </TooltipTrigger>
                                    <TooltipContent side="top">
                                      {participant.isMicOn ? "Mic on" : "Mic off"}
                                    </TooltipContent>
                                  </Tooltip>
                                </span>
                              </button>
                            </UserProfilePopup>
                            {participant.identity !== currentUserId ? (
                              <button
                                type="button"
                                aria-label={`Message ${participant.name}`}
                                aria-busy={chat.openingDM === participant.identity}
                                disabled={!!chat.openingDM}
                                onClick={() => void chat.openDM(participant.identity)}
                                className="mr-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-sm text-ink-3 opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text disabled:opacity-40 group-hover/person:opacity-100"
                              >
                                <MessageCircle aria-hidden className="h-3.5 w-3.5" />
                              </button>
                            ) : (
                              // Your own row has no Message button; hold its place so the
                              // icons line up with everyone else's.
                              <span aria-hidden className="mr-1 h-8 w-8 shrink-0" />
                            )}
                          </div>
                        </motion.li>
                      ))}
                      </AnimatePresence>
                    </ul>
                  )}
                  </div>
                </motion.div>
              );
            })
          )}
        </motion.div>
      </div>

      {chat.navigationError ? (
        <p role="status" className="px-3 py-2 text-[12px] leading-5 text-ink-2">
          {chat.navigationError}
        </p>
      ) : null}

      {/* Voice / user panel */}
      <VoicePanel
        userId={currentUserId}
        userName={userName}
        userAvatarUrl={userAvatarUrl}
        userSettingsHref={workspacePath(workspace.slug, "user-settings")}
      />

      {/* Invite Dialog */}
      <InviteDialog
        // Remount when the code rotates (e.g. after a removal) so it never
        // shows a dead link.
        key={workspace.inviteCode}
        open={isInviteDialogOpen}
        onOpenChange={setIsInviteDialogOpen}
        inviteCode={workspace.inviteCode}
        workspaceName={workspace.name}
        workspaceId={workspace.id}
        canRegenerate={canManageOffices}
      />
    </div>
  );
}
