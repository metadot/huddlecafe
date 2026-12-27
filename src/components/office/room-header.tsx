"use client";

import { Info } from "lucide-react";
import { useEffect, useState, type ReactNode, type Ref } from "react";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { DoorState } from "@/lib/doors";
import { cn } from "@/lib/utils";
import { DOOR_LOOK } from "./door-glyph";
import { headcountWords } from "./room-headcount";

/** The tenant's picture in a person's room, as on its floor card; a shared room's own initials otherwise. */
export type RoomLogo = { name: string; seed: string; avatarUrl: string | null };

export interface RoomHeaderProps {
  logo: RoomLogo;
  officeName: string;
  officeDescription: string | null;
  /** The room's door as it is now, for any room that has one. */
  liveDoor?: DoorState;
  /** Set only when this is your own office. */
  liveOwnDoor?: DoorState;
  participantCount: number;
  /** The room's toolbar, at the right end. */
  children?: ReactNode;
}

/**
 * The thin line along the top of a room: whose room it is on the left, what you
 * can do with it on the right (`room-toolbar.tsx`). It stays when a tall room
 * scrolls. Only an unfolded toolbar on a phone gives it a second line.
 *
 * It lives apart from `office-room.tsx` because that file is welded to the
 * call's runtime hooks and cannot be rendered in a test.
 */
export function RoomHeader({ logo, officeName, officeDescription, liveDoor, liveOwnDoor, participantCount, children }: RoomHeaderProps) {
  return (
    <header data-office-header className="sticky top-0 z-20 flex flex-wrap items-center gap-x-2 border-b border-line bg-canvas pr-2">
      {/* Too long for one line, the count goes under the name; the name itself is cut, never wrapped. */}
      <div className="box-content flex min-h-12 min-w-0 flex-1 basis-24 items-center gap-2 pl-4">
        <PresenceAvatar size="sm" name={logo.name} seed={logo.seed} avatarUrl={logo.avatarUrl} />
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <RoomName name={officeName} description={officeDescription}>
            {liveDoor && liveOwnDoor ? <span className="sr-only">, {DOOR_LOOK[liveDoor].label.toLowerCase()}</span> : null}
          </RoomName>
          <p data-office-headcount className="annot flex shrink-0 gap-1.5 text-ink-3">
            <span>{headcountWords(participantCount, Boolean(liveOwnDoor))}</span>
            {/* In words, not only a colour: whose door it is decides who can follow you in. Yours is on its own button. */}
            {liveDoor && !liveOwnDoor ? <span className={cn("annot font-normal", DOOR_LOOK[liveDoor].tone)}>{DOOR_LOOK[liveDoor].label}</span> : null}
          </p>
        </div>
      </div>
      {children}
    </header>
  );
}

/** The room's name. It is a button when something is written about the room, which the thin header has no line for. */
function RoomName({ name, description, children }: { name: string; description: string | null; children?: ReactNode }) {
  const heading = "min-w-0 max-w-full text-sm font-semibold leading-tight text-ink";
  if (!description) return <h2 data-room-name tabIndex={-1} className={cn(heading, "truncate")}>{name}{children}</h2>;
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
        {children}
      </h2>
      <PopoverContent side="bottom" align="start" sideOffset={16} className="w-80">
        <p className="text-sm font-semibold text-ink [overflow-wrap:anywhere]">{name}</p>
        <p data-office-description className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap text-sm leading-6 text-ink-2 [overflow-wrap:anywhere]">{description}</p>
      </PopoverContent>
    </Popover>
  );
}

/** The top of the page an invite opens, before you are in the call. */
export function InvitePreviewHeader({ previewState, headingRef, officeName, officeDescription, participantCount }: {
  previewState: "loading" | "unavailable" | "private" | "ready";
  headingRef?: Ref<HTMLHeadingElement>;
  officeName: string;
  officeDescription: string | null;
  participantCount: number;
}) {
  return (
    // It wraps on its own width, not the window's: the sidebars can leave it 432px of a 768px screen.
    <header data-office-header className="flex flex-wrap items-center border-b border-line bg-canvas py-3 pr-4">
      <div className="flex min-w-0 grow basis-64 flex-wrap items-center gap-x-3 gap-y-0.5 pl-4">
        <h1 ref={headingRef} data-room-name tabIndex={-1} className="min-w-0 break-words text-lg font-semibold text-ink [overflow-wrap:anywhere]">{officeName}</h1>
        <p data-office-headcount className="annot shrink-0 text-ink-3">{headcountWords(participantCount, false, previewState)}</p>
        {officeDescription ? <RoomDescription text={officeDescription} /> : null}
      </div>
    </header>
  );
}

/**
 * The room's description, on the title row and one line long.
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
