"use client";

import { MediaDeviceSelect } from "@livekit/components-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/**
 * The microphone's device menu on the office floor. It replaces LiveKit's
 * `MediaDeviceMenu` so the list is styled like the rest of the app and long
 * device names wrap inside the popover instead of running out of it. Device
 * switching is still LiveKit's own `MediaDeviceSelect`. Noise suppression
 * lives in the bottom-left user bar, beside the mute button.
 */
export function MicMenu() {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className="lk-button lk-button-menu" aria-label="Microphone settings" />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-72 p-1.5">
        <MediaDeviceSelect
          kind="audioinput"
          // `!` is needed: LiveKit's stylesheet is unlayered, so its
          // `.lk-media-device-select [data-lk-active=true]>.lk-button` beats any
          // layered Tailwind utility whatever the specificity. That goes for
          // size and padding too (`.lk-button` sets font-size: inherit from the
          // 16px LiveKit theme), and for its `white-space: nowrap`, which is what
          // pushed "Default - MacBook Pro Microphone (Built-in)" past the
          // popover's edge.
          className={cn(
            "flex flex-col gap-0.5",
            "[&_li]:min-w-0",
            "[&_.lk-button]:flex [&_.lk-button]:w-full [&_.lk-button]:min-w-0 [&_.lk-button]:items-center [&_.lk-button]:rounded-sm",
            "[&_.lk-button]:!whitespace-normal [&_.lk-button]:break-words [&_.lk-button]:text-pretty [&_.lk-button]:leading-snug",
            "[&_.lk-button]:!bg-transparent [&_.lk-button]:!px-2 [&_.lk-button]:!py-1.5 [&_.lk-button]:text-left",
            "[&_.lk-button]:!text-[13px] [&_.lk-button]:!text-ink-2 [&_.lk-button:hover]:!bg-raised-hover",
            "[&_[data-lk-active=true]>.lk-button]:!bg-raised [&_[data-lk-active=true]>.lk-button]:!text-ink",
            "[&_[data-lk-active=true]>.lk-button]:font-semibold",
          )}
        />
      </PopoverContent>
    </Popover>
  );
}
