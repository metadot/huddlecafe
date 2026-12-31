"use client";

import { ChevronDown, ChevronUp, Hand, Image as ImageIcon, MessageCircle, Settings, UserPlus } from "lucide-react";
import { useLayoutEffect, type Ref } from "react";
import type { Office } from "@/actions/offices";
import type { DoorState } from "@/lib/doors";
import { cn } from "@/lib/utils";
import { useDoor } from "./door-control";
import { DoorMenu } from "./door-menu";
import { InviteMemberToRoomDialog } from "./invite-member-to-room-dialog";
import { OfficeSettingsDialog } from "./office-settings-dialog";
import { focusBack, FOLDS, ToolbarButton } from "./toolbar-button";

/** Absent for someone who may not change the room's settings. */
export type RoomSetup = { office: Office; canDelete: boolean };

export interface RoomToolbarProps {
  officeName: string;
  officeId: string;
  workspaceId: string;
  workspaceSlug: string;
  /** Set only when this is your own office, which is what makes the door yours to set. */
  liveOwnDoor?: DoorState;
  officeUnread: number;
  chatOpenHere: boolean;
  onOpenChat: (trigger: HTMLElement) => void;
  /** Absent for someone who may not decorate this room. */
  onWallpaper?: (trigger: HTMLElement) => void;
  roomSetup?: RoomSetup;
  /** Recording stays with a connected call, even while the toolbar is unmounted. */
  recordingLauncherRef?: Ref<HTMLSpanElement>;
  /** Where the radio puts the button that opens and closes its player. */
  radioLauncherRef?: Ref<HTMLSpanElement>;
  handError: string | null;
  handsLine: string | null;
  /** Chat, an active recording and the arrow stay in reach when the rest fold away. */
  folds: boolean;
  unfolded: boolean;
  onUnfold: (unfolded: boolean) => void;
}

const NOTICE = "pointer-events-auto max-w-md rounded-row border border-line bg-surface px-3 py-2 text-sm font-medium shadow-pop empty:hidden";

/**
 * What you can do with the room: its door, who to ask in, its chat, recording, radio,
 * wallpaper and settings, always in the header's right end (`room-header.tsx`).
 * Your own call (microphone, camera, screen, hand, leave) is another bar, along
 * the bottom of the room.
 *
 * Icons only, each named on hover. It covers nothing, so it neither fades nor
 * folds for a shared screen; only a narrow room folds it.
 *
 * It lives apart from `office-room.tsx` because that file is welded to the
 * call's runtime hooks and cannot be rendered in a test.
 */
export function RoomToolbar({
  officeName, officeId, workspaceId, workspaceSlug, liveOwnDoor, officeUnread, chatOpenHere, onOpenChat, onWallpaper,
  roomSetup, recordingLauncherRef, radioLauncherRef, handError, handsLine, folds, unfolded, onUnfold,
}: RoomToolbarProps) {
  const door = useDoor(officeId, liveOwnDoor ?? "open");
  const folded = folds && !unfolded;
  // It can fold at any moment, because the chat opened beside it. The button
  // you were on, or that opened the dialog you are in, is gone then.
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (folded && at instanceof HTMLElement && at.closest("[data-room-toolbar]")) focusBack(at)?.focus();
  }, [folded]);
  const onCloseAutoFocus = folded ? (event: Event) => { event.preventDefault(); focusBack(null)?.focus(); } : undefined;
  const unread = officeUnread > 0 && !chatOpenHere ? (officeUnread > 99 ? "99+" : String(officeUnread)) : null;
  const error = handError ?? (liveOwnDoor ? door.error : null);
  return (
    <>
      <div
        data-room-toolbar
        data-folded={folded ? "" : undefined}
        role="group"
        aria-label="This room"
        // Your own room has one button more than a 320px phone is wide.
        className="group/toolbar ml-auto flex max-w-full flex-wrap items-center justify-end"
      >
        {liveOwnDoor ? <DoorMenu door={door} className={FOLDS} onCloseAutoFocus={onCloseAutoFocus} /> : null}
        <InviteMemberToRoomDialog workspaceId={workspaceId} workspaceSlug={workspaceSlug} officeId={officeId} officeName={officeName} onCloseAutoFocus={onCloseAutoFocus}>
          <ToolbarButton label="Ask someone in" data-room-invite className={FOLDS}><UserPlus aria-hidden /></ToolbarButton>
        </InviteMemberToRoomDialog>
        <ToolbarButton
          label={unread ? `Chat, ${unread} unread` : "Chat"}
          data-chat-office
          // Only while the panel it names is actually mounted.
          aria-controls={chatOpenHere ? "huddlecafe-chat-panel" : undefined}
          aria-expanded={chatOpenHere}
          onClick={(event) => onOpenChat(event.currentTarget)}
        >
          <MessageCircle aria-hidden />
          {/*
            Not while you are reading it: the count is every unread message in
            the room, but only the ones that reach the viewport are marked
            read, so a caught-up thread would leave a number standing here.
          */}
          {unread ? <span aria-hidden className="absolute right-0.5 top-0.5 rounded-xs bg-accent px-1 text-[11px] leading-4 tabular-nums text-accent-ink">{unread}</span> : null}
        </ToolbarButton>
        {recordingLauncherRef ? <span data-recording-launcher={officeId} ref={recordingLauncherRef} className="contents" /> : null}
        {radioLauncherRef ? <span ref={radioLauncherRef} className={cn("contents", FOLDS)} /> : null}
        {onWallpaper ? <ToolbarButton label="Change wallpaper" className={FOLDS} onClick={(event) => onWallpaper(event.currentTarget)}><ImageIcon aria-hidden /></ToolbarButton> : null}
        {roomSetup ? (
          <OfficeSettingsDialog office={roomSetup.office} workspaceSlug={workspaceSlug} canDelete={roomSetup.canDelete} onCloseAutoFocus={onCloseAutoFocus}>
            <ToolbarButton label="Room settings" className={FOLDS}><Settings aria-hidden /></ToolbarButton>
          </OfficeSettingsDialog>
        ) : null}
        {folds ? (
          <ToolbarButton label={folded ? "Show room controls" : "Hide room controls"} data-room-unfold aria-expanded={!folded} onClick={() => onUnfold(folded)}>
            {folded ? <ChevronDown aria-hidden /> : <ChevronUp aria-hidden />}
          </ToolbarButton>
        ) : null}
      </div>
      {/*
        Raised hands and errors stand over the stage and take nothing from it:
        a hand lowers itself after two minutes, so as a row of its own every
        hand moved the video twice.

        The status region stays mounted so a screen reader hears the first
        hand go up. An error takes its place, and clears itself, so it has no
        dismiss: that put a control inside a live region to save a few seconds.
      */}
      <div data-room-notices className="pointer-events-none absolute inset-x-0 top-full flex flex-col items-center gap-2 p-2">
        {error ? <p role="alert" className={cn(NOTICE, "text-shut")}>{error}</p> : null}
        <p role="status" aria-live="polite" className={cn(NOTICE, "flex items-center gap-1.5 text-ask")}>
          {handsLine && !error ? <><Hand aria-hidden className="size-4 shrink-0" /><span className="line-clamp-2 leading-tight">{handsLine}</span></> : null}
        </p>
      </div>
    </>
  );
}
