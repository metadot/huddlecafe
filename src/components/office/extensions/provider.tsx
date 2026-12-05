"use client";
import {
  createContext,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createRoomFeedRegistry, EMPTY_FEED } from "@/lib/room-extensions/feed";
import type {
  RoomPatch,
  RoomExtensionsSnapshot,
} from "@/lib/room-extensions/types";
export type RoomDraft = {
  patch: RoomPatch;
  recovery: "editing" | "pending" | "unknown" | "conflict";
  current?: RoomExtensionsSnapshot;
  generation: number;
};
type Store = {
  actorId: string;
  nextGeneration: () => number;
  feeds: ReturnType<typeof createRoomFeedRegistry>;
  drafts: Map<string, RoomDraft>;
};
const Context = createContext<Store | null>(null);
export function RoomExtensionsProvider({
  actorId,
  children,
}: {
  actorId: string;
  children: ReactNode;
}) {
  const [store] = useState<Store>(() => {
    let sequence = 0;
    return {
      actorId,
      nextGeneration: () => ++sequence,
      feeds: createRoomFeedRegistry(),
      drafts: new Map(),
    };
  });
  return <Context.Provider value={store}>{children}</Context.Provider>;
}
export function useExtensionStore() {
  const store = useContext(Context);
  if (!store) throw Error("RoomExtensionsProvider is missing");
  return store;
}
export function useRoomExtensions(officeId: string, active = true) {
  const store = useExtensionStore();
  // A handle is inert until subscription. Closed sidebar dialogs allocate no feed.
  const selected = useMemo(
    () => store.feeds.handle(officeId),
    [store, officeId],
  );
  const state = useSyncExternalStore(
    active ? selected.subscribe : noopSubscribe,
    active ? selected.getSnapshot : emptySnapshot,
    emptySnapshot,
  );
  return { feed: selected, ...state };
}
const noopSubscribe = () => () => {};
const emptySnapshot = () => EMPTY_FEED;
