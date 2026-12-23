"use client";

import { useCallback, useSyncExternalStore } from "react";
import { getOfficeDoors } from "@/actions/offices";
import { createWorkspaceFeed } from "./workspace-feed";

/** How often doors are re-read; matches unread and room occupancy. */
const DOOR_POLL_MS = 5000;

type Doors = Awaited<ReturnType<typeof getOfficeDoors>>;

const EMPTY: Doors = {};

const feed = createWorkspaceFeed<Doors>({
  intervalMs: DOOR_POLL_MS,
  pauseWhenClosed: true,
  empty: EMPTY,
  // `getOfficeDoors` answers or throws, so this feed never stops and a thrown
  // read keeps the doors we have. Its refusal is not that it cannot be
  // refused: a lost session and a non-member both come back as `{}`, which is
  // indistinguishable from a workspace with no doors, and every consumer then
  // falls back to the rendered door and no radio flag. The unread feed beside it does go
  // stopped on UNAUTHENTICATED; worth reconciling if doors ever need to say
  // "I no longer know" rather than "nothing to report".
  read: async (workspaceId) => ({ kind: "value", value: await getOfficeDoors(workspaceId) }),
});

/**
 * Every office's door and on-air indicator, keyed by office id. The
 * floor and the room list are rendered once on the server, so without this a
 * door changed in another browser would read wrong until a reload. Empty until
 * the first poll answers; callers fall back to the server-rendered door.
 *
 * The room list, the floor and the room toolbar all show doors at once, so the
 * poll belongs to the workspace rather than to each of them — see
 * `workspace-feed.ts`.
 */
export function useOfficeDoors(workspaceId: string): Doors {
  // Stable per workspace, so React does not resubscribe (and restart the
  // poll) on every render.
  const subscribe = useCallback(
    (onChange: () => void) => feed.subscribe(workspaceId, onChange),
    [workspaceId]
  );
  return useSyncExternalStore(subscribe, () => feed.snapshot(workspaceId), feed.serverSnapshot);
}
