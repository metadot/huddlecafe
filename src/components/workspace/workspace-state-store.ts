"use client";

import { createContext, useContext, useSyncExternalStore } from "react";
import type { MemberWorkspaceState } from "@/lib/workspace-state-types";

export const InitialWorkspaceState = createContext<MemberWorkspaceState | null>(null);
const listeners = new Set<() => void>();
const values = new Map<string, MemberWorkspaceState>();
const unavailable = new Set<string>();
const authority = new Map<string, number>();
let reader: string | null = null, epoch = 0, serial = 0;
export type WorkspaceRead = { reader: string | null; epoch: number; version: number };
const emit = () => { for (const listener of listeners) listener(); };
export function subscribeWorkspaceStates(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function setWorkspaceStateReader(userId: string | null) {
  if (reader === userId) return;
  reader = userId; epoch++; values.clear(); unavailable.clear(); authority.clear(); emit();
}
export function beginWorkspaceStateRead(ids: string[] = []): WorkspaceRead {
  const read = { reader, epoch, version: ++serial };
  for (const id of ids) authority.set(id, read.version);
  return read;
}
export const workspaceStateReadCurrent = (read: WorkspaceRead) => read.reader === reader && read.epoch === epoch;
const current = (read: WorkspaceRead, id: string) => read.reader === reader && read.epoch === epoch && read.version >= (authority.get(id) ?? 0);
export function publishWorkspaceState(state: MemberWorkspaceState, read: WorkspaceRead): boolean {
  if (state.readerId !== reader || !current(read, state.id)) return false;
  authority.set(state.id, read.version); unavailable.delete(state.id); values.set(state.id, state); emit(); return true;
}
export function publishWorkspaceUnavailable(id: string, read: WorkspaceRead) {
  if (!current(read, id)) return;
  authority.set(id, read.version); values.delete(id); unavailable.add(id); emit();
}
export const workspaceState = (id: string) => values.get(id) ?? null;
export const workspaceUnavailable = (id: string) => unavailable.has(id);
export function useWorkspaceUnavailable(id: string | null | undefined): boolean {
  return useSyncExternalStore(subscribeWorkspaceStates, () => id ? workspaceUnavailable(id) : false, () => false);
}
const empty = () => null;
export function useWorkspaceState(id: string | null | undefined): MemberWorkspaceState | null {
  const initial = useContext(InitialWorkspaceState);
  const value = useSyncExternalStore(subscribeWorkspaceStates, () => id ? workspaceState(id) : null, empty);
  return value ?? (initial?.id === id ? initial : null);
}

const pending = new Map<string, { epoch: number; version: number; promise: Promise<MemberWorkspaceState | null> }>();
/** No new periodic poll: mount/focus/manual recovery and existing room reads drive state. */
export function refreshWorkspaceState(id: string, options: { fresh?: boolean } = {}): Promise<MemberWorkspaceState | null> {
  const active = pending.get(id); if (!options.fresh && active?.epoch === epoch) return active.promise;
  const read = beginWorkspaceStateRead([id]);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  const promise = (async () => {
    try {
      const response = await fetch(`/api/workspaces/${encodeURIComponent(id)}/state`, { cache: "no-store", signal: controller.signal });
      if ([401, 404].includes(response.status)) { publishWorkspaceUnavailable(id, read); return null; }
      if (!response.ok) return null;
      const body = await response.json();
      const state = body.state as MemberWorkspaceState;
      if (!state || state.id !== id || state.readerId !== read.reader) { publishWorkspaceUnavailable(id, read); return null; }
      if (publishWorkspaceState(state, read)) return state;
      // A newer room poll may have won while this GET was pending. Its
      // authority is the answer; callers must not mistake supersession for
      // loss of membership or leave a disconnect labelled as removal.
      return workspaceStateReadCurrent(read) ? workspaceState(id) : null;
    } catch { return null; }
    finally { clearTimeout(timeout); if (pending.get(id)?.version === read.version) pending.delete(id); }
  })();
  pending.set(id, { epoch, version: read.version, promise }); return promise;
}
