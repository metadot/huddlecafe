import { and, eq, gt, isNull } from "drizzle-orm";
import { AccessToken, ParticipantInfo_State, RoomServiceClient } from "livekit-server-sdk";
import { z } from "zod";
import { db } from "@/lib/db";
import { meetingRecordingAudio, meetingRecordings, workspaces } from "@/lib/db/schema";
import { getOfficeRoomName } from "@/lib/livekit";
import { roomOperation } from "@/lib/livekit/room-operations";
import { getLiveKitServerConfig } from "@/lib/livekit/server";
import { boundedBody } from "@/lib/meeting-recordings/body";
import { RECORDING_MAX_MS, RECORDING_MAX_BYTES, meetingWorkerConfig } from "@/lib/meeting-recordings/config";
import { meetingRecap, recordingPayload } from "@/lib/meeting-recordings/payload";
import { renewRecordingProcessing, claimRecording, failMeetingRecording, leasedRecording, recordingCanCapture, recordingParticipants, recordingPermission } from "@/lib/meeting-recordings/state";

const credentials = { id: z.string().max(64), lease: z.string().max(64) };
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("claim") }),
  z.object({ action: z.literal("poll"), ...credentials }),
  z.object({ action: z.literal("processing"), ...credentials }),
  z.object({ action: z.literal("fail"), ...credentials }),
  z.object({ action: z.literal("no_audio"), ...credentials }),
]);
const reply = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const rejected = () => reply({ error: "The recording lease ended." }, 409);

export async function POST(request: Request) {
  const config = meetingWorkerConfig(request);
  if (!config) return new Response(null, { status: 404 });
  const type = request.headers.get("content-type") ?? "";
  if (type.startsWith("multipart/form-data;")) return finish(request, type, config.workspaceId);
  if (type.split(";")[0] !== "application/json") return reply({ error: "Invalid worker request." }, 400);
  const body = await boundedBody(request, 8192);
  const input = command.safeParse(body ? await new Response(new Uint8Array(body)).json().catch(() => null) : null);
  if (!input.success) return reply({ error: "Invalid worker request." }, 400);
  const data = input.data;

  if (data.action === "claim") {
    const liveKit = getLiveKitServerConfig();
    if (!liveKit) return reply({ recording: null });
    const recording = claimRecording(config.workspaceId);
    if (!recording) return reply({ recording: null });
    const room = getOfficeRoomName(recording.officeId);
    const token = new AccessToken(liveKit.apiKey, liveKit.apiSecret, { identity: `recorder-${recording.id}`, ttl: 45 });
    token.addGrant({ roomJoin: true, room, hidden: true, canSubscribe: true, canPublish: false, canPublishData: false });
    return reply({
      recording: {
        id: recording.id, lease: recording.lease, roomSid: recording.roomSid, token: await token.toJwt(),
        maxSeconds: Math.max(1, Math.floor((recording.createdAt + RECORDING_MAX_MS - Date.now()) / 1000)),
      },
    });
  }

  const recording = leasedRecording(data.id, data.lease, config.workspaceId);
  if (!recording) return rejected();
  if (data.action === "poll") {
    const stopped = () => reply({ stop: true, participants: [] });
    if (!recordingCanCapture(recording)) return stopped();
    const liveKit = getLiveKitServerConfig();
    if (!liveKit) return stopped();
    const service = new RoomServiceClient(liveKit.host, liveKit.apiKey, liveKit.apiSecret, { requestTimeout: 3 });
    const room = getOfficeRoomName(recording.officeId);
    try {
      const present = await roomOperation(() => service.listParticipants(room));
      const [current] = await roomOperation(() => service.listRooms([room]));
      if (current?.sid !== recording.roomSid) return stopped();
      const fresh = leasedRecording(data.id, data.lease, config.workspaceId);
      if (!fresh) return rejected();
      return reply(recordingPermission(fresh, present.filter((p) => p.state === ParticipantInfo_State.ACTIVE && !p.permission?.hidden)));
    } catch {
      return reply({ error: "Could not verify the recording room." }, 503);
    }
  }
  if (data.action === "processing") return renewRecordingProcessing(recording) ? reply({ ok: true }) : rejected();
  failMeetingRecording(recording, data.action === "no_audio");
  return reply({ ok: true });
}

async function finish(request: Request, type: string, workspaceId: string) {
  const body = await boundedBody(request, RECORDING_MAX_BYTES + 2 * 1024 * 1024);
  if (!body) return reply({ error: "Recording upload is too large." }, 413);
  const form = await new Response(new Uint8Array(body), { headers: { "Content-Type": type } }).formData().catch(() => null);
  const file = form?.get("audio");
  const meta = form?.get("metadata");
  if (typeof meta !== "string" || meta.length > 2 * 1024 * 1024) return invalidOutput();
  const input = recordingPayload.safeParse(await new Response(meta).json().catch(() => null));
  if (!input.success) return invalidOutput();
  const payload = input.data;
  let audio: Buffer | null = null;
  if (payload.phase === "transcript") {
    if (file) return invalidOutput();
  } else {
    if (!file || typeof file === "string" || file.size > RECORDING_MAX_BYTES) return invalidOutput();
    audio = Buffer.from(await file.arrayBuffer());
    if (audio.length < 16 || audio.toString("ascii", 4, 8) !== "ftyp") return invalidOutput();
  }

  // Recheck after the upload. A transcript must match the committed audio,
  // and a retry cannot overwrite that audio while someone is listening.
  const recording = leasedRecording(payload.id, payload.lease, workspaceId);
  if (recording?.state !== "processing") return rejected();
  if (payload.phase === "transcript" ? recording.durationMs !== payload.durationMs : recording.durationMs !== null) return rejected();
  const speakers = new Map(recordingParticipants(recording.id).map(({ participantSid, name }) => [participantSid, name]));
  const captured = new Set(payload.captured);
  if (payload.captured.some((sid) => !speakers.has(sid))) return invalidOutput();
  const lines = payload.transcript?.map(({ speakerSid, ...segment }) => ({
    ...segment, speaker: captured.has(speakerSid) ? speakers.get(speakerSid) : undefined,
  }));
  const ids = new Set(lines?.map((line) => line.id));
  if (lines && (ids.size !== lines.length || lines.some((line) => !line.speaker || line.endMs < line.startMs || line.endMs > payload.durationMs))) {
    return invalidOutput();
  }
  const recap = meetingRecap.safeParse(payload.recap).data;
  const validRecap = recap && [...recap.decisions, ...recap.action_items].every((item) => item.evidence.every((id) => ids.has(id))) ? recap : null;
  const saved = db.transaction((tx) => {
    const workspace = tx.select({ id: workspaces.id }).from(workspaces).where(and(
      eq(workspaces.id, workspaceId), isNull(workspaces.suspendedAt), isNull(workspaces.roomsClosedAt),
    )).get();
    if (!workspace) return false;
    const updated = tx.update(meetingRecordings).set(payload.phase === "audio" ? {
      durationMs: payload.durationMs,
    } : {
      state: "ready", durationMs: payload.durationMs, transcript: lines ? JSON.stringify(lines) : null,
      recap: validRecap ? JSON.stringify(validRecap) : null, lease: null, deadline: null,
    }).where(and(
      eq(meetingRecordings.id, recording.id), eq(meetingRecordings.lease, payload.lease),
      eq(meetingRecordings.state, "processing"), gt(meetingRecordings.deadline, Date.now()),
    )).run();
    if (!updated.changes) return false;
    if (audio) tx.insert(meetingRecordingAudio).values({ recordingId: recording.id, audio }).run();
    return true;
  });
  return saved ? reply({ ok: true }) : rejected();
}

function invalidOutput() {
  return reply({ error: "Invalid recording output." }, 400);
}
