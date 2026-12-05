import { eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { offices, workspaces } from "@/lib/db/schema";
import { rostersByWorkspace } from "@/lib/access";
import { createRoomService } from "@/lib/livekit/eviction";
import { getLiveKitServerConfig } from "@/lib/livekit/server";
import { OFFICE_ROOM_PREFIX, userIdFromIdentity } from "./index";
import { roomOperation } from "./room-operations";

type Snapshot = { at: number; failed: boolean; users: Set<string>; workspaces: Map<string, Set<string>> };
type Cache = { value?: Snapshot; pending?: Promise<Snapshot>; observed: Map<string, number> };
const CACHE = Symbol.for("huddlecafe.call-capacity");
type Holder = { [CACHE]?: Cache };
const cache = (): Cache => (globalThis as Holder)[CACHE] ??= { observed: new Map<string, number>() };
const WINDOW_MS = 5000;

/** Only authorized, unredacted provider observations are allowed into this hint. */
export function observeActiveCallers(userIds: Iterable<string>, now = Date.now()): void {
  const state = cache();
  for (const [id, at] of state.observed) if (at <= now - WINDOW_MS) state.observed.delete(id);
  for (const id of userIds) state.observed.set(id, now);
}

async function scan(now: number): Promise<Snapshot> {
  const snapshot: Snapshot = { at: now, failed: false, users: new Set(), workspaces: new Map() };
  try {
    const config = getLiveKitServerConfig(); if (!config) throw new Error("NOT_CONFIGURED");
    const service = createRoomService(config);
    const live = await roomOperation(() => service.listRooms());
    const ids = [...new Set(live.filter((room) => room.name.startsWith(OFFICE_ROOM_PREFIX)).map((room) => room.name.slice(OFFICE_ROOM_PREFIX.length)))];
    for (let offset = 0; offset < ids.length; offset += 50) {
      const rows = db.select({ id: offices.id, workspaceId: offices.workspaceId }).from(offices).where(inArray(offices.id, ids.slice(offset, offset + 50))).all();
      const listed = await Promise.all(rows.map(async (row) => ({ ...row, participants: await roomOperation(() => service.listParticipants(`${OFFICE_ROOM_PREFIX}${row.id}`)).catch((error: unknown) => {
        if ((error as { status?: number })?.status === 404 || (error as { code?: string })?.code === "not_found") return [];
        throw error;
      }) })));
      const rosters = rostersByWorkspace(db, [...new Set(rows.map((row) => row.workspaceId))]);
      for (const row of listed) {
        let callers = snapshot.workspaces.get(row.workspaceId);
        if (!callers) snapshot.workspaces.set(row.workspaceId, callers = new Set());
        for (const participant of row.participants) {
          const id = userIdFromIdentity(participant.identity);
          if (rosters.get(row.workspaceId)?.callers.has(id)) { snapshot.users.add(id); callers.add(id); }
        }
      }
    }
  } catch {
    snapshot.failed = true; snapshot.users.clear(); snapshot.workspaces.clear();
    console.error(JSON.stringify({ service: "call_capacity", outcome: "provider_unavailable_admitted" }));
  }
  return snapshot;
}

async function snapshot(now: number, force = false): Promise<{ value: Snapshot; cached: boolean }> {
  const state = cache();
  if (state.pending) return { value: await state.pending, cached: false };
  if (state.value && now - state.value.at < WINDOW_MS && (!force || state.value.failed)) return { value: state.value, cached: true };
  const pending = scan(now); state.pending = pending;
  try { const value = await pending; state.value = value; return { value, cached: false }; }
  finally { if (state.pending === pending) state.pending = undefined; }
}

export async function checkCallCapacity(userId: string, roomName: string, now = Date.now()): Promise<{ allowed: true } | { allowed: false; retryAfter: number }> {
  if (!roomName.startsWith(OFFICE_ROOM_PREFIX)) return { allowed: true };
  const office = db.select({ workspaceId: offices.workspaceId }).from(offices).where(eq(offices.id, roomName.slice(OFFICE_ROOM_PREFIX.length))).get();
  if (!office) return { allowed: true };
  const workspace = db.select({ limit: workspaces.maxParticipants }).from(workspaces).where(eq(workspaces.id, office.workspaceId)).get();
  const raw = process.env.MAX_CONCURRENT_PARTICIPANTS;
  const installLimit = raw && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
  if (!installLimit && !workspace?.limit) return { allowed: true };
  const observed = cache().observed.get(userId);
  if (observed !== undefined && now - observed < WINDOW_MS) return { allowed: true };
  let current = await snapshot(now);
  if (current.value.failed || current.value.users.has(userId)) return { allowed: true };
  const full = (value: Snapshot) => Boolean((installLimit && value.users.size >= installLimit) || (workspace?.limit && (value.workspaces.get(office.workspaceId)?.size ?? 0) >= workspace.limit));
  if (!full(current.value)) return { allowed: true };
  // Absence in an older map is not proof a reconnect is new. Before denial,
  // get current complete provider evidence; concurrent joins share that scan.
  if (current.cached) current = await snapshot(now, true);
  if (current.value.failed || current.value.users.has(userId) || !full(current.value)) return { allowed: true };
  return { allowed: false, retryAfter: 5 };
}
