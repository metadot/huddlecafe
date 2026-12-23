"use client";

import { RoomExtras } from "./extensions/room-extras";
import { InviteRoomPreview } from "./invite-room-preview";
import { MicrophoneRecovery } from "./microphone-recovery";
import { SharedScreenViewer } from "./shared-screen-viewer";

import { createContext, useContext, useState, useEffect, useMemo, useRef } from "react";
import {
  MediaDeviceMenu,
  DisconnectButton,
  useTracks,
  useParticipants,
  useLocalParticipant,
  TrackRefContext,
  VideoTrack,
  useTrackRefContext,
  isTrackReference,
  useIsSpeaking,
  useConnectionState,
} from "@livekit/components-react";
import type { TrackReferenceOrPlaceholder } from "@livekit/components-react";
import "@livekit/components-styles";
import { ConnectionState, Track, type Participant } from "livekit-client";
import Link from "next/link";
import { useVoicePanel } from "./voice-panel-context";
import { useCallModeration } from "./call-moderation";
import { useCall, useCallHands, type CallRefusal } from "./call-provider";
import { useKeyboardShortcuts } from "./keyboard-shortcuts";
import { useControlsIdle } from "./use-controls-idle";
import { RoomToolbar, type RoomSetup } from "./room-toolbar";
import { focusBack } from "./toolbar-button";
import { useRoomLayout } from "./use-room-layout";
import { useCompactRoomNavigation } from "@/components/layout/compact-room-navigation";
import { useChatPanel } from "@/components/chat/chat-panel";
import { CONTROL_BAR_TONE } from "./media-tones";
import {
  Loader2,
  Mic,
  MicOff,
  Video,
  VideoOff,
  Monitor,
  MonitorUp,
  MonitorX,
  MonitorOff,
  ArrowLeftRight,
  LogOut,
  Hand,
  HeadphoneOff,
  PanelBottomClose,
  PanelBottomOpen,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { avatarTint } from "@/lib/avatar";
import { KnockAtDoor } from "./knock-at-door";
import { MicMenu } from "./mic-menu";
import { useOfficeDoors } from "./use-office-doors";
import { useOfficeUnread } from "./use-office-unread";
import { useWorkspaceState } from "@/components/workspace/workspace-state-store";
import { WorkspaceStateNotice } from "@/components/workspace/workspace-state-notice";
import { RoomHeader } from "./room-header";
import { RoomRadio } from "./room-radio";
import { AloneInRoom } from "./alone-in-room";
import { WallpaperDialog, type WallpaperDraft } from "./wallpaper-dialog";
import { WallpaperLayer } from "./wallpaper-layer";
import { useRoomPeople } from "./use-room-people";
import { hungWallpaper, parseWallpaper, type JustHung } from "@/lib/wallpapers";
import { handsMessage } from "@/lib/livekit/hands";
import { useDeafenedIdentities } from "./use-deafened";
import { shouldMirrorVideo } from "@/lib/livekit/video-mirror";
import { resolveStageLayout } from "@/lib/stage-layout";
import type { DoorState } from "@/lib/doors";

interface OfficeRoomProps {
  invitePreview?: boolean;
  roomSetup?: RoomSetup;
  /** Whether this person may change what hangs on the wall. */
  canSetWallpaper?: boolean;
  officeId: string;
  officeName: string;
  /** The word on the door, or a shared room's own name: what its drawing shows. */
  sign: string;
  /** What hung on the wall when the page was rendered. */
  wallpaper: string | null;
  officeDescription: string | null;
  workspaceId: string;
  workspaceSlug: string;
  /** For the mini call, which names the room's own workspace, not the one on screen. */
  workspaceName: string;
  /** Your own office's door, so you can change it mid-call; absent elsewhere. */
  ownDoorState?: DoorState;
  /** A person's office's door, shown beside its name; absent for shared rooms. */
  doorState?: DoorState;
  /** The tenant of a person's office, for the knock page; null for shared rooms. */
  ownerId?: string | null;
  ownerName?: string | null;
}

const NO_ACCESS_COPY = {
  removed: {
    title: (office: string) => `You no longer have access to ${office}`,
    detail: "You were removed from this workspace. Ask an owner or admin for a new invite to come back.",
  },
  denied: {
    title: (office: string) => `You don't have access to ${office}`,
    detail:
      "You're not a member of this workspace, or this office no longer exists. Ask an owner or admin for an invite.",
  },
  deleted: {
    title: (office: string) => `${office} was deleted`,
    detail: "The call ended because this office was deleted.",
  },
  closed: {
    title: (office: string) => `The door of ${office} is closed`,
    detail: "They are not taking visitors right now. Try again later, or send them a message.",
  },
  roomsClosed: {
    title: () => "This workspace’s rooms are closed",
    detail: "You can still read its chat history. Ask the owner to reopen its rooms.",
  },
  suspended: {
    title: () => "This workspace is suspended",
    detail: "Contact the workspace operator. Your other workspaces are still available.",
  },
} as const;

/**
 * The office page's view of the call.
 *
 * It does not own the connection any more: it asks the shell to put this tab
 * in this room (`join`, which does nothing for the room you are already in),
 * and then either explains why that did not happen or draws the floor. The
 * call itself is in `call-provider.tsx`, above every page, so walking off this
 * one no longer ends it.
 */
export function OfficeRoom({
  invitePreview = false,
  roomSetup,
  canSetWallpaper,
  officeId,
  officeName,
  sign,
  wallpaper,
  officeDescription,
  workspaceId,
  workspaceSlug,
  workspaceName,
  ownDoorState,
  doorState,
  ownerId = null,
  ownerName = null,
}: OfficeRoomProps) {
  const call = useCall();
  const { join } = call;
  const workspaceState = useWorkspaceState(workspaceId);
  const [entered, setEntered] = useState(!invitePreview);
  // Asked once, on arrival. Nothing takes this page's pointer away while it
  // is here — leaving a room the page is not about leaves it alone — so there
  // is nothing to put back, and an effect that watched for that would re-join
  // the room you had just deliberately left, in the moment between the leave
  // and the navigation away from it.
  useEffect(() => {
    if (entered) join({ id: officeId, name: officeName, workspaceId, workspaceSlug, workspaceName });
  }, [entered, join, officeId, officeName, workspaceId, workspaceSlug, workspaceName]);

  // A refusal belongs to the office it was about: one next door says nothing
  // here, and neither does one left over from the room we walked out of. Nor
  // does one about a room we turn out to be in: being in it is the answer.
  const inThisRoom = call.joined?.id === officeId;
  const refusal = !inThisRoom && call.refusal?.officeId === officeId
    ? workspaceState?.status === "closed" ? { ...call.refusal, kind: "roomsClosed" as const } : call.refusal
    : null;

  if (invitePreview && !inThisRoom && refusal?.kind !== "knock") {
    const reason = !refusal ? null : refusal.kind === "capacity" ? "Huddle Cafe is at capacity right now. Try again shortly. Your current call is unchanged."
      : refusal.kind === "error" ? refusal.message ?? "Couldn’t join this room. Try again."
      : refusal.kind === "otherTab" ? "You’re in this room in another tab. Trying again will use this tab."
      : refusal.kind === "superseded" ? "You joined another room in a different tab. Choose this room to return."
      : NO_ACCESS_COPY[refusal.kind as keyof typeof NO_ACCESS_COPY]?.detail ?? "Couldn’t join this room. Try again.";
    return <div className="flex h-full min-h-0 flex-col"><WorkspaceStateNotice workspaceId={workspaceId} />
      <InviteRoomPreview officeId={officeId} officeName={officeName} officeDescription={officeDescription} workspaceId={workspaceId} workspaceSlug={workspaceSlug} workspaceName={workspaceName}
        currentRoom={call.joined?.name ?? null} joining={entered && !refusal} reason={reason} retryAt={refusal?.retryAt}
        onJoin={() => { if (entered || refusal) call.retry(); setEntered(true); }} />
    </div>;
  }

  if (refusal?.kind === "knock") {
    return <KnockAtDoor officeId={officeId} officeName={officeName} ownerId={ownerId} ownerName={ownerName} onAdmitted={call.retry} />;
  }

  if (refusal) {
    return <div className="flex h-full min-h-0 flex-col"><WorkspaceStateNotice workspaceId={workspaceId} /><Refused officeName={officeName} refusal={refusal} onRetry={call.retry} /></div>;
  }

  if (!inThisRoom) {
    return (
      <div className="flex h-full items-center justify-center bg-canvas">
        <div className="text-center">
          <Loader2 className="h-8 w-8 animate-spin text-accent-text mx-auto mb-4" />
          <p className="text-ink-2">Connecting to {officeName}...</p>
        </div>
      </div>
    );
  }

  return (
    <RoomContent
      focusHeading={invitePreview}
      roomSetup={roomSetup}
      canSetWallpaper={canSetWallpaper}
      officeName={officeName}
      sign={sign}
      wallpaper={wallpaper}
      officeDescription={officeDescription}
      officeId={officeId}
      workspaceId={workspaceId}
      workspaceSlug={workspaceSlug}
      ownDoorState={ownDoorState}
      doorState={doorState}
    />
  );
}

/** What stands in for the floor when this tab is not in the room. */
function Refused({ officeName, refusal, onRetry }: {
  officeName: string; refusal: CallRefusal; onRetry: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (refusal.kind !== "capacity") return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [refusal.kind, refusal.retryAt]);
  if (refusal.kind === "capacity") {
    const seconds = Math.max(0, Math.ceil(((refusal.retryAt ?? 0) - now) / 1000));
    return <div className="flex h-full items-center justify-center bg-canvas p-5"><div className="max-w-sm text-center">
      <p className="font-medium text-ink">Huddle Cafe is at capacity right now</p>
      <p className="mb-4 mt-2 text-sm text-ink-2">Try again shortly. Your current call is unchanged.</p>
      <RefusalButton onClick={onRetry} disabled={seconds > 0}>Retry</RefusalButton>
      <p role="status" className="mt-2 text-sm text-ink-3">{seconds ? `Retry in ${seconds} seconds` : "You can try again now."}</p>
    </div></div>;
  }
  if (refusal.kind === "superseded") {
    return (
      <div className="flex h-full items-center justify-center bg-canvas">
        <div className="text-center max-w-sm">
          <p className="text-ink font-medium mb-1">You left {officeName}</p>
          <p className="text-ink-2 text-sm mb-4">
            You joined another office in a different tab, so this session ended. You
            can only be in one office at a time.
          </p>
          <RefusalButton onClick={onRetry}>Rejoin {officeName}</RefusalButton>
        </div>
      </div>
    );
  }

  if (refusal.kind === "otherTab") {
    return (
      <div className="flex h-full items-center justify-center bg-canvas">
        <div className="text-center max-w-sm">
          <p className="text-ink font-medium mb-1">
            You&apos;re in {officeName} in another tab
          </p>
          <p className="text-ink-2 text-sm mb-4">
            You can only be in a room once. Switching here moves you out of the other tab.
          </p>
          <RefusalButton onClick={onRetry}>Use this tab</RefusalButton>
        </div>
      </div>
    );
  }

  if (refusal.kind === "disconnected") {
    return (
      <div className="flex h-full items-center justify-center bg-canvas p-5">
        <div className="max-w-sm text-center">
          <p className="mb-1 font-medium text-ink">You’re no longer in {officeName}</p>
          <p className="mb-4 text-sm text-ink-2">{refusal.message}</p>
          <RefusalButton onClick={onRetry}>Rejoin {officeName}</RefusalButton>
        </div>
      </div>
    );
  }

  if (refusal.kind === "error") {
    return (
      <div className="flex h-full items-center justify-center bg-canvas">
        <div className="text-center">
          <p className="text-shut mb-4">{refusal.message}</p>
          <RefusalButton onClick={onRetry}>Retry</RefusalButton>
        </div>
      </div>
    );
  }

  const copy = NO_ACCESS_COPY[refusal.kind as keyof typeof NO_ACCESS_COPY];
  return (
    <div className="flex h-full items-center justify-center bg-canvas">
      <div className="text-center max-w-sm">
        <p className="text-ink font-medium mb-1">{copy.title(officeName)}</p>
        <p className="text-ink-2 text-sm mb-4">{copy.detail}</p>
        {refusal.kind === "roomsClosed" || refusal.kind === "suspended" ? <RefusalButton onClick={onRetry}>Check again</RefusalButton> : null}
        {/* A closed door can open again. */}
        {refusal.kind === "closed" ? (
          <button
            type="button"
            onClick={onRetry}
            className="mr-2 inline-block rounded-row bg-accent px-4 py-2 font-medium text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          >
            Try again
          </button>
        ) : null}
        <Link
          href="/"
          className={
            refusal.kind === "closed"
              ? "inline-block rounded-row px-4 py-2 text-ink-2 transition-colors hover:text-ink"
              : "inline-flex items-center rounded-row bg-accent px-4 py-2 text-sm font-medium text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          }
        >
          Go to your workspaces
        </Link>
      </div>
    </div>
  );
}

function RefusalButton({ onClick, children, disabled = false }: { onClick: () => void; children: React.ReactNode; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="inline-flex min-h-11 items-center rounded-row bg-accent px-4 py-2 text-sm font-medium text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text disabled:cursor-wait disabled:opacity-60"
    >
      {children}
    </button>
  );
}

/**
 * Generates a unique key for a track reference
 */
function getTrackKey(trackRef: TrackReferenceOrPlaceholder): string {
  return `${trackRef.participant.identity}-${trackRef.source}`;
}

/** One sharing session of a track, so a re-share is told from the share it replaces. */
function shareSessionKey(trackRef: TrackReferenceOrPlaceholder): string {
  return isTrackReference(trackRef) ? trackRef.publication.trackSid : getTrackKey(trackRef);
}

/**
 * Custom screen share tile that only shows the stop button for the local participant
 */
interface ScreenShareTileProps {
  isThumbnail?: boolean;
  isSelected?: boolean;
  onClick?: () => void;
}

function ScreenShareTile({ isThumbnail = false, isSelected = false, onClick }: ScreenShareTileProps) {
  const trackRef = useTrackRefContext();
  const { localParticipant } = useLocalParticipant();
  const voice = useVoicePanel();

  const isLocalScreenShare = trackRef.participant.identity === localParticipant.identity;

  const handleStopScreenShare = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isLocalScreenShare) {
      await localParticipant.setScreenShareEnabled(false);
    }
  };

  // Only render video if we have an actual track reference (not a placeholder)
  const hasTrack = isTrackReference(trackRef);

  return (
    <div
      className={cn(
        "relative h-full w-full rounded-lg overflow-hidden bg-surface",
        isThumbnail && "cursor-pointer hover:ring-2 hover:ring-accent-text/50 transition-all",
        isSelected && "ring-2 ring-accent-text"
      )}
      onClick={onClick}
    >
      {hasTrack && (
        <VideoTrack trackRef={trackRef} className="h-full w-full object-contain" />
      )}

      {/* Screen share badge */}
      <div className="absolute top-2 left-2">
        {/*
          An opaque chip, not a fill. --open is a light green on the dark themes and a
          dark one on the light themes, so no single ink reads on top of it; the canvas
          carries the text instead, and --open is checked against the canvas.
        */}
        <div className="flex items-center gap-1.5 rounded-sm border border-open/40 bg-canvas/90 px-2 py-1 text-open">
          <Monitor className="h-3 w-3" />
          {!isThumbnail && <span className="text-xs font-medium">Screen</span>}
        </div>
      </div>

      {/* Participant name overlay */}
      <div className="absolute bottom-0 left-0 right-0 p-2 bg-gradient-to-t from-canvas/85 to-transparent">
        <div className="flex items-center justify-between">
          <span className={cn(
            "font-medium text-ink truncate",
            isThumbnail ? "text-xs" : "text-sm"
          )}>
            {trackRef.participant.name || trackRef.participant.identity}&apos;s screen
          </span>
        </div>
      </div>

      {/* Stop Sharing button - only for local participant and not in thumbnail mode */}
      {isLocalScreenShare && !isThumbnail && (
        <div className="absolute top-2 right-2 flex items-center gap-2">
          {/* Another screen in place of this one, without stopping the share. */}
          <button
            onClick={(e) => {
              e.stopPropagation();
              voice.switchScreenShare();
            }}
            title="Share a different screen without stopping"
            className="flex items-center gap-2 rounded-sm border border-line bg-canvas/90 px-3 py-1.5 text-sm font-medium text-ink transition-colors hover:bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          >
            <ArrowLeftRight className="h-4 w-4" />
            Switch screen
          </button>
          <button
            onClick={handleStopScreenShare}
            title="Stop sharing screen"
            className="flex items-center gap-2 rounded-sm border border-shut/40 bg-canvas/90 px-3 py-1.5 text-sm font-medium text-shut transition-colors hover:bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          >
            <MonitorOff className="h-4 w-4" />
            Stop Sharing
          </button>
        </div>
      )}
    </div>
  );
}

/** Each person's photo by their id, for the tiles: the call knows only a name. */
const PhotosContext = createContext<ReadonlyMap<string, string>>(new Map());

/**
 * Someone's face where their camera would be: their initials, and their photo
 * over them once it has loaded. A photo that is missing leaves the initials.
 */
function TileFace({ identity, name, className }: { identity: string; name: string; className: string }) {
  const photo = useContext(PhotosContext).get(identity);
  const [missing, setMissing] = useState<string | null>(null);
  return (
    <div style={avatarTint(identity)} className={cn("avatar-tint relative flex items-center justify-center overflow-hidden rounded-sm font-semibold text-ink", className)}>
      {getInitials(name)}
      {photo && photo !== missing ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={photo} alt="" draggable={false} onError={() => setMissing(photo)} className="absolute inset-0 h-full w-full object-cover" />
      ) : null}
    </div>
  );
}

/**
 * Get initials from a name
 */
function getInitials(name: string): string {
  return name
    .split(" ")
    .map((n) => n[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);
}

/**
 * Whose hand is up, for the tiles. A hand is a participant attribute, which
 * produces no track event, so the tiles read it from here rather than from a
 * re-render they might be memoized out of.
 */
const RaisedHandsContext = createContext<ReadonlySet<string>>(new Set());

function useHandRaisedBy(identity: string): boolean {
  return useContext(RaisedHandsContext).has(identity);
}

/** Who is deafened, for the tiles (same pattern as the raised hands above). */
const DeafenedContext = createContext<ReadonlySet<string>>(new Set());

function useDeafenedBy(identity: string): boolean {
  return useContext(DeafenedContext).has(identity);
}

/**
 * The audio state on a person's tile: their microphone, and a deafen badge
 * while they cannot hear the room. Bottom right, where the name overlay
 * (bottom left) is not; the name still truncates under it on a small tile.
 */
function TileAudioBadges({ name, micOn, deafened, large = false }: {
  name: string;
  micOn: boolean;
  deafened: boolean;
  large?: boolean;
}) {
  const chip = cn(
    "flex items-center justify-center rounded-sm bg-canvas/80",
    large ? "p-2" : "p-1.5"
  );
  const icon = large ? "h-4 w-4" : "h-3.5 w-3.5";
  return (
    <div className="pointer-events-none absolute bottom-2 right-2 z-20 flex gap-1">
      <span role="img" aria-label={micOn ? `${name}'s microphone is on` : `${name}'s microphone is off`} className={cn(chip, micOn ? "text-ink" : "text-shut")}>
        {micOn ? <Mic aria-hidden className={icon} /> : <MicOff aria-hidden className={icon} />}
      </span>
      {deafened ? (
        <span role="img" aria-label={`${name} is deafened`} className={cn(chip, "text-shut")}>
          <HeadphoneOff aria-hidden className={icon} />
        </span>
      ) : null}
    </div>
  );
}

/** The ✋ on a tile belonging to someone with their hand up. */
function RaisedHandBadge({ name, large = false }: { name: string; large?: boolean }) {
  return (
    <div
      className={cn(
        "absolute left-2 top-2 z-20 flex items-center gap-1 rounded-sm bg-ask font-semibold text-canvas",
        large ? "px-2.5 py-1 text-sm" : "px-1.5 py-0.5 text-xs"
      )}
    >
      <Hand aria-hidden className={large ? "size-8" : "size-6"} />
      <span className="sr-only">{name} has a hand up</span>
    </div>
  );
}

/** Right-click on someone's tile: an instance admin's menu for them, and nobody else's. */
function usePersonMenu(participant: Participant) {
  const moderation = useCallModeration();
  const officeId = useCall().joined?.id;
  if (!moderation || !officeId) return undefined;
  return (event: React.MouseEvent) => moderation.openMenu(event, {
    officeId,
    identity: participant.identity,
    name: participant.name || participant.identity,
    micOn: participant.isMicrophoneEnabled,
  });
}

/**
 * Custom participant tile for thumbnails with selection state and avatar fallback
 */
interface ParticipantThumbnailProps {
  isSelected?: boolean;
  onClick?: () => void;
}

function ParticipantThumbnail({ isSelected = false, onClick }: ParticipantThumbnailProps) {
  const trackRef = useTrackRefContext();
  const participant = trackRef.participant;
  const hasTrack = isTrackReference(trackRef);
  const hasVideo = hasTrack && trackRef.publication?.track && !trackRef.publication.isMuted;
  const name = participant.name || participant.identity;
  const isSpeaking = useIsSpeaking(participant);
  const handRaised = useHandRaisedBy(participant.identity);
  const deafened = useDeafenedBy(participant.identity);
  const menu = usePersonMenu(participant);

  return (
    <div className="relative h-full w-full" onContextMenu={menu}>
      {/* Speaking indicator ring - subtle pulsing animation */}
      {isSpeaking && (
        <div className="absolute inset-0 rounded-lg animate-speaking-ring pointer-events-none z-10" />
      )}
      {handRaised && <RaisedHandBadge name={name} />}
      <TileAudioBadges name={name} micOn={participant.isMicrophoneEnabled} deafened={deafened} />
      <div
        className={cn(
          "relative h-full w-full rounded-lg overflow-hidden transition-all",
          onClick && "cursor-pointer hover:ring-2 hover:ring-accent-text/50 hover:scale-[1.02]",
          isSelected && "ring-2 ring-accent-text",
          isSpeaking && "ring-2 ring-open/80"
        )}
        onClick={onClick}
      >
        {hasVideo ? (
          <VideoTrack
            trackRef={trackRef}
            className={cn(
              "h-full w-full object-cover",
              shouldMirrorVideo({ isLocal: participant.isLocal, isScreenShare: trackRef.source === Track.Source.ScreenShare }) && "-scale-x-100"
            )}
          />
        ) : (
          <div className="h-full w-full flex items-center justify-center bg-surface">
            {/* Avatar scales with container */}
            <TileFace identity={participant.identity} name={name} className="aspect-square h-[40%] max-h-20 min-h-10 text-xl" />
          </div>
        )}
        {/* Name overlay */}
        <div className="absolute bottom-0 left-0 right-0 p-2 bg-gradient-to-t from-canvas/85 to-transparent">
          <span className="text-xs font-medium text-ink truncate block">
            {name}
          </span>
        </div>
      </div>
    </div>
  );
}

/** You, alone in the room: your camera as others would see it, or your picture. */
function SelfInRoom() {
  const { localParticipant } = useLocalParticipant();
  const trackRef = useTrackRefContext();
  const handRaised = useHandRaisedBy(localParticipant.identity);
  const deafened = useDeafenedBy(localParticipant.identity);
  const name = localParticipant.name || localParticipant.identity;
  if (localParticipant.isCameraEnabled && isTrackReference(trackRef)) return <ParticipantThumbnail />;
  return (
    <div className="relative h-full w-full rounded-sm ring-4 ring-surface">
      {handRaised && <RaisedHandBadge name={name} />}
      <TileAudioBadges name={name} micOn={localParticipant.isMicrophoneEnabled} deafened={deafened} />
      <TileFace identity={localParticipant.identity} name={name} className="h-full w-full text-3xl" />
    </div>
  );
}

/**
 * Featured view for the main content area
 */
interface FeaturedViewProps {
  thumbnailToggle?: React.ReactNode;
  trackRef: TrackReferenceOrPlaceholder;
  onClick?: () => void;
}

function FeaturedView({ trackRef, onClick, thumbnailToggle }: FeaturedViewProps) {
  const isScreenShare = trackRef.source === Track.Source.ScreenShare;
  const participant = trackRef.participant;
  const hasTrack = isTrackReference(trackRef);
  const hasVideo = hasTrack && trackRef.publication?.track && !trackRef.publication.isMuted;
  const name = participant.name || participant.identity;
  const isSpeaking = useIsSpeaking(participant);
  const handRaised = useHandRaisedBy(participant.identity);
  const deafened = useDeafenedBy(participant.identity);
  const menu = usePersonMenu(participant);

  if (isScreenShare) {
    if (hasTrack && !participant.isLocal) {
      return <SharedScreenViewer key={shareSessionKey(trackRef)} trackRef={trackRef} onDismiss={onClick} thumbnailToggle={thumbnailToggle} />;
    }
    return (
      <TrackRefContext.Provider value={trackRef}>
        <div onClick={onClick} title={onClick && "Click to show everyone the same size"} className={cn("h-full w-full", onClick && "cursor-pointer")}>
          <ScreenShareTile isThumbnail={false} />
        </div>
      </TrackRefContext.Provider>
    );
  }

  return (
    <TrackRefContext.Provider value={trackRef}>
      <div className="relative h-full w-full" onContextMenu={menu}>
        {thumbnailToggle && <div className="absolute right-2 top-2 z-20 rounded-sm bg-surface">{thumbnailToggle}</div>}
        {/* Speaking indicator ring - subtle pulsing animation */}
        {isSpeaking && (
          <div className="absolute inset-0 rounded-lg animate-speaking-ring pointer-events-none z-10" />
        )}
        {handRaised && <RaisedHandBadge name={name} large />}
        <TileAudioBadges name={name} micOn={participant.isMicrophoneEnabled} deafened={deafened} large />
        <div
          className={cn(
            "relative h-full w-full rounded-lg overflow-hidden bg-surface cursor-pointer",
            isSpeaking && "ring-2 ring-open/80"
          )}
          onClick={onClick}
        >
          {hasVideo ? (
            <VideoTrack
              trackRef={trackRef}
              className={cn(
                "h-full w-full object-contain",
                shouldMirrorVideo({ isLocal: participant.isLocal, isScreenShare: false }) && "-scale-x-100"
              )}
            />
          ) : (
            <div className="h-full w-full flex items-center justify-center">
              <div data-featured-person className="text-center">
                <TileFace identity={participant.identity} name={name} className="mx-auto mb-4 h-32 w-32 text-5xl" />
                <span className="text-lg font-medium text-ink">{name}</span>
                <p className="text-sm text-ink-2 mt-1">Camera is off</p>
              </div>
            </div>
          )}
          {/* Name overlay - only shown when video is on */}
          {hasVideo && (
            <div className="absolute bottom-0 left-0 right-0 p-4 bg-gradient-to-t from-canvas/85 to-transparent">
              <span className="text-sm font-medium text-ink">{name}</span>
            </div>
          )}
        </div>
      </div>
    </TrackRefContext.Provider>
  );
}

/**
 * Calculate optimal grid dimensions for a given number of items
 * Returns the number of columns needed for a roughly square grid
 */
function getGridColumns(itemCount: number): number {
  if (itemCount <= 1) return 1;
  if (itemCount <= 4) return 2;
  if (itemCount <= 9) return 3;
  if (itemCount <= 16) return 4;
  if (itemCount <= 25) return 5;
  return 6; // Cap at 6 columns for very large groups
}

/** Narrowest a grid tile gets before the grid drops a column, down to two. */
const MIN_TILE_PX = 220;

function gridTemplate(maxColumns: number): string {
  // Each column is at least 1/maxColumns of the row (so no more than
  // maxColumns fit) and at least MIN_TILE_PX, but never wider than the row.
  //
  // MIN_TILE_PX gives way before the second column does: with two or more
  // people a narrow row still holds two tiles side by side, each half the row
  // less the gap, so they fit inside it. One column on a phone showed a single
  // face per screen and made you scroll to see who else was here.
  const share = `(100% - ${maxColumns - 1} * 0.75rem) / ${maxColumns}`;
  const floor = maxColumns > 1 ? `min(${MIN_TILE_PX}px, (100% - 0.75rem) / 2)` : `${MIN_TILE_PX}px`;
  return `repeat(auto-fill, minmax(min(100%, max(${floor}, ${share})), 1fr))`;
}

/**
 * Grid layout for participants that fills available space
 */
interface ParticipantGridProps {
  tracks: TrackReferenceOrPlaceholder[];
  onThumbnailClick: (trackRef: TrackReferenceOrPlaceholder) => void;
}

function ParticipantGrid({ tracks, onThumbnailClick }: ParticipantGridProps) {
  const gridCols = getGridColumns(tracks.length);

  return (
    <div className="h-full w-full flex items-start justify-center overflow-auto">
      <div
        data-call-grid
        className="grid gap-3 w-full sm:max-w-[90%] p-2"
        style={{
          // At most `gridCols` columns, but never narrower than a readable
          // tile: a phone drops to two columns and the tiles stack down the
          // page, instead of the grid running off the side of the screen.
          gridTemplateColumns: gridTemplate(gridCols),
        }}
      >
        {tracks.map((trackRef) => {
          const trackKey = getTrackKey(trackRef);
          const isScreenShare = trackRef.source === Track.Source.ScreenShare;

          return (
            <div
              key={trackKey}
              data-call-tile
              className="relative w-full aspect-video min-h-[120px]"
            >
              <div className="absolute inset-0">
                {isScreenShare ? (
                  <TrackRefContext.Provider value={trackRef}>
                    <ScreenShareTile
                      isThumbnail={true}
                      isSelected={false}
                      onClick={() => onThumbnailClick(trackRef)}
                    />
                  </TrackRefContext.Provider>
                ) : (
                  <TrackRefContext.Provider value={trackRef}>
                    <ParticipantThumbnail
                      isSelected={false}
                      onClick={() => onThumbnailClick(trackRef)}
                    />
                  </TrackRefContext.Provider>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface RoomContentProps {
  focusHeading?: boolean;
  roomSetup?: RoomSetup;
  /** Whether this person may change what hangs on the wall. */
  canSetWallpaper?: boolean;
  officeName: string;
  sign: string;
  wallpaper: string | null;
  officeDescription: string | null;
  officeId: string;
  workspaceId: string;
  workspaceSlug: string;
  ownDoorState?: DoorState;
  doorState?: DoorState;
}

function RoomContent({
  focusHeading,
  roomSetup,
  canSetWallpaper,
  officeName,
  sign,
  wallpaper,
  officeDescription,
  officeId,
  workspaceId,
  workspaceSlug,
  ownDoorState,
  doorState,
}: RoomContentProps) {
  const chat = useChatPanel();
  const callState = useConnectionState();
  // The door as it is now, not as the page was rendered: changed from another
  // tab or the floor, it should read right here too.
  const liveDoors = useOfficeDoors(workspaceId);
  const liveDoor = doorState ? liveDoors[officeId]?.doorState ?? doorState : undefined;
  const liveOwnDoor = ownDoorState ? liveDoors[officeId]?.doorState ?? ownDoorState : undefined;
  // The wall as it is now: what is being tried on in the picker, else what was
  // just saved here, else the feed, which shows everyone else's changes.
  const fedWallpaper = liveDoors[officeId] ? liveDoors[officeId].wallpaper : wallpaper;
  const [justHung, setJustHung] = useState<JustHung | null>(null);
  const [wallpaperDraft, setWallpaperDraft] = useState<WallpaperDraft | null>(null);
  const [wallpaperOpen, setWallpaperOpen] = useState(false);
  const wallpaperTrigger = useRef<HTMLElement | null>(null);
  // Once the feed has moved on, that save is history: were it kept, somebody
  // hanging the old one again would look like the feed never having moved.
  if (justHung && justHung.over !== fedWallpaper) setJustHung(null);
  const hung = hungWallpaper(fedWallpaper, justHung);
  const shownWallpaper = wallpaperDraft ? wallpaperDraft.value : hung;
  const chooseWallpaper = canSetWallpaper ? (trigger: HTMLElement | null) => {
    wallpaperTrigger.current = trigger;
    setWallpaperOpen(true);
  } : undefined;
  // Unread for *this* room, polled the way the sidebar polls every room. The
  // badge used to read `chat.officeUnread`, which the panel zeroes unless its
  // own office is the one open — so the only room whose unread you could not
  // see was the one you were standing in.
  const officeUnread = useOfficeUnread(workspaceId)[officeId] ?? 0;
  const participants = useParticipants();
  const people = useRoomPeople(workspaceId, participants.map((participant) => participant.identity));
  const photos = useMemo(() => new Map((people ?? []).flatMap((person) => person.avatarUrl ? [[person.id, person.avatarUrl] as const] : [])), [people]);
  const voice = useVoicePanel();
  useEffect(() => {
    if (focusHeading && document.activeElement === document.body) document.querySelector<HTMLElement>("[data-room-name]")?.focus();
  }, [focusHeading, officeId]);
  // Only on the floor: the shortcuts belong to the room you are looking at,
  // not to every page the call now survives.
  useKeyboardShortcuts({ onToggleMic: voice.toggleMicrophone, onToggleVideo: voice.toggleCamera,
    onToggleHand: voice.toggleHand, onLeave: voice.disconnect });
  const [view, setView] = useState<HTMLDivElement | null>(null);
  const layout = useRoomLayout(view);
  const compact = useCompactRoomNavigation();
  // The meeting buttons fade while the person is still, and come back on a move.
  const controls = useControlsIdle();
  // So does the room's toolbar. It covers part of the stage, so a mouse click in it does not keep it up.
  const toolbar = useControlsIdle({ bar: "[data-room-toolbar]", clickHolds: false });
  const [radioLauncherHost, setRadioLauncherHost] = useState<HTMLSpanElement | null>(null);
  const [selectedTrackKey, setSelectedTrackKey] = useState<string | null>(null);
  const [thumbnailsHidden, setThumbnailsHidden] = useState(false);
  const [expandedShare, setExpandedShare] = useState(false);
  // The share sessions the person clicked back to the grid from; a new share
  // session takes the stage again on its own.
  const [dismissedShareSessionKeys, setDismissedShareSessionKeys] = useState<ReadonlySet<string>>(new Set());
  // One reading of the hands for the whole app, from the call's runtime.
  const { raised: handRaised, toggle: toggleHand, hands, error: handError } = useCallHands();

  // Get all tracks including camera and screen share
  // Using a single useTracks call to ensure consistent track references
  const allTracks = useTracks(
    [
      { source: Track.Source.Camera, withPlaceholder: true },
      { source: Track.Source.ScreenShare, withPlaceholder: false },
    ],
    { onlySubscribed: false }
  );

  // Separate camera tracks and screen share tracks
  const cameraTracks = allTracks.filter(
    (track) => track.source === Track.Source.Camera
  );

  const screenShareVideoTracks = allTracks.filter(
    (track) => track.source === Track.Source.ScreenShare
  );

  // Combine all displayable tracks (camera + screen shares) for the thumbnail strip
  const allDisplayTracks = useMemo(() => {
    return [...cameraTracks, ...screenShareVideoTracks];
  }, [cameraTracks, screenShareVideoTracks]);

  // A share takes the stage (people along the bottom) until it is clicked
  // back to the equal grid; clicking any tile features that tile instead.
  // A selected track that no longer exists simply stops being featured.
  const stageLayout = resolveStageLayout(
    allDisplayTracks.map((track) => ({
      key: getTrackKey(track),
      isScreenShare: track.source === Track.Source.ScreenShare,
      shareSessionKey: shareSessionKey(track),
    })),
    { selectedKey: selectedTrackKey, dismissedShareSessionKeys, focusScreenShare: expandedShare }
  );
  const featuredTrack =
    stageLayout.mode === "grid"
      ? null
      : (allDisplayTracks.find((track) => getTrackKey(track) === stageLayout.featuredKey) ?? null);
  const stripTracks =
    stageLayout.mode === "grid"
      ? []
      : stageLayout.stripKeys
          .map((key) => allDisplayTracks.find((track) => getTrackKey(track) === key))
          .filter((track): track is TrackReferenceOrPlaceholder => !!track);

  // Only you, and nothing on screen: the room itself, not one huge tile. Not
  // before the call is up, when everyone else would still be missing.
  const ownTrack = allDisplayTracks.length === 1 && participants.length === 1 && callState === ConnectionState.Connected
    && allDisplayTracks[0].source === Track.Source.Camera && allDisplayTracks[0].participant.isLocal ? allDisplayTracks[0] : null;

  // Where a screen has the stage, or the window is short, the room's toolbar folds away until it is asked for.
  const folds = stageLayout.mode === "spotlight" || compact;
  const [unfolded, setUnfolded] = useState(false);
  if (unfolded && !folds) setUnfolded(false);

  const canToggle = featuredTrack && !featuredTrack.participant.isLocal && stripTracks.length > 0 && !expandedShare;
  const hideStrip = canToggle && thumbnailsHidden;
  const toggleLabel = hideStrip ? "Show thumbnails" : "Hide thumbnails";
  const BottomIcon = hideStrip ? PanelBottomOpen : PanelBottomClose;
  const SideIcon = hideStrip ? PanelRightOpen : PanelRightClose;
  const thumbnailToggle = canToggle && (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="max-sm:size-11"
      data-thumbnail-toggle
      aria-label={toggleLabel}
      title={toggleLabel}
      aria-expanded={!hideStrip}
      onClick={() => setThumbnailsHidden(!hideStrip)}
    >
      <BottomIcon className={stageLayout.mode === "featured" ? "sm:hidden" : undefined} />
      {stageLayout.mode === "featured" && <SideIcon className="hidden sm:block" />}
    </Button>
  );

  const handleThumbnailClick = (trackRef: TrackReferenceOrPlaceholder) => {
    if (trackRef.source === Track.Source.ScreenShare) {
      const session = shareSessionKey(trackRef);
      setDismissedShareSessionKeys((prev) => {
        if (!prev.has(session)) return prev;
        const next = new Set(prev);
        next.delete(session);
        return next;
      });
    }
    setSelectedTrackKey(getTrackKey(trackRef));
  };

  // Clicking the featured view returns to the equal grid. For a screen that
  // also dismisses this share session, so it stays in the grid (the same
  // size as everyone else) until a new share — or a click on its tile.
  const handleFeaturedViewClick = () => {
    if (featuredTrack?.source === Track.Source.ScreenShare) {
      const session = shareSessionKey(featuredTrack);
      setDismissedShareSessionKeys((prev) => (prev.has(session) ? prev : new Set(prev).add(session)));
    }
    setThumbnailsHidden(false);
    setSelectedTrackKey(null);
  };

  const renderStripTile = (trackRef: TrackReferenceOrPlaceholder) => {
    const trackKey = getTrackKey(trackRef);
    const isSelected = featuredTrack ? trackKey === getTrackKey(featuredTrack) : false;
    return trackRef.source === Track.Source.ScreenShare ? (
      <TrackRefContext.Provider value={trackRef}>
        <ScreenShareTile isThumbnail={true} isSelected={isSelected} onClick={() => handleThumbnailClick(trackRef)} />
      </TrackRefContext.Provider>
    ) : (
      <TrackRefContext.Provider value={trackRef}>
        <ParticipantThumbnail isSelected={isSelected} onClick={() => handleThumbnailClick(trackRef)} />
      </TrackRefContext.Provider>
    );
  };

  const raisedIdentities = useMemo(
    () => new Set(hands.map((hand) => hand.identity)),
    [hands]
  );
  const deafenedIdentities = useDeafenedIdentities();
  // "You" reads better than your own name in a line about your own room.
  const handsLine = handsMessage(hands.map((hand) => (hand.isOwn ? "You" : hand.name)));

  return (
    <RaisedHandsContext.Provider value={raisedIdentities}>
    <DeafenedContext.Provider value={deafenedIdentities}>
    <PhotosContext.Provider value={photos}>
    <div ref={setView} data-office-view data-lk-theme="default" className="relative isolate flex flex-col h-full bg-canvas">
      <WallpaperLayer value={shownWallpaper} officeId={officeId} localUrl={wallpaperDraft?.local?.url} />
      {canSetWallpaper ? (
        <WallpaperDialog
          open={wallpaperOpen}
          officeId={officeId}
          current={hung}
          draft={wallpaperDraft}
          onDraft={setWallpaperDraft}
          onSaved={(value) => setJustHung({ value, over: fedWallpaper })}
          onClose={() => setWallpaperOpen(false)}
          returnFocus={() => focusBack(wallpaperTrigger.current?.isConnected ? wallpaperTrigger.current : document.querySelector<HTMLElement>('[aria-label="Change wallpaper"]'))}
        />
      ) : null}

      {layout === "wide" ? null : (
        <RoomHeader officeName={officeName} officeDescription={officeDescription} liveDoor={liveDoor} liveOwnDoor={liveOwnDoor} participantCount={participants.length} holdsToolbar={folds && !unfolded} />
      )}

      {/* On the canvas, like the header: its words must not lie on the wallpaper. */}
      <div className="bg-canvas px-4 [&>*]:mb-0"><WorkspaceStateNotice workspaceId={workspaceId} /></div>
      <RoomRadio officeId={officeId} launcherHost={radioLauncherHost} />

      <RoomToolbar
        officeName={officeName}
        officeDescription={officeDescription}
        officeId={officeId}
        workspaceId={workspaceId}
        workspaceSlug={workspaceSlug}
        liveDoor={liveDoor}
        liveOwnDoor={liveOwnDoor}
        participantCount={participants.length}
        officeUnread={officeUnread}
        chatOpenHere={chat.open && chat.office?.id === officeId}
        onOpenChat={(trigger) => chat.openOffice({ id: officeId, name: officeName, workspaceId }, trigger)}
        onWallpaper={chooseWallpaper}
        roomSetup={roomSetup}
        radioLauncherRef={setRadioLauncherHost}
        handError={handError}
        handsLine={handsLine}
        layout={layout}
        folds={folds}
        unfolded={unfolded}
        onUnfold={setUnfolded}
        faded={toolbar.idle}
        holdProps={toolbar.holdProps}
      />

      {/* Video Layout */}
      <div data-office-stage data-thumbnails-hidden={hideStrip || undefined} className={cn("flex-1 p-4 overflow-auto min-h-[400px]", !folds && "pt-20")}>
        {allDisplayTracks.length === 0 ? (
          // No participants with camera tracks
          <div className="flex items-center justify-center h-full">
            <div className="rounded-panel border border-line bg-surface px-6 py-5 text-center">
              {/*
                This shows when no camera is on, which is not the same as an
                empty room: people talk in here with their cameras off all day.
                Saying "waiting for participants" claimed the room was empty
                and used a word the product's vocabulary does not have.
              */}
              <p className="text-ink-2 mb-2">No cameras on</p>
              <p className="text-sm text-ink-3">
                Faces appear here when someone turns their camera on
              </p>
            </div>
          </div>
        ) : ownTrack ? (
          <AloneInRoom
            sign={sign}
            door={liveDoor}
            cameraOn={ownTrack.participant.isCameraEnabled}
            self={<TrackRefContext.Provider value={ownTrack}><SelfInRoom /></TrackRefContext.Provider>}
            hasWallpaper={Boolean(wallpaperDraft?.local || parseWallpaper(shownWallpaper))}
          />
        ) : !featuredTrack ? (
          // Nobody featured: every tile the same size, a screen included.
          <ParticipantGrid
            tracks={allDisplayTracks}
            onThumbnailClick={handleThumbnailClick}
          />
        ) : stageLayout.mode === "spotlight" ? (
          // A screen has the stage: it fills what is left of the view and the
          // people sit in a strip along the bottom. Clicking a fitted screen
          // returns to the equal grid. A remote screen takes the zoom toolbar's
          // height from the strip so the picture stays as large as before.
          // On a phone the screen sits on top at full width and the people
          // wrap below it, so the stage scrolls down, never sideways.
          <div data-stage-layout="spotlight" className="flex flex-col gap-3 sm:h-full">
            <div
              data-stage-featured
              className={cn("w-full shrink-0 sm:aspect-auto sm:min-h-0 sm:flex-1", featuredTrack.participant.isLocal && "aspect-video")}
            >
              <FeaturedView trackRef={featuredTrack} thumbnailToggle={thumbnailToggle} onClick={expandedShare ? undefined : handleFeaturedViewClick} />
            </div>
            {stripTracks.length > 0 && !hideStrip ? (
              <div
                data-local={featuredTrack.participant.isLocal}
                data-stage-strip="bottom"
                className="grid grid-cols-2 gap-2 sm:flex sm:h-27 sm:data-[local=true]:h-36 sm:shrink-0 sm:overflow-x-auto sm:pb-1"
              >
                {stripTracks.map((trackRef) => (
                  <div key={getTrackKey(trackRef)} className="relative aspect-video sm:h-full sm:shrink-0">
                    {renderStripTile(trackRef)}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          // A person is featured, with the thumbnail strip on the right.
          // On a phone the person sits on top and the others wrap below. The
          // person gets most of the screen's height, not a 16:9 box: a phone
          // camera is often portrait, and the camera-off card needs the room.
          <div data-stage-layout="featured" className="flex flex-col gap-3 sm:h-full sm:flex-row sm:gap-4">
            <div data-stage-featured-person className="h-[60dvh] max-h-[36rem] min-h-56 w-full shrink-0 sm:h-auto sm:max-h-none sm:min-h-0 sm:min-w-0 sm:flex-1">
              <FeaturedView trackRef={featuredTrack} thumbnailToggle={thumbnailToggle} onClick={handleFeaturedViewClick} />
            </div>
            {!hideStrip && (
              <div data-featured-strip className="w-full sm:w-48 sm:flex-shrink-0 sm:overflow-y-auto">
                <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-col">
                  {stripTracks.map((trackRef) => (
                    <div key={getTrackKey(trackRef)} className="aspect-video flex-shrink-0">
                      {renderStripTile(trackRef)}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <RoomExtras key={officeId} officeId={officeId} screenShareCount={screenShareVideoTracks.length} onExpandedChange={setExpandedShare} />

      {/* Control Bar */}
      <div id="room-media-feedback" role="status" className="bg-canvas px-4 py-3 text-base text-shut empty:hidden">{voice.mediaError && <><p>{voice.mediaError}</p><MicrophoneRecovery message={voice.mediaError} /></>}</div>
      <div
        data-office-controls
        data-idle={controls.idle && !voice.mediaError ? "" : undefined}
        className={cn(
          "lk-control-bar transition-opacity duration-300 motion-reduce:transition-none",
          // An error is something to read and act on, so it keeps the buttons up.
          // Faded, the bar cannot be hit: a tap on what looks like empty space
          // only wakes it, rather than pressing a button nobody could see.
          controls.idle && !voice.mediaError && "pointer-events-none opacity-0"
        )}
        {...controls.holdProps}
      >
        <div data-call-control="microphone" className="lk-button-group">
          <ControlBarToggle
            descriptionId={voice.mediaError ? "room-media-feedback" : undefined}
            on={voice.state.micEnabled}
            onLabel="Mute microphone"
            offLabel="Unmute microphone"
            onIcon={<Mic className="h-4 w-4" />}
            offIcon={<MicOff className="h-4 w-4" />}
            offTone={CONTROL_BAR_TONE.off}
            onClick={voice.toggleMicrophone}
          />
          <div className="lk-button-group-menu">
            <MicMenu />
          </div>
        </div>
        <div data-call-control="camera" className="lk-button-group">
          <ControlBarToggle
            on={voice.state.cameraEnabled}
            onLabel="Turn off camera"
            offLabel="Turn on camera"
            onIcon={<Video className="h-4 w-4" />}
            offIcon={<VideoOff className="h-4 w-4" />}
            onTone={CONTROL_BAR_TONE.on}
            onClick={voice.toggleCamera}
          />
          <div className="lk-button-group-menu">
            <MediaDeviceMenu kind="videoinput" aria-label="Camera settings" />
          </div>
        </div>
        <ControlBarToggle
          controlId="screen-share"
          on={voice.state.screenShareEnabled}
          onLabel="Stop sharing screen"
          offLabel="Share screen"
          onIcon={<MonitorX className="h-4 w-4" />}
          offIcon={<MonitorUp className="h-4 w-4" />}
          onTone={CONTROL_BAR_TONE.on}
          onClick={voice.toggleScreenShare}
        />
        <ControlBarToggle
          controlId="raise-hand"
          on={handRaised}
          onLabel="Lower your hand"
          offLabel="Raise your hand"
          onIcon={<Hand className="size-4" />}
          offIcon={<Hand className="size-4" />}
          onTone={CONTROL_BAR_TONE.raised}
          onClick={toggleHand}
        />
        <DisconnectButton data-call-control="leave" aria-label="Leave office">
          <LogOut className="h-4 w-4" />
        </DisconnectButton>
      </div>
    </div>
    </PhotosContext.Provider>
    </DeafenedContext.Provider>
    </RaisedHandsContext.Provider>
  );
}

interface ControlBarToggleProps {
  descriptionId?: string;
  controlId?: string;
  on: boolean;
  onLabel: string;
  offLabel: string;
  onIcon: React.ReactNode;
  offIcon: React.ReactNode;
  onTone?: string;
  offTone?: string;
  onClick: () => void;
}

/**
 * A media toggle for the office control bar. It goes through the voice panel
 * like the sidebar buttons, so both always show the same state and colors, and
 * deafen sees every mic request.
 */
function ControlBarToggle({
  descriptionId,
  controlId,
  on,
  onLabel,
  offLabel,
  onIcon,
  offIcon,
  onTone,
  offTone,
  onClick,
}: ControlBarToggleProps) {
  const label = on ? onLabel : offLabel;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          data-call-control={controlId}
          type="button"
          onClick={onClick}
          aria-label={label}
          aria-describedby={descriptionId}
          className={cn(
            "lk-button",
            // Keep the larger hand inside the same button footprint.
            controlId === "raise-hand" && "px-2! py-0.5! max-[359px]:px-1!",
            on ? onTone : offTone
          )}
        >
          {on ? onIcon : offIcon}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}
