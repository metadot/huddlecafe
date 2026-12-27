"use client";

import { useEffect, useRef, useState, type FocusEvent } from "react";
import { createIdleTracker, type IdleTracker } from "@/lib/idle";

/** How long the pointer and keyboard stay still before the meeting buttons fade. */
export const CONTROLS_IDLE_MS = 3000;
const BAR = "[data-office-controls]";
const ACTIVITY = ["pointermove", "pointerdown", "keydown", "wheel"] as const;

/**
 * Fade the call bar's buttons when the person stops moving, and bring them
 * back on the next move, key or click (helpdesk-1959). Touch screens have no
 * pointer to move, so the buttons stay there. The pointer on the bar keeps it
 * up, and so does focus in it (spread `holdProps` on it).
 */
export function useControlsIdle(): {
  idle: boolean;
  holdProps: {
    onFocus: () => void;
    onBlur: (event: FocusEvent<HTMLElement>) => void;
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
      // The bar's menus open in a portal outside it, so its own focus and
      // hover cannot see them. Their triggers are in the bar, though, and say
      // when their menu is open. Chat is no menu (no aria-haspopup): it can
      // stay open all day.
      // (LiveKit's camera menu marks its open trigger with aria-pressed.)
      inUse: () =>
        document.querySelector(`${BAR} [aria-haspopup][aria-expanded="true"], ${BAR} .lk-button-menu[aria-pressed="true"]`) !== null,
    });
    tracker.current = idleTracker;
    // Where the pointer is, not enter and leave: a menu that closes under the
    // pointer never says it left, and the bar would stay up for good.
    const over = (event: Event) => {
      const next = event.target instanceof Element && event.target.closest(BAR) !== null;
      if (next === hovered.current) return;
      hovered.current = next;
      idleTracker.hold(focused.current || next);
    };
    const wake = (event: Event) => { if (event.type === "pointermove") over(event); idleTracker.activity(); };
    const root = document.documentElement;
    for (const type of ACTIVITY) window.addEventListener(type, wake, { passive: true });
    root.addEventListener("pointerleave", over);
    idleTracker.start();
    return () => {
      idleTracker.stop();
      tracker.current = null;
      for (const type of ACTIVITY) window.removeEventListener(type, wake);
      root.removeEventListener("pointerleave", over);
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
    },
  };
}
