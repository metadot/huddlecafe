import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as livekit from "livekit-server-sdk";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { loader } from "./support/source-loader.mjs";

const SECRET = "synthetic-worker-secret-for-this-test-fixture";
const officePath = "src/app/api/offices/[officeId]/recording/route.ts";
const workerPath = "src/app/api/meeting-recordings/worker/route.ts";
const audioPath = "src/app/api/meeting-recordings/[id]/audio/route.ts";

function fixture(t) {
  const schema = loader({})("src/lib/db/schema.ts");
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  applyMigrations(sqlite, path.resolve("drizzle"));
  const db = drizzle(sqlite, { schema });
  t.after(() => sqlite.close());
  for (const id of ["host", "guest", "member"]) {
    db.insert(schema.users).values({ id, email: `${id}@example.com`, name: id }).run();
  }
  db.insert(schema.workspaces).values({ id: "workspace", name: "Test", slug: "test", inviteCode: "test", ownerId: "host" }).run();
  db.insert(schema.workspaceMembers).values([
    { workspaceId: "workspace", userId: "host", role: "owner" },
    { workspaceId: "workspace", userId: "guest", role: "user" },
    { workspaceId: "workspace", userId: "member", role: "user" },
  ]).run();
  db.insert(schema.offices).values([
    { id: "room", workspaceId: "workspace", name: "Common Room" },
    { id: "other", workspaceId: "workspace", name: "Other Room" },
  ]).run();

  const old = { scope: process.env.MEETING_RECORDING_WORKSPACE_ID, key: process.env.MEETING_RECORDING_WORKER_SECRET };
  process.env.MEETING_RECORDING_WORKSPACE_ID = "workspace";
  process.env.MEETING_RECORDING_WORKER_SECRET = SECRET;
  t.after(() => {
    if (old.scope === undefined) delete process.env.MEETING_RECORDING_WORKSPACE_ID;
    else process.env.MEETING_RECORDING_WORKSPACE_ID = old.scope;
    if (old.key === undefined) delete process.env.MEETING_RECORDING_WORKER_SECRET;
    else process.env.MEETING_RECORDING_WORKER_SECRET = old.key;
  });

  let actor = "host";
  let roomSid = "RM_first";
  const sessions = new Map([["host", "PA_host"], ["guest", "PA_guest"], ["member", "PA_member"]]);
  const present = new Set(["host"]);
  const reads = { rooms: 0, participants: 0 };
  let connected = true;
  const load = loader({
    "@/lib/db": { db },
    "next/cache": { revalidatePath() {} },
    "@/lib/db/schema": schema,
    "@/lib/auth": { getCurrentUser: async () => actor && { id: actor, name: actor } },
    "@/lib/livekit/server": { getLiveKitServerConfig: () => ({ host: "http://local", apiKey: "test-key", apiSecret: SECRET }) },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async getParticipant(room, user) { return { sid: sessions.get(user), state: connected
          ? livekit.ParticipantInfo_State.ACTIVE : livekit.ParticipantInfo_State.DISCONNECTED }; }
        async listRooms() { reads.rooms++; return [{ sid: roomSid }]; }
        async listParticipants() {
          reads.participants++;
          return [...present].map((identity) => ({
            identity, sid: sessions.get(identity), state: livekit.ParticipantInfo_State.ACTIVE,
          }));
        }
        async sendData() {}
      },
    },
  });
  const browser = load(officePath);
  const worker = load(workerPath);
  const audio = load(audioPath);
  const state = load("src/lib/meeting-recordings/state.ts");

  const send = (action, sid, id, officeId = "room", title) => browser.POST(jsonRequest({ action, sid, id, title }), {
    params: Promise.resolve({ officeId }),
  });
  const workerCall = (action, keys = {}, secret = SECRET) => worker.POST(jsonRequest({ action, ...keys }, secret));
  const listen = (id, range) => audio.GET(new Request("http://local/recording", {
    headers: range ? { Range: range } : {},
  }), { params: Promise.resolve({ id }) });
  async function save(keys, captured, recap, phase) {
    const form = new FormData();
    form.set("metadata", JSON.stringify({
      ...keys, captured, durationMs: 3000, recap, phase,
      transcript: phase === "audio" ? null : [{ id: "S1", speakerSid: captured[0], startMs: 120, endMs: 1500, text: "Meet at noon." }],
    }));
    if (phase !== "transcript") form.set("audio", new Blob([Buffer.from("0000ftyp012345678abcdef")], { type: "audio/mp4" }), "meeting.m4a");
    return worker.POST(new Request("http://local/worker", { method: "POST", headers: { Authorization: `Bearer ${SECRET}` }, body: form }));
  }
  const manage = () => load("src/actions/meeting-recordings.ts");
  const status = (sid) => browser.GET(new Request(`http://local/status?sid=${sid}`), {
    params: Promise.resolve({ officeId: "room" }),
  });
  return { db, sqlite, schema, manage, send, workerCall, listen, save, state, present, reads, status, disconnect: () => { connected = false; }, actor: (id) => { actor = id; }, room: (id) => { roomSid = id; } };
}

function jsonRequest(body, secret) {
  const headers = { "Content-Type": "application/json" };
  if (secret) headers.Authorization = `Bearer ${secret}`;
  return new Request("http://local/request", { method: "POST", headers, body: JSON.stringify(body) });
}

test("recording includes current and late participants automatically and keeps playback private", async (t) => {
  const f = fixture(t);
  assert.equal((await f.send("start", "PA_wrong")).status, 404);
  f.actor("guest");
  assert.equal((await f.send("start", "PA_guest")).status, 404);
  f.actor("host");
  const started = await f.send("start", "PA_host");
  assert.equal(started.status, 201);
  const { id } = await started.json();
  assert.equal((await f.send("consent", "PA_host", id)).status, 400);
  assert.equal((await f.send("start", "PA_host", undefined, "other")).status, 409);
  assert.equal((await f.workerCall("claim", {}, "wrong")).status, 404);
  const { recording } = await (await f.workerCall("claim")).json();
  const keys = { id, lease: recording.lease };
  assert.equal((await (await f.workerCall("claim")).json()).recording, null);
  assert.equal((await f.workerCall("poll", { id, lease: "wrong" })).status, 409);
  assert.deepEqual((await (await f.workerCall("poll", keys)).json()).participants, [{ participantSid: "PA_host", name: "host" }]);
  f.actor("guest");
  f.present.add("guest");
  f.room("RM_new");
  assert.deepEqual((await (await f.workerCall("poll", keys)).json()), { stop: true, participants: [] },
    "a later call in the same office cannot join the recording");
  f.room("RM_first");
  assert.deepEqual((await (await f.workerCall("poll", keys)).json()).participants, [
    { participantSid: "PA_host", name: "host" }, { participantSid: "PA_guest", name: "guest" },
  ]);
  assert.equal((await f.send("stop", "PA_guest", id)).status, 200);
  assert.equal((await (await f.workerCall("poll", keys)).json()).stop, true);
  assert.equal((await f.workerCall("processing", keys)).status, 200);
  assert.equal((await f.save(keys, ["PA_member"], null)).status, 400, "an absent member cannot be attributed to the recording");
  assert.equal((await f.save(keys, ["PA_host"], { malformed: true })).status, 200, "a failed recap preserves the replay");
  assert.equal((await f.listen(id)).status, 200, "a participant can replay without speaking");
  f.actor("member");
  assert.equal((await f.listen(id)).status, 404);
  f.actor("host");
  const range = await f.listen(id, "bytes=4-7");
  assert.equal(range.status, 206);
  assert.equal(await range.text(), "ftyp");
  assert.equal((await f.listen(id, "bytes=9999-")).status, 416);
  assert.equal(f.state.visibleRecording(id, "host").recap, null);
  assert.equal(f.state.visibleRecording(id, "host").transcript.includes('"speaker":"host"'), true);
  f.db.update(f.schema.workspaces).set({ suspendedAt: new Date() }).where(eq(f.schema.workspaces.id, "workspace")).run();
  assert.equal((await f.listen(id)).status, 404);
});

test("lost leases reclaim the capture slot and expired artifacts cascade", async (t) => {
  const f = fixture(t);
  const { id } = await (await f.send("start", "PA_host")).json();
  const { recording } = await (await f.workerCall("claim")).json();
  await f.workerCall("poll", { id, lease: recording.lease });
  f.state.reapMeetingRecordings(Date.now() + 30_000);
  assert.equal((await f.workerCall("poll", { id, lease: recording.lease })).status, 409);
  assert.equal((await f.send("start", "PA_host")).status, 201);
  f.state.reapMeetingRecordings(Date.now() + 8 * 24 * 60 * 60 * 1000);
  assert.equal(f.db.select().from(f.schema.meetingRecordings).all().length, 0);
  assert.equal(f.db.select().from(f.schema.meetingRecordingParticipants).all().length, 0);
});

test("revocation removes a microphone from the worker's next roster poll", async (t) => {
  const f = fixture(t);
  const { id } = await (await f.send("start", "PA_host")).json();
  const { recording } = await (await f.workerCall("claim")).json();
  f.present.clear();
  f.present.add("guest");
  const keys = { id, lease: recording.lease };
  assert.equal((await (await f.workerCall("poll", keys)).json()).participants.length, 1);
  f.db.delete(f.schema.workspaceMembers).where(and(
    eq(f.schema.workspaceMembers.workspaceId, "workspace"), eq(f.schema.workspaceMembers.userId, "guest"),
  )).run();
  assert.deepEqual((await (await f.workerCall("poll", keys)).json()).participants, []);
  f.actor("guest");
  assert.equal((await f.send("stop", "PA_guest", id)).status, 404);
});

test("concurrent status reads share only the in-flight room lookup and check each caller", async (t) => {
  const f = fixture(t);
  f.present.add("guest");
  const host = f.status("PA_host");
  // Let the first request read its own identity before switching the fixture.
  await Promise.resolve();
  f.actor("guest");
  const [owner, guest, wrong] = await Promise.all([host, f.status("PA_guest"), f.status("PA_host")]);
  assert.deepEqual(await owner.json(), { canStart: true, recording: null });
  assert.deepEqual(await guest.json(), { canStart: false, recording: null });
  assert.equal(wrong.status, 404);
  assert.deepEqual(f.reads, { rooms: 1, participants: 1 });
  f.present.delete("guest");
  assert.equal((await f.status("PA_guest")).status, 404, "a later poll must recheck presence");
  assert.deepEqual(f.reads, { rooms: 2, participants: 2 });
});

test("a disconnected starter cannot start a recording with their last participant SID", async (t) => {
  const f = fixture(t);
  f.disconnect();
  assert.equal((await f.send("start", "PA_host")).status, 404);
  assert.equal(f.state.officeRecording("room"), undefined);
});

test("a maintenance candidate refuses new recordings and worker writes", async (t) => {
  const f = fixture(t);
  const previous = process.env.HUDDLECAFE_CANDIDATE;
  t.after(() => {
    if (previous === undefined) delete process.env.HUDDLECAFE_CANDIDATE;
    else process.env.HUDDLECAFE_CANDIDATE = previous;
  });
  await f.send("start", "PA_host");
  process.env.HUDDLECAFE_CANDIDATE = "1";
  assert.equal((await f.workerCall("claim")).status, 404);
  assert.equal((await f.send("start", "PA_host")).status, 404);
  assert.equal(f.state.officeRecording("room").state, "queued");
});

test("a long transcription can renew its lease but cannot revive an expired job", async (t) => {
  const f = fixture(t);
  const { id } = await (await f.send("start", "PA_host")).json();
  const { recording } = await (await f.workerCall("claim")).json();
  const keys = { id, lease: recording.lease };
  await f.workerCall("poll", keys);
  assert.equal((await f.workerCall("processing", keys)).status, 200);
  const deadline = f.state.officeRecording("room").deadline;
  const job = f.state.leasedRecording(id, keys.lease, "workspace");
  assert.equal(f.state.renewRecordingProcessing(job, deadline - 1), true);
  const extended = f.state.officeRecording("room").deadline;
  assert.ok(extended > deadline);
  assert.equal(f.state.renewRecordingProcessing(job, extended), false);
  assert.equal((await f.save(keys, ["PA_host"], null)).status, 200);
  f.state.reapMeetingRecordings(Date.now() + 8 * 24 * 60 * 60 * 1000);
  assert.equal(f.db.select().from(f.schema.meetingRecordingAudio).all().length, 0);
  assert.equal((await f.listen(id)).status, 404);
});

async function stopAndProcess(f) {
  const { id } = await (await f.send("start", "PA_host")).json();
  const { recording } = await (await f.workerCall("claim")).json();
  const keys = { id, lease: recording.lease };
  await f.workerCall("poll", keys);
  await f.send("stop", "PA_host", id);
  await f.workerCall("processing", keys);
  return keys;
}

test("attendees see progress in history, can listen before transcription, and keep the same audio when it finishes", async (t) => {
  const f = fixture(t);
  const keys = await stopAndProcess(f);
  const { id } = keys;
  const history = (user) => f.state.visibleMeetingRecordings("workspace", user);
  assert.equal(history("host")[0]?.state, "processing");
  assert.equal((await f.listen(id)).status, 404);
  assert.equal((await f.save(keys, ["PA_host"], null, "transcript")).status, 409);
  assert.equal((await f.save(keys, ["PA_host"], null, "audio")).status, 200);
  assert.equal(f.state.visibleRecording(id, "host").state, "processing");
  assert.equal(f.state.visibleRecording(id, "host").durationMs, 3000);
  assert.equal((await f.listen(id)).status, 200);
  assert.equal((await f.send("start", "PA_host")).status, 409, "the worker is still busy");
  assert.equal((await f.save(keys, ["PA_host"], null, "audio")).status, 409);
  f.actor("member");
  assert.equal((await f.listen(id)).status, 404);
  assert.deepEqual(history("member"), []);
  assert.equal((await f.save(keys, ["PA_host"], null, "transcript")).status, 200);
  assert.equal(history("host")[0].state, "ready");
  assert.match(f.state.visibleRecording(id, "host").transcript, /Meet at noon/);
  assert.equal(f.db.select().from(f.schema.meetingRecordingAudio).all().length, 1);
});

test("losing a transcription job keeps the already playable recording", async (t) => {
  const f = fixture(t);
  for (const failure of ["expired", "failed"]) {
    const keys = await stopAndProcess(f);
    assert.equal((await f.save(keys, ["PA_host"], null, "audio")).status, 200);
    if (failure === "expired") f.state.reapMeetingRecordings(Date.now() + 4 * 60_000);
    else await f.workerCall("fail", keys);
    assert.equal((await f.listen(keys.id)).status, 200);
    assert.equal(f.state.visibleRecording(keys.id, "host").state, "ready");
    assert.equal((await f.save(keys, ["PA_host"], null, "transcript")).status, 409);
  }
});

test("an empty recording explains the missing replay only to its participants", async (t) => {
  const f = fixture(t);
  const keys = await stopAndProcess(f);
  assert.equal((await f.workerCall("no_audio", keys)).status, 200);
  assert.equal(f.state.visibleMeetingRecordings("workspace", "host")[0].state, "no_audio");
  assert.deepEqual(f.state.visibleMeetingRecordings("workspace", "member"), []);
  assert.equal((await f.listen(keys.id)).status, 404);
  assert.equal((await f.send("start", "PA_host")).status, 201);
});

test("stopping before the worker joins cancels capture and leaves a clear result for the starter", async (t) => {
  const f = fixture(t);
  const { id } = await (await f.send("start", "PA_host")).json();
  assert.equal((await f.send("stop", "PA_host", id)).status, 200);
  assert.equal(f.state.officeRecording("room")?.state, "no_audio");
  assert.equal(f.state.visibleMeetingRecordings("workspace", "host")[0]?.state, "no_audio");
  assert.equal((await (await f.workerCall("claim")).json()).recording, null);
});

test("meeting names default to the room, support edits before capture, and reject empty or oversized titles", async (t) => {
  const f = fixture(t);
  const start = (title) => f.send("start", "PA_host", undefined, "room", title);
  for (const invalid of ["   ", "a".repeat(121), 4]) assert.equal((await start(invalid)).status, 400);
  const { id } = await (await start("  Planning / Q1  ")).json();
  const title = (id) => f.db.select().from(f.schema.meetingRecordings).where(eq(f.schema.meetingRecordings.id, id)).get().title;
  assert.equal(title(id), "Planning / Q1");
  await f.send("stop", "PA_host", id);
  const second = await (await start()).json();
  assert.equal(title(second.id), "Common Room");
});

test("only the starter or an attending admin can change a recording, and deletion removes the replay and roster", async (t) => {
  const f = fixture(t);
  f.present.add("guest");
  const keys = await stopAndProcess(f);
  await f.save(keys, ["PA_host"], null);
  const { renameMeetingRecording: rename, deleteMeetingRecording: remove } = f.manage();
  const id = keys.id;
  f.actor("guest");
  assert.equal(f.state.visibleMeetingRecordings("workspace", "guest")[0].canManage, false);
  assert.equal((await rename("workspace", id, "Not mine")).success, false);
  assert.equal((await remove("workspace", id)).success, false);
  f.db.update(f.schema.workspaceMembers).set({ role: "admin" }).where(eq(f.schema.workspaceMembers.role, "user")).run();
  f.actor("member");
  assert.equal((await rename("workspace", id, "Missed it")).success, false, "admins who missed the call have no access");
  assert.equal((await remove("workspace", id)).success, false);
  f.actor("guest");
  assert.equal((await rename("other", id, "Wrong workspace")).success, false);
  assert.equal((await rename("workspace", id, "  ")).success, false);
  assert.equal((await rename("workspace", id, "a".repeat(121))).success, false);
  assert.equal((await rename("workspace", id, "  Weekly planning  ")).success, true);
  assert.equal(f.state.visibleRecording(id, "host").title, "Weekly planning");
  assert.equal(f.state.visibleRecording(id, "guest").canManage, true);
  assert.equal((await remove("workspace", id)).success, true);
  assert.equal((await f.listen(id)).status, 404);
  assert.deepEqual(f.state.visibleMeetingRecordings("workspace", "host"), []);
  assert.deepEqual(f.state.recordingParticipants(id), []);
  assert.equal(f.db.select().from(f.schema.meetingRecordingAudio).all().length, 0);
  assert.equal((await remove("workspace", id)).success, false);
});

test("a personal room's tenant can manage their own history but cannot mutate live or expired recordings", async (t) => {
  const f = fixture(t);
  f.db.update(f.schema.offices).set({ ownerId: "guest" }).where(eq(f.schema.offices.id, "room")).run();
  f.actor("guest");
  const { id } = await (await f.send("start", "PA_guest")).json();
  const { renameMeetingRecording: rename, deleteMeetingRecording: remove } = f.manage();
  assert.equal((await remove("workspace", id)).success, false);
  await f.send("stop", "PA_guest", id);
  assert.equal((await rename("workspace", id, "First try")).success, true);
  assert.equal(f.state.visibleMeetingRecordings("workspace", "guest")[0].canManage, true);
  f.db.update(f.schema.meetingRecordings).set({ expiresAt: Date.now() - 1 }).run();
  assert.equal((await rename("workspace", id, "Too late")).success, false);
  assert.equal((await remove("workspace", id)).success, false);
});

test("a late transcript cannot restore a deleted recording", async (t) => {
  const f = fixture(t);
  const keys = await stopAndProcess(f);
  await f.save(keys, ["PA_host"], null, "audio");
  assert.equal((await f.manage().deleteMeetingRecording("workspace", keys.id)).success, true);
  assert.equal((await f.save(keys, ["PA_host"], null, "transcript")).status, 409);
  assert.equal((await f.listen(keys.id)).status, 404);
});
