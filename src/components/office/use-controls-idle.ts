"use client";

import { useEffect, useRef, useState, type FocusEvent } from "react";
import { createIdleTracker, type IdleTracker } from "@/lib/idle";

/** How long the pointer and keyboard stay still before the meeting buttons fade. */
export const CONTROLS_IDLE_MS = 3000;
const ACTIVITY = ["pointermove", "pointerdown", "keydown", "wheel"] as const;

/**
 * Fade the room's meeting buttons when the person stops moving, and bring them
 * back on the next move, key or click (helpdesk-1959). The bar keeps its space,
 * so nothing on the stage jumps. Touch screens have no pointer to move, so the
 * buttons stay there. Spread `holdProps` on the bar: keyboard focus or the
 * pointer on it keeps it up.
 */
export function useControlsIdle(): {
  idle: boolean;
  holdProps: {
    onFocus: () => void;
    onBlur: (event: FocusEvent<HTMLElement>) => void;
    onPointerEnter: () => void;
    onPointerLeave: () => void;
  };
} {
  const [idle, setIdle] = useState(false);
  const tracker = useRef<IdleTracker | null>(null);
  const focused = useRef(false);
  const hovered = useRef(false);

  useEffect(() => {
    if (!window.matchMedia?.("(hover: hover) and (pointer: fine)").matches) return;
    const idleTracker = createIdleTracker({
      delay: CONTROLS_IDLE_MS,
      onChange: setIdle,
      // The bar's microphone and camera menus open in a portal outside it,
      // so its own focus and hover cannot see them. Their triggers are in the
      // bar, though, and say when their menu is open; a menu anywhere else on
      // the page does not hold the bar.
      // (LiveKit's camera menu marks its open trigger with aria-pressed.)
      inUse: () =>
        document.querySelector('[data-office-controls] [aria-expanded="true"], [data-office-controls] .lk-button-menu[aria-pressed="true"]') !== null,
    });
    tracker.current = idleTracker;
    const wake = () => idleTracker.activity();
    for (const type of ACTIVITY) window.addEventListener(type, wake, { passive: true });
    idleTracker.start();
    return () => {
      idleTracker.stop();
      tracker.current = null;
      for (const type of ACTIVITY) window.removeEventListener(type, wake);
      setIdle(false);
    };
  }, []);

  const hold = () => tracker.current?.hold(focused.current || hovered.current);
  return {
    idle,
    holdProps: {
      onFocus: () => { focused.current = true; hold(); },
      onBlur: (event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        focused.current = false;
        hold();
      },
      onPointerEnter: () => { hovered.current = true; hold(); },
      onPointerLeave: () => { hovered.current = false; hold(); },
    },
  };
}
