import { and, eq, inArray } from "drizzle-orm";
import { DataPacket_Kind, ParticipantInfo_State, RoomServiceClient } from "livekit-server-sdk";
import { z } from "zod";
import { officeAccess } from "@/lib/access";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { meetingRecordings } from "@/lib/db/schema";
import { getOfficeRoomName, MEETING_RECORDING_TOPIC } from "@/lib/livekit";
import { roomOperation } from "@/lib/livekit/room-operations";
import { getLiveKitServerConfig } from "@/lib/livekit/server";
import { meetingRecordingConfig } from "@/lib/meeting-recordings/config";
import { boundedBody } from "@/lib/meeting-recordings/body";
import { attendedRecording, officeRecording, startMeetingRecording } from "@/lib/meeting-recordings/state";
import { meetingTitle } from "@/lib/meeting-recordings/title";
import { officeTitle } from "@/lib/place-words";

type Context = { params: Promise<{ officeId: string }> };
const sid = z.string().regex(/^PA_[a-zA-Z0-9_-]{1,64}$/);
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), sid, title: meetingTitle.optional() }),
  z.object({ action: z.literal("stop"), sid, id: z.string().max(64) }),
]);

const reply = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
const missing = () => reply({ error: "Recording is unavailable." }, 404);

function readRoom(client: RoomServiceClient, room: string) {
  return Promise.all([
    roomOperation(() => client.listParticipants(room)),
    roomOperation(() => client.listRooms([room])),
  ]);
}

// The start/stop notification can wake every participant at once. Share only
// the pending SDK calls, never a caller's permissions or a completed snapshot.
const pendingReads = new Map<string, ReturnType<typeof readRoom>>();

async function statusParticipant(client: RoomServiceClient, room: string, userId: string) {
  let read = pendingReads.get(room);
  if (!read) {
    read = readRoom(client, room).finally(() => pendingReads.delete(room));
    pendingReads.set(room, read);
  }
  const [participants, rooms] = await read;
  return [participants.find((p) => p.identity === userId), rooms] as const;
}

async function admitted(officeId: string, participantSid: string, purpose: "status" | "command") {
  const user = await getCurrentUser();
  const config = meetingRecordingConfig();
  const livekit = getLiveKitServerConfig();
  if (!user || !config || !livekit) return null;
  const office = officeAccess(db, user.id, officeId);
  if (!office?.access.can.call || office.office.workspaceId !== config.workspaceId) return null;
  const room = getOfficeRoomName(officeId);
  const client = new RoomServiceClient(livekit.host, livekit.apiKey, livekit.apiSecret, { requestTimeout: 3 });
  try {
    const [participant, rooms] = purpose === "status" ? await statusParticipant(client, room, user.id) : await Promise.all([
      roomOperation(() => client.getParticipant(room, user.id)),
      roomOperation(() => client.listRooms([room])),
    ]);
    if (participant?.sid !== participantSid || participant.state !== ParticipantInfo_State.ACTIVE || !rooms[0]?.sid) return null;
    const fresh = officeAccess(db, user.id, officeId);
    if (!fresh?.access.can.call) return null;
    const canStart = fresh.access.can.admin || fresh.office.ownerId === user.id;
    return { user, office: fresh.office, tenantName: fresh.tenantName, canStart, roomSid: rooms[0].sid, client, room };
  } catch {
    return null;
  }
}

export async function GET(request: Request, { params }: Context) {
  const participant = sid.safeParse(new URL(request.url).searchParams.get("sid"));
  if (!participant.success) return missing();
  const { officeId } = await params;
  const caller = await admitted(officeId, participant.data, "status");
  if (!caller) return missing();
  const recording = officeRecording(officeId, caller.roomSid);
  if (!recording) return reply({ canStart: caller.canStart, recording: null });
  const expired = recording.deadline !== null && recording.deadline <= Date.now();
  const state = expired ? (recording.durationMs === null ? "failed" : "ready") : recording.state;
  const attended = Boolean(attendedRecording(recording.id, caller.user.id));
  if (state !== "recording" && state !== "queued" && state !== "stopping" && !attended && recording.starterId !== caller.user.id) {
    return reply({ canStart: caller.canStart, recording: null });
  }
  const playable = attended && (state === "ready" || (state === "processing" && recording.durationMs !== null));
  return reply({ canStart: caller.canStart, recording: { id: recording.id, state, playable } });
}

export async function POST(request: Request, { params }: Context) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return missing();
  const body = await boundedBody(request, 4096);
  const parsed = command.safeParse(body ? await new Response(new Uint8Array(body)).json().catch(() => null) : null);
  if (!parsed.success) return reply({ error: "Invalid recording request." }, 400);
  const { officeId } = await params;
  const input = parsed.data;
  const caller = await admitted(officeId, input.sid, "command");
  if (!caller) return missing();
  const recording = officeRecording(officeId, caller.roomSid);
  // The packet only wakes the browser's authenticated read. Polling covers
  // missed packets, including participants who join after recording starts.
  const notify = () => roomOperation(() => caller.client.sendData(
    caller.room, Uint8Array.of(1), DataPacket_Kind.RELIABLE, { topic: MEETING_RECORDING_TOPIC },
  )).catch(() => {});

  if (input.action === "start") {
    if (!caller.canStart) return missing();
    const created = startMeetingRecording({
      officeId, workspaceId: caller.office.workspaceId, starterId: caller.user.id,
      roomSid: caller.roomSid, title: input.title ?? officeTitle({ ...caller.office, ownerName: caller.tenantName }),
    });
    if (!created) return reply({ error: "A meeting is already recording or processing." }, 409);
    void notify();
    return reply(created, 201);
  }

  if (!recording || recording.id !== input.id || recording.deadline === null || recording.deadline <= Date.now() ||
      (recording.state !== "queued" && recording.state !== "recording")) {
    return reply({ error: "This recording has already stopped." }, 409);
  }

  if (recording.state === "queued") {
    db.update(meetingRecordings).set({ state: "no_audio", deadline: null })
      .where(and(eq(meetingRecordings.id, recording.id), eq(meetingRecordings.state, "queued"))).run();
  } else {
    db.update(meetingRecordings).set({ state: "stopping" }).where(and(
      eq(meetingRecordings.id, recording.id), inArray(meetingRecordings.state, ["queued", "recording"]),
    )).run();
  }
  void notify();
  return reply({ ok: true });
}
