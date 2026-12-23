"use client";

import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { DoorState } from "@/lib/doors";
import { DOORS, type Door } from "./door-control";
import { DOOR_LOOK, DoorGlyph } from "./door-glyph";
import { ToolbarButton } from "./toolbar-button";

/** What each door does while you sit behind it. Its name is `DOOR_LOOK`'s. */
const MEANS: Record<DoorState, string> = {
  open: "Anyone can walk in, and you hear them arrive.",
  ask: "You hear a knock, and choose whether to let them in.",
  closed: "Nobody can walk in or knock until you open it.",
};

/** Your own door, from inside your office: the button shows which it is, the menu changes it. */
export function DoorMenu({ door, className, onCloseAutoFocus }: { door: Door; className?: string; onCloseAutoFocus?: (event: Event) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ToolbarButton label={`Your door: ${DOOR_LOOK[door.shown].label}`} aria-busy={door.pending} className={className}>
          <DoorGlyph door={door.shown} titled={false} className="[&>svg]:size-5" />
        </ToolbarButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent onCloseAutoFocus={onCloseAutoFocus} side="bottom" align="start" sideOffset={12} collisionPadding={8} className="w-80 max-w-[calc(100vw-1rem)]">
        <DropdownMenuLabel>Your door</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={door.shown}>
          {DOORS.map((value) => (
            <DropdownMenuRadioItem key={value} value={value} textValue={DOOR_LOOK[value].label} onSelect={() => door.choose(value)} className="items-start gap-2.5 py-2">
              <DoorGlyph door={value} titled={false} className="mt-0.5 [&>svg]:size-4" />
              <span>
                <span className="block font-medium text-ink">{DOOR_LOOK[value].label}</span>
                <span className="block text-xs leading-5 text-ink-2">{MEANS[value]}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
