"use client";

import { useCallback, useSyncExternalStore } from "react";
import { useCompactRoomNavigation } from "@/components/layout/compact-room-navigation";
import { useIsPhone } from "@/components/layout/nav-drawer";

/**
 * Where the room's name goes, by the width of the room (not the window: the
 * sidebars and the chat take their part first).
 *
 *   wide  in the toolbar
 *   band  in a slim header above the stage
 */
export type RoomLayout = "wide" | "band";

/** `menuButton`: the button that opens the room list floats in the top corner, and needs the header to stand in. */
export function roomLayout(width: number, menuButton: boolean): RoomLayout {
  return width < 500 || menuButton ? "band" : "wide";
}

export function useRoomLayout(room: HTMLElement | null): RoomLayout {
  const phone = useIsPhone();
  const compact = useCompactRoomNavigation();
  const menuButton = phone || compact;
  const watch = useCallback((notify: () => void) => {
    if (!room) return () => {};
    const observer = new ResizeObserver(notify);
    observer.observe(room);
    return () => observer.disconnect();
  }, [room]);
  return useSyncExternalStore(watch, () => roomLayout(room?.clientWidth ?? Infinity, menuButton), () => "wide");
}
