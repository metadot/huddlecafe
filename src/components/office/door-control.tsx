"use client";

import { useRef, useState, useTransition, type KeyboardEvent } from "react";
import { setDoorState } from "@/actions/offices";
import type { DoorState } from "@/lib/doors";
import { cn } from "@/lib/utils";
import { DOOR_LOOK, DoorGlyph } from "./door-glyph";

/**
 * The three doors, in the order they close. The words come from `DOOR_LOOK`
 * and are not restated here: this list used to carry its own copy, which is
 * how the control came to call the shut door "Closed" while the floor card,
 * the room list and the room header all called it "Shut". One door, one word.
 */
const DOORS: DoorState[] = ["open", "ask", "closed"];

// The selected pill is --ink on --raised, a pair the checker measures. It used to be
// the status colour on a 15% tint of itself, which pulls the ground toward the text and
// landed at 3.5-4.3:1. The glyph beside the label still carries the hue.
const SELECTED_PILL = "bg-raised text-ink";

/**
 * Set the door on your own office. Shows the choice at once and settles on
 * what the server stored; the action's revalidation refreshes the floor.
 * On the floor card, only the chosen door is named outright; the others are
 * icons that name themselves when hovered or focused, the label sliding out
 * beside the glyph, so it fits the card. `size="md"` is the room header, which
 * spells out all three doors once the header itself (the `room-header`
 * container, not the window) is wide enough to hold them; below that a hovered or
 * focused door names itself in a bubble under the pill, which takes no width. There, the group is a 46px box: 44px pills
 * that clear WCAG 2.5.5, inside a 1px border with no padding, beside a 44px
 * Chat button.
 *
 * One Tab stop (the chosen door); the arrow keys, Home and End move between
 * doors, and Enter or Space chooses the one you are on. That is a deliberate
 * step away from the radio pattern, where arrows choose as they move: here a
 * choice is saved at once and is not free. Opening the door lets in everyone
 * waiting to knock and moving off "Knock first" settles their knocks, so an
 * arrow pressed to look at the options must not do either.
 */
export function DoorControl({
  officeId,
  doorState,
  size = "sm",
}: {
  officeId: string;
  doorState: DoorState;
  size?: "sm" | "md";
}) {
  const [shown, setShown] = useState(doorState);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  // A fresh value from the server (another tab, a revalidation) wins.
  const [lastServer, setLastServer] = useState(doorState);
  if (doorState !== lastServer) {
    setLastServer(doorState);
    setShown(doorState);
  }

  const pills = useRef<Partial<Record<DoorState, HTMLButtonElement | null>>>({});

  const choose = (next: DoorState) => {
    // One change at a time, so a slow earlier choice can't land after (or
    // roll back over) a later one.
    if (next === shown || pending) return;
    const previous = shown;
    setShown(next);
    setError(null);
    // Undo this choice only if it is still what is shown: a fresher door from
    // the server (another tab) that arrived meanwhile stays.
    const rollBack = () => setShown((current) => (current === next ? previous : current));
    startTransition(async () => {
      try {
        const result = await setDoorState(officeId, next);
        if (!result.success) {
          rollBack();
          setError(result.error ?? "Could not change your door");
        }
      } catch {
        // Showing a door the server never stored would mislead the tenant.
        rollBack();
        setError("Couldn't reach the server. Your door is unchanged.");
      }
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // From the pill that has focus, which the arrows may already have moved
    // off the chosen one.
    const focused = DOORS.find((door) => pills.current[door] === event.target);
    const at = DOORS.indexOf(focused ?? shown);
    const target =
      event.key === "ArrowRight" || event.key === "ArrowDown" ? DOORS[(at + 1) % DOORS.length]
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? DOORS[(at - 1 + DOORS.length) % DOORS.length]
      : event.key === "Home" ? DOORS[0]
      : event.key === "End" ? DOORS[DOORS.length - 1]
      : null;
    if (!target) return;
    event.preventDefault();
    pills.current[target]?.focus();
  };

  return (
    <div>
      <div
        role="radiogroup"
        onKeyDown={onKeyDown}
        aria-label="Your door"
        aria-busy={pending}
        className={cn("inline-flex rounded-row border border-line bg-canvas", size === "md" ? "p-0" : "p-0.5")}
      >
        {DOORS.map((value) => {
          const label = DOOR_LOOK[value].label;
          const selected = value === shown;
          return (
            <button
              key={value}
              ref={(element) => { pills.current[value] = element; }}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={label}
              tabIndex={selected ? 0 : -1}
              // `aria-disabled`, not `disabled`: a disabled button drops the
              // keyboard focus that just chose it to the page body for as
              // long as the save takes. `choose` refuses while pending.
              aria-disabled={pending || undefined}
              onClick={() => choose(value)}
              className={cn(
                "group/door relative inline-flex items-center whitespace-nowrap rounded-row px-2.5 text-[12px] font-medium transition-colors",
                size === "md" ? "h-11" : "h-7",
                "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-text aria-disabled:cursor-wait",
                selected ? SELECTED_PILL : "text-ink-3 hover:bg-raised-hover hover:text-ink"
              )}
            >
              {/*
                No `title` anywhere on this control. A collapsed pill slides its
                own word out on hover and on keyboard focus (the span below), so
                a native tooltip would repeat it under the label that just
                appeared — the thing `titled={false}` stops the glyph doing. The
                word is always on the button as `aria-label`, which is what a
                screen reader reads. Touch is served by neither: a tap matches
                no `:focus-visible`, and `title` never showed there either, so
                the two collapsed pills stay glyph-only on a phone whichever
                way this goes.
              */}
              <DoorGlyph door={value} titled={false} className="[&>svg]:h-4 [&>svg]:w-4" />
              <span
                className={cn(
                  "overflow-hidden whitespace-nowrap transition-all duration-200 ease-out",
                  selected
                    ? "ml-1.5 max-w-36 opacity-100"
                    : size === "md"
                      // A wide header names every door at rest. Nothing slides
                      // there, so the pill under the pointer stays put: in a
                      // right-aligned row, a label growing on hover pushed it left.
                      ? "max-w-0 opacity-0 @4xl/room-header:ml-1.5 @4xl/room-header:max-w-36 @4xl/room-header:opacity-100"
                      : "max-w-0 opacity-0 group-hover/door:ml-1.5 group-hover/door:max-w-36 group-hover/door:opacity-100 group-focus-visible/door:ml-1.5 group-focus-visible/door:max-w-36 group-focus-visible/door:opacity-100"
                )}
              >
                {label}
              </span>
              {/*
                A narrower header names the door in a bubble under the pill,
                out of the flow. It used to slide the word out in place like
                the floor card, but the header's controls wrap on their own
                width: the wider pill pushed the row onto the next line, out
                from under the pointer, the hover ended, the word slid back,
                the row came back under the pointer, and it looped for as long
                as the mouse stayed there. The `aria-label` already names the
                door, so this is hidden from screen readers.
              */}
              {!selected && size === "md" ? (
                <span
                  aria-hidden
                  className="pointer-events-none absolute left-1/2 top-full z-30 mt-1 -translate-x-1/2 whitespace-nowrap rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground opacity-0 transition-opacity duration-150 group-hover/door:opacity-100 group-focus-visible/door:opacity-100 @4xl/room-header:hidden"
                >
                  {label}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {error ? (
        <p role="alert" className="mt-1.5 text-[12px] text-shut">
          {error}
        </p>
      ) : null}
    </div>
  );
}
