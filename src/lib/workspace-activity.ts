import { and, eq, inArray, isNull, lte, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { offices, workspaces, workspaceCallDays } from "@/lib/db/schema";
import { rostersByWorkspace } from "@/lib/access";
import { OFFICE_ROOM_PREFIX, userIdFromIdentity } from "@/lib/livekit";

const WRITES = Symbol.for("huddlecafe.workspace-activity-writes");
type Holder = { [WRITES]?: Map<string, number> };

/** Successful unredacted provider observations only; this is not evidence of inactivity. */
export function recordRoomActivity(observations: Map<string, readonly { identity: string }[]>, now = new Date()): boolean {
  try {
    const ids = [...observations.keys()].filter((room) => room.startsWith(OFFICE_ROOM_PREFIX)).map((room) => room.slice(OFFICE_ROOM_PREFIX.length));
    if (!ids.length) return true;
    const updates = db.transaction((tx) => {
      const rooms = tx.select({ id: offices.id, workspaceId: offices.workspaceId, lastActiveAt: workspaces.lastActiveAt }).from(offices)
        .innerJoin(workspaces, eq(workspaces.id, offices.workspaceId)).where(inArray(offices.id, ids)).all();
      const rosters = rostersByWorkspace(tx, [...new Set(rooms.map((room) => room.workspaceId))]);
      const active = new Map<string, { lastActiveAt: Date | null; together: boolean }>();
      for (const room of rooms) {
        const valid = new Set((observations.get(`${OFFICE_ROOM_PREFIX}${room.id}`) ?? []).map((p) => userIdFromIdentity(p.identity))
          .filter((id) => rosters.get(room.workspaceId)?.callers.has(id)));
        if (!valid.size) continue;
        const prior = active.get(room.workspaceId);
        active.set(room.workspaceId, { lastActiveAt: room.lastActiveAt, together: Boolean(prior?.together || valid.size >= 2) });
      }
      const writes: [string, number][] = [];
      const cache = (globalThis as Holder)[WRITES];
      for (const [id, observed] of active) {
        const stored = observed.lastActiveAt?.getTime();
        if (!(stored !== undefined && cache?.get(id) === stored && now.getTime() - stored < 3_600_000)) {
          // The SQL guard survives a process restart; a failed write is never cached.
          const changed = tx.update(workspaces).set({ lastActiveAt: now }).where(and(eq(workspaces.id, id),
            or(isNull(workspaces.lastActiveAt), lte(workspaces.lastActiveAt, new Date(now.getTime() - 3_600_000))))).run().changes;
          if (changed) writes.push([id, Math.floor(now.getTime() / 1000) * 1000]);
          else if (stored !== undefined) writes.push([id, stored]);
        }
        if (observed.together) tx.insert(workspaceCallDays).values({ workspaceId: id, day: now.toISOString().slice(0, 10) }).onConflictDoNothing().run();
      }
      return writes;
    });
    const cache = (globalThis as Holder)[WRITES] ??= new Map();
    for (const [id, at] of updates) cache.set(id, at);
    if (cache.size > 10_000) for (const [id, at] of cache) if (now.getTime() - at >= 3_600_000) cache.delete(id);
    return true;
  } catch {
    console.error(JSON.stringify({ service: "workspace_activity", outcome: "record_failed" }));
    return false;
  }
}
