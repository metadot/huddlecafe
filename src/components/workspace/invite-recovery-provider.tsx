"use client";

import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { InviteResult } from "@/actions/invites";

type Request = { id: string; payload: string };
type Entry = { request: Request | null; starting: boolean; result?: InviteResult["data"] };

/** Session-owned memory: no module registry or browser storage containing addresses. */
export function createInviteRecoveryStore() {
  const entries = new Map<string, Entry>();
  let active = true;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  return {
    activate() { active = true; return () => { active = false; entries.clear(); }; },
    get: (workspaceId: string) => entries.get(workspaceId) ?? null,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    begin(workspaceId: string) {
      const entry = entries.get(workspaceId);
      if (!active || entry?.starting || (entry?.request && !entry.result)) return false;
      entries.set(workspaceId, { request: null, starting: true }); notify(); return true;
    },
    endStart(workspaceId: string) { if (entries.get(workspaceId)?.starting) { entries.delete(workspaceId); notify(); } },
    remember(workspaceId: string, request: Request) { if (!active) return false; entries.set(workspaceId, { request, starting: false }); notify(); return true; },
    settle(workspaceId: string, id: string, result: InviteResult["data"]) {
      const entry = entries.get(workspaceId);
      if (entry?.request?.id === id) { entries.set(workspaceId, { request: entry.request, starting: false, result }); notify(); }
    },
    forget(workspaceId: string, id: string) { if (entries.get(workspaceId)?.request?.id === id) { entries.delete(workspaceId); notify(); } },
  };
}

const Context = createContext<ReturnType<typeof createInviteRecoveryStore> | null>(null);
export function InviteRecoveryProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createInviteRecoveryStore);
  useLayoutEffect(() => store.activate(), [store]);
  return <Context value={store}>{children}</Context>;
}

export function useInviteRecovery(workspaceId: string) {
  const store = useContext(Context);
  if (!store) throw new Error("Invitations require the signed-in recovery provider.");
  const entry = useSyncExternalStore(store.subscribe, () => store.get(workspaceId), () => null);
  return { entry,
    begin: () => store.begin(workspaceId),
    endStart: () => store.endStart(workspaceId),
    remember: (request: Request) => store.remember(workspaceId, request),
    settle: (id: string, result: InviteResult["data"]) => store.settle(workspaceId, id, result),
    forget: (id: string) => store.forget(workspaceId, id),
  };
}
