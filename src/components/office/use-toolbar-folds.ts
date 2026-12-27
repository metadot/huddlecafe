"use client";

import { useCallback, useSyncExternalStore } from "react";

/** What the header needs besides the toolbar: the menu button on a phone, the logo and the start of the name. */
const NAME_WIDTH = 160;
const BUTTON_WIDTH = 44;

/** By the width of the room, not the window: the sidebars and the chat take their part first. */
export function toolbarFolds(width: number, buttons: number): boolean {
  return width < NAME_WIDTH + buttons * BUTTON_WIDTH;
}

export function useToolbarFolds(room: HTMLElement | null, buttons: number): boolean {
  const watch = useCallback((notify: () => void) => {
    if (!room) return () => {};
    const observer = new ResizeObserver(notify);
    observer.observe(room);
    return () => observer.disconnect();
  }, [room]);
  return useSyncExternalStore(watch, () => toolbarFolds(room?.clientWidth ?? Infinity, buttons), () => false);
}
