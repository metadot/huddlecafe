"use client";

import { useCallback, useSyncExternalStore } from "react";
import { getWorkspaceOfficeUnread } from "@/actions/office-messages";
import { createWorkspaceFeed } from "./workspace-feed";

type Unread = Record<string, number>;

/** How often unread is re-read; matches doors and room occupancy. */
const UNREAD_POLL_MS = 5000;

const EMPTY: Unread = {};

/** Losing access will not change by asking again; a reader or a tab return revives it. */
const PERMANENT = ["FORBIDDEN", "NOT_FOUND", "UNAUTHENTICATED", "INVALID_INPUT"];

const feed = createWorkspaceFeed<Unread>({
  intervalMs: UNREAD_POLL_MS,
  empty: EMPTY,
  read: async (workspaceId) => {
    const result = await getWorkspaceOfficeUnread(workspaceId);
    if (result.success) return { kind: "value", value: result.data };
    return PERMANENT.includes(result.code) ? { kind: "stop" } : { kind: "keep" };
  },
});

/**
 * Unread counts for a workspace's rooms, keyed by office id. Polled on the
 * same five-second cadence as doors and room occupancy: this is what lets the
 * room list say which rooms have something waiting, not just the one you are
 * in. The room page reads it too, so the poll is shared — see
 * `workspace-feed.ts` for why that is the factory's job and not the hook's.
 */
export function useOfficeUnread(workspaceId: string): Unread {
  const subscribe = useCallback(
    (onChange: () => void) => feed.subscribe(workspaceId, onChange),
    [workspaceId]
  );
  return useSyncExternalStore(subscribe, () => feed.snapshot(workspaceId), feed.serverSnapshot);
}
