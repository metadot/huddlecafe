import { and, asc, eq, gt, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { offices, pendingDeletedWorkspaceRooms, users } from "@/lib/db/schema";
import { hasAccess } from "@/lib/access";
import { createRoomService, removeParticipantIfPresent } from "./eviction";
import { getLiveKitServerConfig } from "./server";
import { getOfficeRoomName, userIdFromIdentity } from "./index";
import { roomOperation } from "./room-operations";

const missing = (error: unknown) => (error as { status?: number })?.status === 404 || (error as { code?: string })?.code === "not_found";
const logLag = (outcome: string) => console.error(JSON.stringify({ service: "workspace_call_enforcement", outcome }));

/** Retained targets never depend on a membership/user row surviving deletion. */
export async function enforceWorkspaceCalls(workspaceId: string, now = new Date()): Promise<boolean> {
  try {
    const current = db.select({ id: offices.id }).from(offices).where(eq(offices.workspaceId, workspaceId)).all();
    const deleted = db.select().from(pendingDeletedWorkspaceRooms).where(eq(pendingDeletedWorkspaceRooms.workspaceId, workspaceId)).all();
    if (!current.length && !deleted.length) return true;
    const config = getLiveKitServerConfig(); if (!config) { logLag("not_configured"); return false; }
    const service = createRoomService(config);
    const targets = new Map(current.map((row) => [row.id, { id: row.id, deleted: deleted.find((target) => target.officeId === row.id) }]));
    for (const row of deleted) targets.set(row.officeId, { id: row.officeId, deleted: row });
    let ok = true;
    const all = [...targets.values()];
    for (let offset = 0; offset < all.length; offset += 8) {
      await Promise.all(all.slice(offset, offset + 8).map(async (target) => {
        const room = getOfficeRoomName(target.id);
        try {
          let participants: Awaited<ReturnType<typeof service.listParticipants>>;
          try { participants = await roomOperation(() => service.listParticipants(room)); }
          catch (error) { if (!missing(error)) throw error; participants = []; }
          const ids = [...new Set(participants.map((participant) => userIdFromIdentity(participant.identity)))];
          const known = new Set(ids.length ? db.select({ id: users.id }).from(users).where(inArray(users.id, ids)).all().map((row) => row.id) : []);
          if (target.deleted) known.add(target.deleted.deletedOwnerId);
          let failed = false;
          for (const participant of participants) {
            const userId = userIdFromIdentity(participant.identity);
            if (!known.has(userId)) continue;
            await roomOperation(async () => {
              // Re-read after any queue/provider await. A failure is never a denial.
              if (!target.deleted && hasAccess(db, userId, workspaceId, "call")) return;
              await removeParticipantIfPresent(service, room, participant.identity);
            }).catch(() => { failed = true; });
          }
          if (failed) throw new Error("REMOVAL_FAILED");
          if (target.deleted && target.deleted.retainUntil.getTime() <= now.getTime()) {
            db.delete(pendingDeletedWorkspaceRooms).where(and(eq(pendingDeletedWorkspaceRooms.officeId, target.id), eq(pendingDeletedWorkspaceRooms.retainUntil, target.deleted.retainUntil))).run();
          }
        } catch { ok = false; logLag("provider_or_authority_failed"); }
      }));
    }
    return ok;
  } catch { logLag("database_failed"); return false; }
}

const QUEUE = Symbol.for("huddlecafe.workspace-call-effects");
type Effects = { queued: Set<string>; running: Set<string>; again: Set<string>; followUps: Map<string, ReturnType<typeof setTimeout>>; draining: boolean };
type Holder = { [QUEUE]?: Effects };
function state(): Effects { return (globalThis as Holder)[QUEUE] ??= { queued: new Set(), running: new Set(), again: new Set(), followUps: new Map(), draining: false }; }
function enqueue(id: string): boolean {
  const queue = state();
  if (queue.running.has(id)) { queue.again.add(id); return true; }
  if (!queue.queued.has(id) && queue.queued.size + queue.running.size >= 1024) { logLag("queue_overflow_sweep_will_retry"); return false; }
  queue.queued.add(id);
  if (queue.draining) return true;
  queue.draining = true;
  queueMicrotask(() => {
    queue.draining = false;
    while (queue.running.size < 4 && queue.queued.size) {
      const next = queue.queued.values().next().value!; queue.queued.delete(next); queue.running.add(next);
      void enforceWorkspaceCalls(next).catch(() => logLag("worker_failed")).finally(() => {
        queue.running.delete(next);
        if (queue.again.delete(next)) queue.queued.add(next);
        if (queue.queued.size) enqueue(queue.queued.values().next().value!);
      });
    }
  });
  return true;
}

/** Starts after commit and returns immediately; provider latency never holds a write response. */
export function scheduleWorkspaceCallEnforcement(workspaceId: string): void {
  enqueue(workspaceId);
  const queue = state();
  if (queue.followUps.has(workspaceId)) return;
  if (queue.followUps.size >= 1024) { logLag("followup_overflow_sweep_will_retry"); return; }
  const later = setTimeout(() => {
    enqueue(workspaceId);
    const final = setTimeout(() => { queue.followUps.delete(workspaceId); enqueue(workspaceId); }, 50_000);
    final.unref?.(); queue.followUps.set(workspaceId, final);
  }, 10_000);
  later.unref?.(); queue.followUps.set(workspaceId, later);
}

const WORKER = Symbol.for("huddlecafe.deleted-room-worker");
type WorkerHolder = { [WORKER]?: () => void };
export function startDeletedRoomRecovery(): () => void {
  const holder = globalThis as WorkerHolder;
  if (holder[WORKER]) return () => {};
  let cursor: string | null = null;
  const run = () => {
    try {
      const read = () => db.select({ id: pendingDeletedWorkspaceRooms.workspaceId }).from(pendingDeletedWorkspaceRooms)
        .where(cursor ? gt(pendingDeletedWorkspaceRooms.workspaceId, cursor) : undefined)
        .groupBy(pendingDeletedWorkspaceRooms.workspaceId).orderBy(asc(pendingDeletedWorkspaceRooms.workspaceId)).limit(1024).all();
      let rows = read();
      if (!rows.length && cursor) { cursor = null; rows = read(); }
      for (const row of rows) {
        // Resume after the last admitted key, so a persistent outage among
        // the first 1024 targets cannot starve later workspaces forever.
        if (!enqueue(row.id)) break;
        cursor = row.id;
      }
    } catch { logLag("recovery_scan_failed"); }
  };
  const timer = setInterval(run, 60_000); timer.unref?.();
  const stop = () => { clearInterval(timer); if (holder[WORKER] === stop) delete holder[WORKER]; };
  holder[WORKER] = stop; run(); return stop;
}
