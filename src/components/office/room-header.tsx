"use client";

import { useEffect, useState, type Ref } from "react";
import type { DoorState } from "@/lib/doors";
import { cn } from "@/lib/utils";
import { DOOR_LOOK, DoorGlyph } from "./door-glyph";
import { headcountWords } from "./room-headcount";

export interface RoomHeaderProps {
  previewState?: "loading" | "unavailable" | "private" | "ready";
  headingRef?: Ref<HTMLHeadingElement>;
  officeName: string;
  officeDescription: string | null;
  /** The room's door as it is now, for any room that has one. */
  liveDoor?: DoorState;
  /** Set only when this is your own office. */
  liveOwnDoor?: DoorState;
  participantCount: number;
  /** The folded toolbar stands at this band's right end, so the words stop short of it. */
  holdsToolbar?: boolean;
}

/**
 * Whose room this is and who is in it, where the toolbar has no width for it
 * (`use-room-layout.ts`), and in the preview an invite opens. What you can do in
 * the room is in the toolbar.
 *
 * It lives apart from `office-room.tsx` because that file is welded to the
 * call's runtime hooks and cannot be rendered in a test.
 */
export function RoomHeader({ previewState, headingRef, officeName, officeDescription, liveDoor, liveOwnDoor, participantCount, holdsToolbar }: RoomHeaderProps) {
  const Heading = previewState ? "h1" : "h2";
  return (
    <header
      data-office-header
      // It wraps on its own width, not the window's: the sidebars can leave it 432px of a 768px screen.
      className={cn("flex flex-wrap items-center border-b border-line bg-canvas px-4", previewState ? "py-3" : "min-h-14 py-1.5", holdsToolbar && "pr-28")}
    >
      <div className="flex min-w-0 grow basis-64 flex-wrap items-center gap-x-3 gap-y-0.5">
        <Heading ref={headingRef} data-room-name tabIndex={-1} className={cn("flex min-w-0 items-center gap-2 font-semibold text-ink", previewState ? "text-lg" : "text-base")}>
          {/* Your own door is on its button in the toolbar, glyph and all, so it is not repeated here. */}
          {liveDoor && !liveOwnDoor ? <DoorGlyph door={liveDoor} titled={false} /> : null}
          <span className={previewState ? "break-words [overflow-wrap:anywhere]" : "truncate"}>{officeName}</span>
          {/*
            Somebody else's door in words, on the page: a coloured rectangle says
            nothing to someone who has not learned it, and touch has no hover.
            `font-normal` because `.annot` sets no weight and this sits inside a
            semibold heading.
          */}
          {liveDoor && !liveOwnDoor ? (
            <span className={cn("annot shrink-0 font-normal", DOOR_LOOK[liveDoor].tone)}>{DOOR_LOOK[liveDoor].label}</span>
          ) : null}
          {liveDoor && liveOwnDoor ? <span className="sr-only">, {DOOR_LOOK[liveDoor].label.toLowerCase()}</span> : null}
        </Heading>
        <p data-office-headcount className="annot shrink-0 text-ink-3">{headcountWords(participantCount, Boolean(liveOwnDoor), previewState)}</p>
        {officeDescription ? <RoomDescription text={officeDescription} /> : null}
      </div>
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
