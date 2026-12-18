import type { ParticipantInfo } from "livekit-server-sdk";
import type { Snapshot } from "./catalog";

type State = Pick<Snapshot, "stationId" | "revision" | "lastOffRevision"> & { lastTune?: number };
type Lookup = { answer: Promise<ParticipantInfo[]>; readers: number; started: number };
const STORE = Symbol.for("huddlecafe.live-radio");
function createStore() {
  return {
    generation: crypto.randomUUID(), rooms: new Map<string, State>(),
    lookups: new Map<string, Lookup>(), limits: new Map<string, number[]>(),
  };
}

// The endpoint, tuning action and door feed share one store across Next.js bundles.
export function radioStore() {
  return (globalThis as { [STORE]?: ReturnType<typeof createStore> })[STORE] ??= createStore();
}

/** Only the on-air flag may leave the call. The door feed scopes office IDs to the workspace. */
export function radioOnAir(officeId: string): boolean {
  return !!radioStore().rooms.get(officeId)?.stationId;
}
