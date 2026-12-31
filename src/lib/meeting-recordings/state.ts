import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { rostersByWorkspace, workspaceAccess } from "@/lib/access";
import { db } from "@/lib/db";
import { meetingRecordingParticipants, meetingRecordings, users, workspaces } from "@/lib/db/schema";
import { RECORDING_MAX_MS, RECORDING_RETENTION_MS } from "./config";

const ACTIVE = ["queued", "recording", "stopping", "processing"] as const;
const START_TIMEOUT = 25_000;
const CAPTURE_LEASE = 12_000;
const PROCESS_LEASE = 3 * 60_000; // The recorder renews this every 30s during transcription.
export type Recording = typeof meetingRecordings.$inferSelect;

function active() {
  return inArray(meetingRecordings.state, ACTIVE);
}

// Once the audio has committed, a lost worker only costs us the transcript.
const onFailure = sql`case when ${meetingRecordings.durationMs} is null then 'failed' else 'ready' end`;

export function reapMeetingRecordings(now = Date.now()) {
  db.transaction((tx) => {
    tx.delete(meetingRecordings).where(lte(meetingRecordings.expiresAt, now)).run();
    tx.update(meetingRecordings).set({ state: onFailure, deadline: null, lease: null })
      .where(and(active(), lte(meetingRecordings.deadline, now))).run();
  });
}

export function startMeetingRecording(input: Pick<Recording, "officeId" | "workspaceId" | "roomSid" | "starterId" | "title">, now = Date.now()) {
  reapMeetingRecordings(now);
  return db.insert(meetingRecordings).values({
    ...input, id: nanoid(), state: "queued", deadline: now + START_TIMEOUT,
    createdAt: now, expiresAt: now + RECORDING_RETENTION_MS,
  }).onConflictDoNothing().returning({ id: meetingRecordings.id }).get();
}

export function officeRecording(officeId: string, roomSid?: string) {
  return db.select({
    id: meetingRecordings.id, state: meetingRecordings.state, deadline: meetingRecordings.deadline,
    starterId: meetingRecordings.starterId, roomSid: meetingRecordings.roomSid, durationMs: meetingRecordings.durationMs,
  }).from(meetingRecordings).where(and(
    eq(meetingRecordings.officeId, officeId),
    roomSid === undefined ? undefined : eq(meetingRecordings.roomSid, roomSid),
    gt(meetingRecordings.expiresAt, Date.now()),
  )).orderBy(desc(active()), desc(meetingRecordings.createdAt), desc(meetingRecordings.id)).limit(1).get();
}

export function attendedRecording(recordingId: string, userId: string) {
  return db.select({ name: meetingRecordingParticipants.name }).from(meetingRecordingParticipants).where(and(
    eq(meetingRecordingParticipants.recordingId, recordingId),
    eq(meetingRecordingParticipants.userId, userId),
  )).get();
}

export function visibleRecording(id: string, userId: string, workspaceId?: string) {
  const recording = db.select().from(meetingRecordings).where(readyFor(id, userId, workspaceId)).get();
  if (!recording) return null;
  const { can } = workspaceAccess(db, userId, recording.workspaceId);
  return can.read ? { ...recording, canManage: can.admin || recording.starterId === userId } : null;
}

export function canPlayRecording(id: string, userId: string) {
  const recording = db.select({ workspaceId: meetingRecordings.workspaceId }).from(meetingRecordings)
    .where(readyFor(id, userId)).get();
  return Boolean(recording && workspaceAccess(db, userId, recording.workspaceId).can.read);
}

function readyFor(id: string, userId: string, workspaceId?: string) {
  return and(
    eq(meetingRecordings.id, id),
    or(eq(meetingRecordings.state, "ready"),
      and(eq(meetingRecordings.state, "processing"), isNotNull(meetingRecordings.durationMs))),
    workspaceId ? eq(meetingRecordings.workspaceId, workspaceId) : undefined,
    gt(meetingRecordings.expiresAt, Date.now()), attendanceFor(userId),
  );
}

function attendanceFor(userId: string) {
  return sql`exists (select 1 from ${meetingRecordingParticipants}
    where ${meetingRecordingParticipants.recordingId} = ${meetingRecordings.id} and ${meetingRecordingParticipants.userId} = ${userId})`;
}

// Both reads and changes also require current workspace access.
export function inRecordingHistory(workspaceId: string, userId: string) {
  return and(
    eq(meetingRecordings.workspaceId, workspaceId), gt(meetingRecordings.expiresAt, Date.now()),
    inArray(meetingRecordings.state, ["stopping", "processing", "ready", "failed", "no_audio"]),
    // A cancelled start can have no roster at all. Let its starter see why there is no file.
    or(attendanceFor(userId), and(eq(meetingRecordings.starterId, userId), inArray(meetingRecordings.state, ["failed", "no_audio"]))),
  );
}

export function visibleMeetingRecordings(workspaceId: string, userId: string) {
  const { can } = workspaceAccess(db, userId, workspaceId);
  if (!can.read) return [];
  return db.select({
    id: meetingRecordings.id, title: meetingRecordings.title, createdAt: meetingRecordings.createdAt,
    state: meetingRecordings.state, durationMs: meetingRecordings.durationMs, starterId: meetingRecordings.starterId,
  }).from(meetingRecordings).where(inRecordingHistory(workspaceId, userId))
    .orderBy(desc(meetingRecordings.createdAt)).limit(100).all()
    .map(({ starterId, ...row }) => ({ ...row, canManage: can.admin || starterId === userId }));
}

function workspaceCallsOpen(workspaceId: string) {
  return Boolean(db.select({ id: workspaces.id }).from(workspaces).where(and(
    eq(workspaces.id, workspaceId), isNull(workspaces.roomsClosedAt), isNull(workspaces.suspendedAt),
  )).get());
}

export function claimRecording(workspaceId: string, now = Date.now()) {
  const queued = db.select({ id: meetingRecordings.id }).from(meetingRecordings).where(and(
    eq(meetingRecordings.workspaceId, workspaceId), eq(meetingRecordings.state, "queued"), gt(meetingRecordings.deadline, now),
  )).get();
  if (!queued) return undefined;
  if (!workspaceCallsOpen(workspaceId)) return undefined;
  return db.update(meetingRecordings).set({
    state: "recording", lease: nanoid(), deadline: now + CAPTURE_LEASE,
  }).where(and(eq(meetingRecordings.id, queued.id), eq(meetingRecordings.state, "queued"), gt(meetingRecordings.deadline, now)))
    .returning().get();
}

export function leasedRecording(id: string, lease: string, workspaceId: string, now = Date.now()) {
  return db.select().from(meetingRecordings).where(and(
    eq(meetingRecordings.id, id), eq(meetingRecordings.lease, lease),
    eq(meetingRecordings.workspaceId, workspaceId), gt(meetingRecordings.deadline, now), active(),
  )).get();
}

export function recordingParticipants(id: string) {
  return db.select().from(meetingRecordingParticipants).where(eq(meetingRecordingParticipants.recordingId, id)).all();
}

export function recordingCanCapture(recording: Recording, now = Date.now()) {
  return recording.state === "recording" && recording.createdAt + RECORDING_MAX_MS > now
    && workspaceCallsOpen(recording.workspaceId);
}

export function recordingPermission(recording: Recording, present: { sid: string; identity: string }[], now = Date.now()) {
  if (!recordingCanCapture(recording, now)) return { stop: true, participants: [] };
  db.update(meetingRecordings).set({ deadline: now + CAPTURE_LEASE })
    .where(and(eq(meetingRecordings.id, recording.id), eq(meetingRecordings.state, "recording"))).run();
  const callers = rostersByWorkspace(db, [recording.workspaceId]).get(recording.workspaceId)?.callers;
  const admitted = present.filter(({ sid, identity }) => sid && callers?.has(identity));
  if (!admitted.length) return { stop: false, participants: [] };
  const names = new Map(db.select({ id: users.id, name: users.name }).from(users)
    .where(inArray(users.id, admitted.map(({ identity }) => identity))).all().map(({ id, name }) => [id, name]));
  const participants = admitted.flatMap(({ sid, identity }) => {
    const name = names.get(identity);
    return name === undefined ? [] : [{ recordingId: recording.id, participantSid: sid, userId: identity, name }];
  });
  db.transaction((tx) => {
    for (const participant of participants) tx.insert(meetingRecordingParticipants).values(participant).onConflictDoNothing().run();
  });
  return { stop: false, participants: participants.map(({ participantSid, name }) => ({ participantSid, name })) };
}

export function renewRecordingProcessing(recording: Recording, now = Date.now()) {
  if (!recording.lease) return false;
  if (!workspaceCallsOpen(recording.workspaceId)) return false;
  return db.update(meetingRecordings).set({ state: "processing", deadline: now + PROCESS_LEASE })
    .where(and(
      eq(meetingRecordings.id, recording.id), eq(meetingRecordings.lease, recording.lease),
      gt(meetingRecordings.deadline, now), inArray(meetingRecordings.state, ["recording", "stopping", "processing"]),
    )).run().changes > 0;
}

export function failMeetingRecording(recording: Recording, noAudio = false) {
  db.update(meetingRecordings).set({
    state: noAudio && recording.durationMs === null ? "no_audio" : onFailure, lease: null, deadline: null,
  })
    .where(and(eq(meetingRecordings.id, recording.id), eq(meetingRecordings.lease, recording.lease!), active())).run();
}

export function startRecordingCleanup() {
  // Reap even with capture disabled so existing files honor their retention.
  const singleton = globalThis as typeof globalThis & { meetingCleanup?: ReturnType<typeof setInterval> };
  if (singleton.meetingCleanup) return;
  const run = () => {
    try { reapMeetingRecordings(); } catch { console.error("meeting recordings: cleanup failed"); }
  };
  run();
  singleton.meetingCleanup = setInterval(run, 30_000);
  singleton.meetingCleanup.unref();
}
