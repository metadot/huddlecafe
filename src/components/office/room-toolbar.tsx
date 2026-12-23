"use client";

import { ChevronDown, ChevronUp, Hand, Image as ImageIcon, Info, MessageCircle, Settings, UserPlus } from "lucide-react";
import { useLayoutEffect, type Ref } from "react";
import type { Office } from "@/actions/offices";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { DoorState } from "@/lib/doors";
import { cn } from "@/lib/utils";
import { useDoor } from "./door-control";
import { DOOR_LOOK } from "./door-glyph";
import { DoorMenu } from "./door-menu";
import { InviteMemberToRoomDialog } from "./invite-member-to-room-dialog";
import { OfficeSettingsDialog } from "./office-settings-dialog";
import { headcountWords } from "./room-headcount";
import { focusBack, FOLDS, ToolbarButton } from "./toolbar-button";
import type { RoomLayout } from "./use-room-layout";

/** Absent for someone who may not change the room's settings. */
export type RoomSetup = { office: Office; canDelete: boolean };

export interface RoomToolbarProps {
  officeName: string;
  officeDescription: string | null;
  officeId: string;
  workspaceId: string;
  workspaceSlug: string;
  /** The room's door as it is now, for any room that has one. */
  liveDoor?: DoorState;
  /** Set only when this is your own office, which is what makes the door yours to set. */
  liveOwnDoor?: DoorState;
  participantCount: number;
  officeUnread: number;
  chatOpenHere: boolean;
  onOpenChat: (trigger: HTMLElement) => void;
  /** Absent for someone who may not decorate this room. */
  onWallpaper?: (trigger: HTMLElement) => void;
  roomSetup?: RoomSetup;
  /** Where the radio, while its player is closed, puts the button that opens it. */
  radioLauncherRef?: Ref<HTMLSpanElement>;
  handError: string | null;
  handsLine: string | null;
  layout: RoomLayout;
  /** The stage needs the space (a shared screen, a short window), so the toolbar folds into the corner until it is asked for. */
  folds: boolean;
  unfolded: boolean;
  onUnfold: (unfolded: boolean) => void;
  /** Nobody has moved for a while: the buttons fade, and cannot be hit until they are back. */
  faded: boolean;
  holdProps: React.HTMLAttributes<HTMLElement>;
}

const NOTICE = "pointer-events-auto max-w-md rounded-row border border-line bg-surface px-3 py-2 text-sm font-medium shadow-pop empty:hidden";

/**
 * What you can do with the room, in one bar floating over the top of the
 * stage: its door, who to ask in, its chat, radio, wallpaper and settings. Your
 * own call (microphone, camera, screen, hand, leave) is another bar, along the
 * bottom of the room.
 *
 * It replaced a header band, which had the door in one place and what the door
 * said in a panel somewhere else. Icons only, each named on hover. It takes no
 * height; the stage starts its tiles below it. Folded in a narrow room it
 * stands in the name band instead (`room-header.tsx`): on a phone nothing fades,
 * so over the stage it would cover a shared screen for good.
 *
 * It lives apart from `office-room.tsx` because that file is welded to the
 * call's runtime hooks and cannot be rendered in a test.
 */
export function RoomToolbar({
  officeName, officeDescription, officeId, workspaceId, workspaceSlug, liveDoor, liveOwnDoor, participantCount, officeUnread,
  chatOpenHere, onOpenChat, onWallpaper, roomSetup, radioLauncherRef, handError, handsLine, layout, folds,
  unfolded, onUnfold, faded, holdProps,
}: RoomToolbarProps) {
  const door = useDoor(officeId, liveOwnDoor ?? "open");
  const folded = folds && !unfolded;
  const inBand = folded && layout === "band";
  const hidden = faded && !inBand;
  // It can fold at any moment, because somebody else shared a screen. The
  // button you were on, or that opened the dialog you are in, is gone then.
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (folded && at instanceof HTMLElement && at.closest("[data-room-toolbar]")) focusBack(at)?.focus();
  }, [folded]);
  const onCloseAutoFocus = folded ? (event: Event) => { event.preventDefault(); focusBack(null)?.focus(); } : undefined;
  const unread = officeUnread > 0 && !chatOpenHere ? (officeUnread > 99 ? "99+" : String(officeUnread)) : null;
  const error = handError ?? (liveOwnDoor ? door.error : null);
  return (
    // In the name band it is placed from the room's own top corner, so this must not be what it is placed from.
    <div data-room-dock data-in-band={inBand ? "" : undefined} className={cn("pointer-events-none h-0 shrink-0", !inBand && "sticky top-0 z-20")}>
      <div className={cn("absolute inset-x-0 top-0 z-20 flex flex-col gap-2 px-2", folds ? "items-end" : "items-center", !inBand && "pt-3", folds && layout === "wide" && "px-6 pt-6")}>
        <div
          data-room-toolbar
          data-idle={hidden ? "" : undefined}
          data-folded={folded ? "" : undefined}
          role="group"
          aria-label="This room"
          className={cn(
            "group/toolbar pointer-events-auto flex max-w-full items-center rounded-panel border p-1 transition-opacity duration-300 motion-reduce:transition-none",
            inBand ? "border-transparent" : "border-line bg-surface shadow-pop",
            // Your own room has one button more than a 320px phone is wide.
            layout === "band" && "flex-wrap justify-end",
            // Faded, it cannot be hit: a click on what looks like empty space only
            // wakes it, rather than pressing a button nobody could see.
            hidden && "pointer-events-none opacity-0"
          )}
          {...holdProps}
        >
          {layout === "wide" ? (
            <div className={cn("w-44 min-w-24 shrink pl-3 pr-2", FOLDS)}>
              <RoomName name={officeName} description={officeDescription} onCloseAutoFocus={onCloseAutoFocus} />
              <p data-office-headcount className="annot flex gap-1.5 truncate text-ink-3">
                <span>{headcountWords(participantCount, Boolean(liveOwnDoor))}</span>
                {/* In words, not only a colour: whose door it is decides who can follow you in. Yours is on its own button. */}
                {liveDoor && !liveOwnDoor ? <span className={cn("truncate", DOOR_LOOK[liveDoor].tone)}>{DOOR_LOOK[liveDoor].label}</span> : null}
              </p>
            </div>
          ) : null}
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
          hand moved the video twice. They are outside the part that fades.

          The status region stays mounted so a screen reader hears the first
          hand go up. An error takes its place, and clears itself, so it has no
          dismiss: that put a control inside a live region to save a few seconds.
        */}
        <div data-room-notices className={cn("flex w-full flex-col gap-2", folds ? "items-end" : "items-center")}>
          {error ? <p role="alert" className={cn(NOTICE, "text-shut")}>{error}</p> : null}
          <p role="status" aria-live="polite" className={cn(NOTICE, "flex items-center gap-1.5 text-ask")}>
            {handsLine && !error ? <><Hand aria-hidden className="size-4 shrink-0" /><span className="line-clamp-2 leading-tight">{handsLine}</span></> : null}
          </p>
        </div>
      </div>
    </div>
  );
}

/** The room's name. It is a button when something is written about the room, which the bar has no line for. */
function RoomName({ name, description, onCloseAutoFocus }: { name: string; description: string | null; onCloseAutoFocus?: (event: Event) => void }) {
  const heading = "text-sm font-semibold leading-tight text-ink";
  if (!description) return <h2 data-room-name tabIndex={-1} className={cn(heading, "truncate")}>{name}</h2>;
  return (
    <Popover>
      {/* The name inside does the truncating: on the heading it would cut off the button's focus ring. */}
      <h2 data-room-name tabIndex={-1} className={heading}>
        <PopoverTrigger asChild>
          <button type="button" className="flex max-w-full items-center gap-1 rounded-xs hover:text-accent-text focus-visible:outline-2 focus-visible:outline-accent-text">
            <span className="truncate">{name}</span>
            <Info aria-hidden className="size-3 shrink-0 text-ink-3" />
          </button>
        </PopoverTrigger>
      </h2>
      <PopoverContent onCloseAutoFocus={onCloseAutoFocus} side="bottom" align="start" sideOffset={16} className="w-80">
        <p className="text-sm font-semibold text-ink [overflow-wrap:anywhere]">{name}</p>
        <p data-office-description className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap text-sm leading-6 text-ink-2 [overflow-wrap:anywhere]">{description}</p>
      </PopoverContent>
    </Popover>
  );
}
