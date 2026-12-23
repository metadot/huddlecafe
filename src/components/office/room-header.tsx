"use client";

import { useCompactRoomNavigation } from "@/components/layout/compact-room-navigation";

import { useEffect, useState, type Ref } from "react";
import { Hand, Image as ImageIcon, MessageCircle, Monitor, UserPlus } from "lucide-react";
import type { DoorState } from "@/lib/doors";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { DOOR_LOOK, DoorGlyph } from "./door-glyph";
import { DoorControl } from "./door-control";
import { RoomSetupMenu, type RoomSetup } from "./room-setup-menu";
import { RoomHeadcount } from "./room-headcount";
import { InviteMemberToRoomDialog } from "./invite-member-to-room-dialog";

export interface RoomHeaderProps {
  previewState?: "loading" | "unavailable" | "private" | "ready";
  headingRef?: Ref<HTMLHeadingElement>;
  roomSetup?: RoomSetup;
  onWallpaper?: (trigger: HTMLElement | null) => void;
  radioLauncherRef?: Ref<HTMLSpanElement>;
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
  screenShareCount: number;
  officeUnread: number;
  handError: string | null;
  handsLine: string | null;
  chatOpenHere: boolean;
  onOpenChat: (trigger: HTMLElement) => void;
}

/**
 * The band above the stage: whose room this is, who is in it, what its door
 * says, and the few things you do from here.
 *
 * It lives apart from `office-room.tsx` because that file is welded to the
 * call's runtime hooks and cannot be rendered in a test. Everything here is a
 * pure function of values already computed, so the suite renders it for real
 * instead of grepping its source — which is what the header's tests used to
 * do, and they passed on code that had been commented out.
 */
export function RoomHeader({
  previewState,
  headingRef,
  roomSetup,
  onWallpaper,
  radioLauncherRef,
  officeName,
  officeDescription,
  officeId,
  workspaceId,
  workspaceSlug,
  liveDoor,
  liveOwnDoor,
  participantCount,
  screenShareCount,
  officeUnread,
  handError,
  handsLine,
  chatOpenHere,
  onOpenChat,
}: RoomHeaderProps) {
  const sharing = screenShareCount > 0;
  const compact = useCompactRoomNavigation();
  const Heading = previewState ? "h1" : "h2";
  return (
    <header
      data-office-header
      // A named container, so the door control can spell out all three doors
      // when this band (not the window) has the room for them.
      //
      // It wraps on its own width, not the window's. A breakpoint on the window
      // read a 768px screen as room enough, while the sidebars left this band
      // 432px and the controls squeezed the room's name to 83px. Now the name
      // keeps 16rem and the controls drop to a line of their own instead, and
      // wrap within it when even that is too narrow.
      className="@container/room-header flex flex-wrap items-center justify-between gap-x-4 gap-y-3 bg-canvas px-4 py-3 border-b border-line"
    >
      {/*
        One row, not a stack. The name, who is here and the description used to
        sit on three lines beside a single row of controls, so the band was
        100px tall to hold 46px of buttons, all day. They are one line now and
        wrap only when the band is too narrow to hold them, which on a phone it
        is.
      */}
      <div className="flex min-w-0 grow basis-64 flex-wrap items-center gap-x-3 gap-y-1">
        <Heading ref={headingRef} tabIndex={-1} className="flex min-w-0 items-center gap-2 text-lg font-semibold text-ink">
          {/*
            In your own office the door control beside this band already shows
            your door, glyph and word, so the glyph is not repeated here.
          */}
          {liveDoor && !liveOwnDoor ? <DoorGlyph door={liveDoor} titled={false} /> : null}
          <span className={previewState ? "break-words [overflow-wrap:anywhere]" : "truncate"}>{officeName}</span>
          {/*
            The door, in words, on the page. It used to live in a `title` and an
            sr-only span, so in somebody else's room — the case where the door is
            the whole question — a sighted visitor got a coloured rectangle and
            nothing else, and on touch there is no hover to reveal it. The floor
            card has always named it; the room you are standing in now agrees
            with the room you walked past.

            Your own door is named by the control beside it, so naming it here
            too would be the same word twice in one band. That is the floor's
            `isMine` decision, kept. `font-normal` because `.annot` sets no
            weight and this sits inside a semibold heading.
          */}
          {liveDoor && !liveOwnDoor ? (
            <span className={cn("annot shrink-0 font-normal", DOOR_LOOK[liveDoor].tone)}>{DOOR_LOOK[liveDoor].label}</span>
          ) : null}
          {liveDoor && liveOwnDoor ? <span className="sr-only">, {DOOR_LOOK[liveDoor].label.toLowerCase()}</span> : null}
        </Heading>
        <p data-office-headcount className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-ink-2">
          <RoomHeadcount count={participantCount} workspaceId={workspaceId} workspaceSlug={workspaceSlug}
            officeId={officeId} officeName={officeName} isOwnOffice={Boolean(liveOwnDoor)} previewState={previewState} />
        </p>
        {officeDescription ? <RoomDescription text={officeDescription} /> : null}
      </div>
      {!previewState && <div data-office-header-actions className="ms-auto flex flex-wrap items-center gap-2 sm:gap-3">
        {radioLauncherRef && <span ref={radioLauncherRef} className="contents" />}
        {roomSetup ? <RoomSetupMenu {...roomSetup} workspaceSlug={workspaceSlug} onWallpaper={onWallpaper} /> : onWallpaper ? (
          // Somebody else's room, which this person may decorate and nothing more.
          <button
            type="button"
            aria-label="Change wallpaper"
            title="Change wallpaper"
            onClick={(event) => onWallpaper(event.currentTarget)}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-row text-ink-3 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          >
            <ImageIcon aria-hidden className="h-4 w-4" />
          </button>
        ) : null}
        {/*
          Raised hands and a failed hand change sit in this row, not in rows of
          their own under the title. As rows they put 23px above the stage and
          took it away again, and a hand lowers itself after two minutes, so
          every hand moved the video twice. Here they take width, not height.

          The status region stays mounted so a screen reader hears the first
          hand go up; `empty:hidden` keeps it out of the row while nobody has
          one. An error takes its place rather than sitting beside it.

          No dismiss on the error: `useCallHands` already drops the failure
          after HAND_ERROR_TTL_MS, so it is bounded, not permanent. A dismiss
          button was tried and removed — it put a focusable control inside a
          live region to save fifteen seconds of a message that clears itself.
        */}
        {handError ? (
          <p role="alert" className="max-w-64 text-sm leading-tight text-shut">{handError}</p>
        ) : null}
        <p role="status" aria-live="polite" className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-ask empty:hidden">
          {handsLine && !handError ? (
            <>
              <Hand aria-hidden className="size-4 shrink-0" />
              {/* Two lines fit the 46px row; the names are not cut off. */}
              <span className="line-clamp-2 leading-tight sm:max-w-64">{handsLine}</span>
            </>
          ) : null}
        </p>
        {/* Your own office: change your door without leaving the call. The sign changes in room settings. */}
        {liveOwnDoor ? <DoorControl officeId={officeId} doorState={liveOwnDoor} size="md" /> : null}
        {/* `aria-controls` only while the panel it names is actually mounted. */}
        <button type="button" data-chat-office
          aria-controls={chatOpenHere ? "huddlecafe-chat-panel" : undefined}
          aria-expanded={chatOpenHere}
          onClick={(event) => onOpenChat(event.currentTarget)}
          className="flex min-h-11 items-center gap-2 rounded-md bg-surface px-3 text-sm font-medium text-ink hover:bg-raised focus-visible:outline-2 focus-visible:outline-accent-text">
          <MessageCircle aria-hidden className="h-4 w-4" />Chat
          {/*
            Not while you are reading it. The count is every unread message in
            the room, but `markOfficeMessagesAsRead` only marks the ones that
            reach the viewport with the tab focused — so joining a busy room and
            reading the tail leaves a number standing on the button above an
            open, caught-up thread. The badge's job is to say "there is
            something in there"; with the panel already open on this room it has
            no action behind it. The room list keeps showing the count.
          */}
          {officeUnread > 0 && !chatOpenHere ? <span className="rounded-xs bg-accent px-1.5 py-0.5 text-xs tabular-nums text-accent-ink">{officeUnread > 99 ? "99+" : officeUnread}</span> : null}
        </button>
        {/* A coloured rule beside the words, not a tinted box: DESIGN.md#writing. */}
        {sharing && (
          <div className="flex min-h-11 items-center gap-2">
            <span aria-hidden className="h-4 w-0.5 shrink-0 bg-open" />
            <Monitor aria-hidden className="h-4 w-4 text-open" />
            <span className="annot text-open">
              {screenShareCount} screen{screenShareCount > 1 ? "s" : ""} sharing
            </span>
          </div>
        )}
        {/*
          One invite control at a time. `RoomHeadcount` already offers "Ask
          someone in" as a link while you are alone — same icon, same words,
          same dialog — and this icon said it again two elements along. Both
          read "Ask someone in" since the rename, so the duplication became
          plain. The link covers the case that matters (nobody here yet); the
          icon covers every other. `returnFocus` in room-headcount.tsx still
          lands on this button, because its own guard and this condition are
          the same predicate: it only looks for the icon once the link is gone.

          Only the *trigger* is conditional. The dialog stays mounted, which is
          what its optional `children` is for — a 2-person room dropping to 1
          must not take an open invite down with it.
        */}
        <InviteMemberToRoomDialog
          workspaceId={workspaceId}
          workspaceSlug={workspaceSlug}
          officeId={officeId}
          officeName={officeName}
        >
          {participantCount !== 1 || compact ? (
            <span>
              <Tooltip>
                <TooltipTrigger asChild>
                  {/*
                    No `title`: the tooltip already says this, and the two fired
                    together, the native one under the drawn one.
                  */}
                  <button
                    type="button"
                    data-room-invite
                    aria-label="Ask someone into this room"
                    className="flex h-11 w-11 items-center justify-center rounded-md text-ink-2 hover:text-ink hover:bg-raised transition-colors focus-visible:outline-2 focus-visible:outline-accent-text"
                  >
                    <UserPlus aria-hidden className="h-5 w-5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>Ask someone into this room</TooltipContent>
              </Tooltip>
            </span>
          ) : null}
        </InviteMemberToRoomDialog>
      </div>}
    </header>
  );
}

/**
 * The room's description, on the title row and one line long.
 *
 * It is shown in your own room too. It was hidden there for a while, on the
 * reasoning that it is a note you wrote about yourself — but `updateOffice`
 * takes "anyone's description" and AGENTS.md gives whoever runs the workspace
 * the right to set one on any room, so it may be an instruction an admin left
 * for the tenant.
 *
 * When the line holds it all, it is plain text. When it is cut off, or has
 * line breaks the single line flattens, the text itself is the button that
 * opens the rest: tap it, or focus it and press. It
 * is not a hover-only `title`, which no touch user ever reaches, and room
 * settings is no way round, since its cog renders only for an owner, an admin
 * or the room's own tenant. It used to be a button whatever its length, so a
 * screen reader announced a short description as a collapsed control that did
 * nothing, and the keyboard met a dead stop on it all day.
 */
function RoomDescription({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  const [node, setNode] = useState<HTMLElement | null>(null);

  // Measured while collapsed, and again whenever the band changes width. The
  // observer reports once on `observe`, so there is no separate first read.
  useEffect(() => {
    if (!node || open) return;
    const observer = new ResizeObserver(() => setClipped(node.scrollWidth > node.clientWidth + 1));
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, open, text]);

  // `basis-32` lets it share the row down to 128px before it wraps under the
  // name; open, it takes a line of its own and wraps like prose.
  const shape = cn(
    "min-w-0 flex-1 basis-32 text-left text-sm text-ink-3",
    open ? "basis-full max-w-2xl whitespace-pre-wrap" : "truncate"
  );
  // One line also flattens the line breaks a description was written with,
  // so a multi-line one opens even when its flattened words happen to fit.
  if (!clipped && !open && !text.includes("\n")) {
    return <span ref={setNode} data-office-description className={shape}>{text}</span>;
  }
  return (
    <button
      ref={setNode}
      type="button"
      data-office-description
      aria-expanded={open}
      onClick={() => setOpen((value) => !value)}
      className={cn(shape, "rounded-xs hover:text-ink-2 focus-visible:outline-2 focus-visible:outline-accent-text")}
    >
      {text}
    </button>
  );
}
