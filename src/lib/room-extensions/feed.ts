import { createPollGate } from "@/lib/poll-gate";
import { CATALOG_BUILD } from "./catalog";
import { mergeSnapshot } from "./snapshot";
import type { ExtensionResult, RoomExtensionsSnapshot } from "./types";
export type FeedState = {
  status: "loading" | "fresh" | "stale" | "denied" | "incompatible";
  data: RoomExtensionsSnapshot | null;
  receivedAt: number;
  authority: number;
};
export const EMPTY_FEED: FeedState = {
  status: "loading",
  data: null,
  receivedAt: 0,
  authority: 0,
};
let authoritySequence = 0;
export function createRoomFeed(
  officeId: string,
  fetcher: typeof fetch = fetch,
) {
  let state = { ...EMPTY_FEED, authority: ++authoritySequence },
    generation = 0,
    pending: Promise<FeedState> | null = null,
    abort: AbortController | null = null;
  const listeners = new Set<() => void>(),
    gate = createPollGate(10_000);
  let interval: ReturnType<typeof setInterval> | undefined;
  let activeToken: number | null = null;
  function publish(next: FeedState) {
    state = next;
    for (const listener of listeners) listener();
  }
  function refresh(): Promise<FeedState> {
    if (pending) return pending;
    const token = gate.begin();
    if (token === null) return Promise.resolve(state);
    activeToken = token;
    const owner = generation;
    const controller = new AbortController();
    abort = controller;
    let timeout: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(Error("read_timeout"));
      }, 10_000);
    });
    pending = (async () => {
      try {
        const result = await Promise.race([
          fetcher(`/api/offices/${encodeURIComponent(officeId)}/extensions`, {
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal,
          }).then((r) => r.json() as Promise<ExtensionResult>),
          deadline,
        ]);
        if (owner !== generation || !gate.isCurrent(token)) return state;
        if (!result.success) {
          const denied = ["unauthenticated", "not_found", "forbidden"].includes(
            result.code,
          );
          publish({
            ...state,
            status: denied ? "denied" : "stale",
            data: denied ? null : state.data,
            authority: denied ? ++authoritySequence : state.authority,
          });
        } else if (
          result.data.officeId !== officeId ||
          result.data.build !== CATALOG_BUILD
        ) {
          publish({
            ...state,
            status: "incompatible",
            data: null,
            authority: ++authoritySequence,
          });
        } else {
          const authorityChanged =
            state.status !== "fresh" ||
            state.data?.availability !== result.data.availability ||
            state.data?.canControl !== result.data.canControl ||
            JSON.stringify(state.data?.catalog) !==
              JSON.stringify(result.data.catalog);
          publish({
            status: "fresh",
            data: mergeSnapshot(state.data, result.data),
            receivedAt: performance.now(),
            authority: authorityChanged ? ++authoritySequence : state.authority,
          });
        }
      } catch {
        if (owner === generation) publish({ ...state, status: "stale" });
      } finally {
        clearTimeout(timeout!);
        gate.end(token);
        if (owner === generation) {
          pending = null;
          abort = null;
          activeToken = null;
        }
      }
      return state;
    })();
    return pending;
  }
  const resume = () => {
    if (!document.hidden) void refresh();
  };
  return {
    getSnapshot: () => state,
    isActive: () => listeners.size > 0,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        void refresh();
        interval = setInterval(resume, 5000);
        document.addEventListener("visibilitychange", resume);
        window.addEventListener("focus", resume);
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          generation++;
          abort?.abort();
          abort = null;
          pending = null;
          if (activeToken !== null) gate.end(activeToken);
          activeToken = null;
          clearInterval(interval);
          document.removeEventListener("visibilitychange", resume);
          window.removeEventListener("focus", resume);
          state = { ...EMPTY_FEED, authority: ++authoritySequence };
        }
      };
    },
    refresh,
    adopt(result: RoomExtensionsSnapshot, authority: number) {
      if (
        authority !== state.authority ||
        state.status !== "fresh" ||
        !state.data ||
        result.officeId !== officeId
      )
        return;
      const data = mergeSnapshot(state.data, {
        ...result,
        canControl: state.data.canControl,
        availability: state.data.availability,
        catalog: state.data.catalog,
      });
      publish({ ...state, data, receivedAt: performance.now() });
      void refresh();
    },
    async reconcile() {
      const owner = generation;
      // A pre-write poll is not evidence about an unknown write outcome.
      if (pending) await pending;
      for (let i = 0; i < 3; i++) {
        if (owner !== generation) return state;
        const current = await refresh();
        if (current.status === "fresh" || current.status === "denied")
          return current;
        if (i < 2) await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      return state;
    },
  };
}
export type RoomFeed = ReturnType<typeof createRoomFeed>;
/** Mutation timeout abandons UI waiting, never claims to cancel server work. */
export async function mutationDeadline<T>(
  operation: Promise<T>,
  ms = 30_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("unknown_outcome")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

/** Stable lightweight handles look up the one live coordinator at call time. */
export function createRoomFeedRegistry(factory = createRoomFeed) {
  const active = new Map<string, RoomFeed>();
  return {
    size: () => active.size,
    handle(officeId: string): RoomFeed {
      return {
        getSnapshot: () => active.get(officeId)?.getSnapshot() ?? EMPTY_FEED,
        isActive: () => active.get(officeId)?.isActive() ?? false,
        subscribe(listener) {
          let feed = active.get(officeId);
          if (!feed) {
            feed = factory(officeId);
            active.set(officeId, feed);
          }
          const current = feed;
          const unsubscribe = current.subscribe(listener);
          return () => {
            unsubscribe();
            if (!current.isActive() && active.get(officeId) === current)
              active.delete(officeId);
          };
        },
        refresh: () =>
          active.get(officeId)?.refresh() ?? Promise.resolve(EMPTY_FEED),
        reconcile: () =>
          active.get(officeId)?.reconcile() ?? Promise.resolve(EMPTY_FEED),
        adopt: (snapshot, authority) =>
          active.get(officeId)?.adopt(snapshot, authority),
      };
    },
  };
}
