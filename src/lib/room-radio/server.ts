import { DataPacket_Kind, ParticipantInfo_State, type ParticipantInfo } from "livekit-server-sdk";
import { z } from "zod";
import { getCurrentSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { officeAccess } from "@/lib/access";
import { getOfficeRoomName } from "@/lib/livekit";
import { createRoomService } from "@/lib/livekit/eviction";
import { roomOperation } from "@/lib/livekit/room-operations";
import { getLiveKitServerConfig } from "@/lib/livekit/server";
import { radioPilotEnabled } from "./config";
import { radioStore } from "./store";
import { isStation, RADIO_TOPIC, type Caller, type Change, type Refusal, type Snapshot, type StationId } from "./catalog";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const callerSchema = z.strictObject({ officeId: id, participantSid: id });
const baseline = { generation: id, expectedRevision: z.int().nonnegative() };
const command = z.discriminatedUnion("type", [
  z.strictObject({ ...baseline, type: z.literal("tune"), stationId: z.custom<StationId>(isStation) }),
  z.strictObject({ ...baseline, type: z.literal("off") }),
]);

function refuse(code: Refusal["code"], retryAfterMs?: number): Refusal {
  return { success: false, code, retryAfterMs };
}

function attempt(key: string, limit: number, windowMs = 60_000) {
  const now = Date.now();
  const { limits } = radioStore();
  if (limits.size >= 4096) {
    for (const [id, times] of limits) if (times.at(-1)! <= now - 60_000) limits.delete(id);
    if (limits.size >= 4096 && !limits.has(key)) return refuse("RADIO_BUSY");
  }
  const recent = (limits.get(key) ?? []).filter((t) => t > now - windowMs);
  if (recent.length >= limit) return refuse("RADIO_RATE_LIMIT", recent[0] + windowMs - now);
  limits.set(key, [...recent, now]);
}

// Only concurrent reads may share proof. A change always checks a fresh roster.
async function roster(room: string, writing: boolean, list: () => Promise<ParticipantInfo[]>) {
  const { lookups } = radioStore();
  let lookup = writing ? undefined : lookups.get(room);
  if (!lookup) {
    lookup = { answer: roomOperation(list, "radio"), readers: 0, started: performance.now() };
    if (!writing) lookups.set(room, lookup);
  }
  if (++lookup.readers > 64) return null;
  try {
    return { people: await lookup.answer, started: lookup.started };
  } finally {
    if (lookups.get(room) === lookup) lookups.delete(room);
  }
}

export async function roomRadio(
  session: Awaited<ReturnType<typeof getCurrentSession>>, caller: Caller, input?: Change,
): Promise<Snapshot | Refusal> {
  if (!radioPilotEnabled()) return refuse("RADIO_DISABLED");
  if (!callerSchema.safeParse(caller).success || (input !== undefined && !command.safeParse(input).success)) {
    return refuse("RADIO_INVALID_COMMAND");
  }
  const { officeId, participantSid } = caller;
  if (!session) return refuse("RADIO_SIGNED_OUT");
  const actor = session.user.id;
  if (!officeAccess(db, actor, officeId)?.access.can.call) return refuse("RADIO_FORBIDDEN");
  const limited = input ? attempt("write:" + actor, 10) : attempt("read:" + actor, 30);
  if (limited) return limited;
  const config = getLiveKitServerConfig();
  if (!config) return refuse("RADIO_BUSY");
  const service = createRoomService(config);
  const room = getOfficeRoomName(officeId);
  let proof;
  try {
    proof = await roster(room, !!input, () => service.listParticipants(room));
  } catch (error) {
    return refuse(error instanceof Error && error.message === "LIVEKIT_OPERATION_TIMEOUT" ? "RADIO_PROOF_TIMEOUT" : "RADIO_BUSY");
  }
  if (!proof) return refuse("RADIO_BUSY");
  if (!proof.people.some((p) => p.identity === actor && p.sid === participantSid && p.state === ParticipantInfo_State.ACTIVE)) {
    return refuse("RADIO_NOT_JOINED");
  }

  const current = await getCurrentSession();
  if (current?.sessionId !== session.sessionId || current.user.id !== actor) return refuse("RADIO_SIGNED_OUT");
  const access = officeAccess(db, actor, officeId);
  if (!access?.access.can.call) return refuse("RADIO_FORBIDDEN");
  if (performance.now() - proof.started > 5000) return refuse("RADIO_PROOF_TIMEOUT");
  const shared = access.office.ownerId === null;
  const canTune = shared || actor === access.office.ownerId;
  if (input && !canTune) return refuse("RADIO_TENANT_ONLY");

  // No await from the final authority check through compare-and-set.
  const { generation, rooms } = radioStore();
  const state = rooms.get(officeId) ?? { stationId: null, revision: 0, lastOffRevision: 0 };
  const snapshot: Snapshot = {
    success: true, generation, canTune, tenant: access.tenantName,
    revision: state.revision, lastOffRevision: state.lastOffRevision, stationId: state.stationId,
  };
  if (!input) return snapshot;
  if (input.generation !== generation) return refuse("RADIO_GENERATION_CHANGED");
  if (input.expectedRevision !== state.revision) return refuse("RADIO_CONFLICT");
  const stationId = input.type === "tune" ? input.stationId : null;
  if (stationId === state.stationId) return snapshot;
  const now = Date.now();
  if (stationId && state.lastTune !== undefined && now < state.lastTune + 5000) {
    return refuse("RADIO_COOLDOWN", state.lastTune + 5000 - now);
  }
  if (shared && !stationId) {
    const repeated = attempt(`off:${officeId}:${actor}`, 1, 30_000);
    if (repeated) return repeated;
  }
  const revision = state.revision + 1;
  const lastOffRevision = stationId ? state.lastOffRevision : revision;
  rooms.set(officeId, { stationId, revision, lastOffRevision, lastTune: stationId ? now : state.lastTune });
  const result = { ...snapshot, stationId, revision, lastOffRevision };
  const hint = new TextEncoder().encode(JSON.stringify({ officeId, revision }));
  try {
    await roomOperation(() => service.sendData(room, hint, DataPacket_Kind.RELIABLE, { topic: RADIO_TOPIC }), "radio");
  } catch {
    result.warning = "RADIO_HINT_FAILED";
  }
  return result;
}
