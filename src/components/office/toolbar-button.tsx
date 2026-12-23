"use client";

import { forwardRef } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { focusedByKeyboard } from "@/lib/keyboard-focus";
import { cn } from "@/lib/utils";

/** On what goes away while the toolbar is folded (`data-folded`, in `room-toolbar.tsx`). */
export const FOLDS = "group-data-[folded]/toolbar:hidden";

/**
 * Where the focus goes back to when what `button` opened has closed: to it, or,
 * when the toolbar folded over it meanwhile, to the arrow that opens the toolbar.
 */
export function focusBack(button: HTMLElement | null) {
  return button?.getClientRects().length ? button : document.querySelector<HTMLElement>("[data-room-unfold]") ?? button;
}

/**
 * One icon in the room's toolbar. Its name is a tooltip, on hover and on
 * keyboard focus, and the label a screen reader reads. Never a `title` as well:
 * the two would show together.
 */
export const ToolbarButton = forwardRef<HTMLButtonElement, React.ComponentPropsWithoutRef<"button"> & { label: string }>(
  function ToolbarButton({ label, className, children, ...props }, ref) {
    return (
      <Tooltip>
        <TooltipTrigger
          asChild
          // A menu or dialog closed with the mouse gives its button the focus back. Only the keyboard wants the name then.
          onFocus={(event) => { if (!focusedByKeyboard()) event.preventDefault(); }}
        >
          <button
            ref={ref}
            type="button"
            aria-label={label}
            className={cn(
              "relative flex size-11 shrink-0 items-center justify-center rounded-row text-ink-2 transition-colors hover:bg-raised hover:text-ink aria-expanded:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-text [&>svg]:size-4",
              className
            )}
            {...props}
          >
            {children}
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>{label}</TooltipContent>
      </Tooltip>
    );
  }
);
