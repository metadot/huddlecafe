import { roomOperation } from "@/lib/livekit/room-operations";
import { DataPacket_Kind, RoomServiceClient } from "livekit-server-sdk";
import { eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { offices, users } from "@/lib/db/schema";
import { hasAccess } from "@/lib/access";
import {
  OFFICE_ROOM_PREFIX,
  OFFICE_SESSION_TOPIC,
  encodeOfficeSessionMessage,
  getOfficeRoomName,
  MAX_ROOMS_PER_POLL,
  userIdFromIdentity,
  type OfficeSessionMessage,
} from "./index";
import { getLiveKitServerConfig } from "./server";
import { isInstanceAdmin } from "@/lib/instance-admins";
import { CONNECTION_TEST_ROOM_SECONDS, connectionTestOwner } from "@/lib/connection-test/plan";

/** LiveKit answers 404 when the participant or room is no longer there. */
function isNotFound(error: unknown): boolean {
  const { status, code } = (error ?? {}) as { status?: number; code?: string };
  return status === 404 || code === "not_found";
}

/**
 * Whether the user may (again) be in the workspace's calls: a member whose
 * account is active, in a workspace that is neither suspended nor closed.
 */
function mayCall(userId: string, workspaceId: string): boolean {
  return hasAccess(db, userId, workspaceId, "call");
}

/** Short enough that a slow LiveKit can't hold up a removal for minutes. */
const REQUEST_TIMEOUT_SECONDS = 5;

export function createRoomService(config: { host: string; apiKey: string; apiSecret: string }) {
  return new RoomServiceClient(config.host, config.apiKey, config.apiSecret, {
    requestTimeout: REQUEST_TIMEOUT_SECONDS,
  });
}

/** Disconnect one session; one that already left counts as done. */
export async function removeParticipantIfPresent(
  roomService: RoomServiceClient,
  room: string,
  identity: string
): Promise<void> {
  try {
    await roomService.removeParticipant(room, identity);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** Revoke retained call tokens without depending on an online browser. */
export async function sweepCallAccess(): Promise<boolean> {
  try {
    // Read the DB before LiveKit: failed reads never become a denial. A
    // retained token may outlive its office, but only known users are ours.
    if (!db.select({ id: users.id }).from(users).limit(1).get()) return true;
    const config = getLiveKitServerConfig();
    if (!config) {
      console.error("LiveKit is not configured; cannot sweep call access");
      return false;
    }
    const roomService = createRoomService(config);
    // Membership deletion must not erase a retained token's room from the
    // sweep. Discover live rooms, then resolve only application offices.
    const liveRooms = await roomOperation(() => roomService.listRooms());
    const officeIds = [...new Set(liveRooms.map((room) => room.name)
      .filter((name) => name.startsWith(OFFICE_ROOM_PREFIX))
      .map((name) => name.slice(OFFICE_ROOM_PREFIX.length)))];
    const sweep = async (officeId: string, workspaceId: string | undefined) => {
      const room = getOfficeRoomName(officeId);
      try {
        const participants = await roomOperation(() => roomService.listParticipants(room));
        const ids = [...new Set(participants.map((p) => userIdFromIdentity(p.identity)))];
        if (ids.length === 0) return true;
        const known = db.select({ id: users.id, status: users.status }).from(users)
          .where(inArray(users.id, ids)).all();
        // Read current authority after LiveKit answers. Finish all database
        // reads before removing anyone, so a read failure never means denial.
        // Global deactivation also applies after an office is deleted. With
        // no workspace to resolve, leave active users alone: another app DB
        // may share this LiveKit server, and we cannot decide its memberships.
        const revoked = new Set(known.filter((user) => user.status !== "active" ||
          (workspaceId !== undefined && !mayCall(user.id, workspaceId))).map((user) => user.id));
        await Promise.all(participants.filter((p) => revoked.has(userIdFromIdentity(p.identity)))
          .map((p) => roomOperation(async () => {
            const id = userIdFromIdentity(p.identity);
            const current = db.select({ status: users.status }).from(users).where(eq(users.id, id)).get();
            if (!current || (current.status === "active" && (workspaceId === undefined || mayCall(id, workspaceId)))) return;
            await removeParticipantIfPresent(roomService, room, p.identity);
          })));
        return true;
      } catch (error) {
        if (isNotFound(error)) return true;
        console.error(`Call access sweep failed for ${room}:`, error);
        return false;
      }
    };
    let ok = true;
    for (let index = 0; index < officeIds.length; index += MAX_ROOMS_PER_POLL) {
      const batch = officeIds.slice(index, index + MAX_ROOMS_PER_POLL);
      const targets = db.select({ id: offices.id, workspaceId: offices.workspaceId }).from(offices)
        .where(inArray(offices.id, batch)).all();
      const workspacesByOffice = new Map(targets.map((office) => [office.id, office.workspaceId]));
      const results = await Promise.all(batch.map((id) => sweep(id, workspacesByOffice.get(id))));
      if (!results.every(Boolean)) ok = false;
    }
    // After the offices (found in review): test rooms never hold up, or stop, removing people from calls.
    return await closeStaleConnectionTests(roomService, liveRooms) && ok;
  } catch (error) {
    console.error("Call access sweep failed:", error);
    return false;
  }
}

/**
 * The connection test's rooms (connection-test-<nonce>-<user id>, /admin#calls) last one run, under 45 s. Found in review:
 * a deactivated or demoted admin's probe, or one a browser never closed, must not keep publishing there, so the
 * sweep closes any such room older than two minutes, or whose owner is no longer an active instance admin. A
 * database read that fails closes nothing.
 */
async function closeStaleConnectionTests(roomService: RoomServiceClient, liveRooms: { name: string; creationTime?: bigint }[]): Promise<boolean> {
  try {
    // Only rooms this app names, with an owner this database knows (found in review: another install on a shared
    // LiveKit names its own, and one this database does not know is never closed here).
    const tests = liveRooms.map((room) => ({ room, owner: connectionTestOwner(room.name) }))
      .filter((test): test is { room: typeof test.room; owner: string } => test.owner !== null);
    if (tests.length === 0) return true;
    const owners = [...new Set(tests.map((test) => test.owner))];
    const known = new Map<string, { email: string; status: "active" | "deactivated"; instanceAdminSource: string | null }>();
    for (let index = 0; index < owners.length; index += 500) {
      for (const user of db.select({ id: users.id, email: users.email, status: users.status, instanceAdminSource: users.instanceAdminSource })
        .from(users).where(inArray(users.id, owners.slice(index, index + 500))).all()) known.set(user.id, user);
    }
    const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
    const due = new Map<string, { owner: string; old: boolean }>();
    for (const { room, owner } of tests) {
      const user = known.get(owner);
      if (!user) continue;
      const old = room.creationTime !== undefined && room.creationTime > BigInt(0) && nowSeconds - room.creationTime > BigInt(CONNECTION_TEST_ROOM_SECONDS);
      if (old || !isInstanceAdmin(user)) due.set(room.name, { owner, old });
    }
    if (due.size === 0) return true;
    // Found in review: a room closed only for its owner's rights is checked again right before its deletion runs
    // (after the queue and any retry), so an owner who is an admin again keeps a running test. Age needs no recheck.
    const stillDue = (name: string) => {
      const entry = due.get(name);
      if (!entry || entry.old) return true;
      const user = db.select({ email: users.email, status: users.status, instanceAdminSource: users.instanceAdminSource })
        .from(users).where(eq(users.id, entry.owner)).get();
      return !user || !isInstanceAdmin(user);
    };
    return await closeRooms([...due.keys()], stillDue);
  } catch (error) {
    console.error("Closing finished connection-test rooms failed:", error);
    return false;
  }
}

const CALL_SWEEP = Symbol.for("huddlecafe.call-access-sweep");
type SweepHolder = { [CALL_SWEEP]?: () => void };

/** One startup run and one every minute, shared across Next.js bundles. */
export function startCallAccessSweep(): () => void {
  const holder = globalThis as SweepHolder;
  if (holder[CALL_SWEEP]) return () => {};
  let running = false;
  let stopped = false;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await sweepCallAccess();
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => { void run(); }, 60_000);
  timer.unref?.();
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    if (holder[CALL_SWEEP] === stop) delete holder[CALL_SWEEP];
  };
  holder[CALL_SWEEP] = stop;
  void run();
  return stop;
}

/**
 * Disconnect a user from every office room in a workspace, e.g. right after
 * they are removed from it. Membership already gates new tokens; this ends a
 * session that is live now. Returns false if LiveKit isn't configured or any
 * room couldn't be reached.
 */
export async function disconnectFromWorkspaceRooms(
  userId: string,
  workspaceId: string
): Promise<boolean> {
  const config = getLiveKitServerConfig();
  if (!config) {
    console.error("LiveKit is not configured; cannot disconnect a removed member");
    return false;
  }

  const rooms = db
    .select({ id: offices.id })
    .from(offices)
    .where(eq(offices.workspaceId, workspaceId))
    .all()
    .map((office) => getOfficeRoomName(office.id));

  const roomService = createRoomService(config);
  const isUser = (identity: string) => userIdFromIdentity(identity) === userId;

  const evict = async (room: string) => {
    let participants;
    try {
      participants = await roomOperation(() => roomService.listParticipants(room));
    } catch (error) {
      // No such room right now, so nobody to disconnect.
      if (isNotFound(error)) return;
      throw error;
    }
    // They may have rejoined while LiveKit answered; leave them alone then.
    if (mayCall(userId, workspaceId)) return;
    await Promise.all(
      participants
        .filter((participant) => isUser(participant.identity))
        .map((participant) =>
          roomOperation(async () => {
            if (mayCall(userId, workspaceId)) return;
            await removeParticipantIfPresent(roomService, room, participant.identity);
          })
        )
    );
  };

  const results = await Promise.all(
    rooms.map(async (room) => {
      // One retry for a transient LiveKit error. Presence polling also
      // disconnects non-members it finds, so a session that survives both
      // attempts still ends once anyone in the workspace is online.
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await evict(room);
          return true;
        } catch (error) {
          console.error(`Failed to disconnect ${userId} from ${room} (attempt ${attempt}):`, error);
        }
      }
      return false;
    })
  );
  return results.every(Boolean);
}

/**
 * Keep a user in one office at a time. LiveKit makes an identity unique within
 * a room, so two tabs can be live in two different offices at once. When a
 * user joins `keepRoom`, every other office room they are connected to is told
 * why (a data message, so that tab can explain itself) and then disconnected.
 *
 * A room that can't be reached or a failed disconnect is logged, not thrown:
 * the join still goes ahead, and the next join tries again.
 */
export async function endSessionsInOtherRooms(
  userId: string,
  keepRoom: string,
  authorized: () => boolean | Promise<boolean> = () => true
): Promise<void> {
  const config = getLiveKitServerConfig();
  if (!config) return;

  const roomService = createRoomService(config);

  let rooms;
  try {
    rooms = await roomOperation(() => roomService.listRooms());
  } catch (error) {
    console.error("Failed to list rooms while ending other office sessions:", error);
    return;
  }

  if (!await authorized()) return;
  const otherRooms = rooms
    .map((room) => room.name)
    .filter((name) => name.startsWith(OFFICE_ROOM_PREFIX) && name !== keepRoom);

  await Promise.all(
    otherRooms.map((room) => endUserSessionsInRoom(roomService, room, userId, authorized))
  );
}

/** End every session a user has in one room, after telling them why. */
async function endUserSessionsInRoom(
  roomService: RoomServiceClient,
  room: string,
  userId: string,
  authorized: () => boolean | Promise<boolean>
): Promise<void> {
  let participants;
  try {
    participants = await roomOperation(() => roomService.listParticipants(room));
  } catch (error) {
    if (!isNotFound(error)) {
      console.error(`Failed to list participants in ${room}:`, error);
    }
    return;
  }

  if (!await authorized()) return;
  const sessions = participants.filter(
    (participant) => userIdFromIdentity(participant.identity) === userId
  );

  await Promise.all(
    sessions.map(async (participant) => {
      try {
        await roomOperation(async () => {
          if (!await authorized()) return;
          await roomService.sendData(
            room,
            encodeOfficeSessionMessage({ type: "superseded" }),
            DataPacket_Kind.RELIABLE,
            {
              destinationIdentities: [participant.identity],
              topic: OFFICE_SESSION_TOPIC,
            }
          );
        });
      } catch (error) {
        console.error(
          `Failed to tell ${participant.identity} in ${room} about another office:`,
          error
        );
      }
      await roomOperation(async () => {
        if (!await authorized()) return;
        await removeParticipantIfPresent(roomService, room, participant.identity);
      }).catch(
        (error) =>
          console.error(`Failed to disconnect ${participant.identity} from ${room}:`, error)
      );
    })
  );
}

/**
 * Ask a user's sessions in these rooms to move to another office. Each tab
 * walks there itself (the token route checks the door as for anyone), so
 * nothing is disconnected here. Says which rooms the user was found in (the
 * move's own room included, where they are not asked to move), which of
 * those were actually told (a send can fail, and that is not a move), and
 * which could not be read at all (not the same as their being absent).
 */
export async function askSessionsToMove(
  userId: string,
  roomNames: string[],
  move: Extract<OfficeSessionMessage, { type: "move" }>
): Promise<{ found: string[]; told: string[]; unchecked: string[] }> {
  const config = getLiveKitServerConfig();
  // No way to look is not the same as nobody there.
  if (!config) return { found: [], told: [], unchecked: [...roomNames] };
  const roomService = createRoomService(config);
  const target = getOfficeRoomName(move.officeId);
  const ask = async (room: string) => {
    let participants;
    try {
      participants = await roomOperation(() => roomService.listParticipants(room));
    } catch (error) {
      // A room that is gone holds nobody; one that did not answer is unknown.
      if (isNotFound(error)) return { room, found: false, told: false, unchecked: false };
      console.error(`Failed to list participants in ${room}:`, error);
      return { room, found: false, told: false, unchecked: true };
    }
    const sessions = participants.filter((participant) => userIdFromIdentity(participant.identity) === userId);
    if (sessions.length === 0) return { room, found: false, told: false, unchecked: false };
    if (room === target) return { room, found: true, told: false, unchecked: false };
    const sent = await Promise.all(sessions.map(async (participant) => {
      try {
        await roomOperation(() => roomService.sendData(room, encodeOfficeSessionMessage(move), DataPacket_Kind.RELIABLE, {
          destinationIdentities: [participant.identity],
          topic: OFFICE_SESSION_TOPIC,
        }));
        return true;
      } catch (error) {
        console.error(`Failed to ask ${participant.identity} in ${room} to move:`, error);
        return false;
      }
    }));
    return { room, found: true, told: sent.some(Boolean), unchecked: false };
  };
  // In batches, as the participants poll reads them: a large workspace has a
  // room per person, and LiveKit is not asked for them all at once.
  const rooms = [];
  for (let index = 0; index < roomNames.length; index += MAX_ROOMS_PER_POLL) {
    rooms.push(...await Promise.all(roomNames.slice(index, index + MAX_ROOMS_PER_POLL).map(ask)));
  }
  return {
    found: rooms.filter((entry) => entry.found).map((entry) => entry.room),
    told: rooms.filter((entry) => entry.told).map((entry) => entry.room),
    unchecked: rooms.filter((entry) => entry.unchecked).map((entry) => entry.room),
  };
}

/** When to retry after a removal: soon, and once more a minute later. */
const FOLLOW_UP_DELAYS_MS = [10_000, 60_000];

/** Follow-up timers not yet run, by user and workspace. */
const pendingFollowUps = new Map<string, ReturnType<typeof setTimeout>[]>();

/**
 * Disconnect a removed user again after a delay. This catches a disconnect
 * that failed and a token fetched just before the removal that connects
 * afterwards, without relying on someone's browser polling presence. A user
 * who has been re-added in the meantime is left alone.
 *
 * Calling it again for the same user and workspace (a second removal, a
 * deactivation repeated) restarts the follow-ups from now rather than adding
 * another set beside the pending one.
 */
export function scheduleFollowUpDisconnects(
  userId: string,
  workspaceId: string,
  delaysMs: number[] = FOLLOW_UP_DELAYS_MS
): void {
  const key = JSON.stringify([userId, workspaceId]);
  for (const timer of pendingFollowUps.get(key) ?? []) clearTimeout(timer);
  const timers: ReturnType<typeof setTimeout>[] = [];
  for (const delay of delaysMs) {
    const timer = setTimeout(() => {
      timers.splice(timers.indexOf(timer), 1);
      if (timers.length === 0 && pendingFollowUps.get(key) === timers) pendingFollowUps.delete(key);
      // A timer callback that throws would crash the server; just log.
      try {
        followUp();
      } catch (error) {
        console.error("Follow-up disconnect failed:", error);
      }
    }, delay);
    // Don't keep the process alive just for this.
    timer.unref?.();
    timers.push(timer);
  }
  if (timers.length > 0) pendingFollowUps.set(key, timers);
  else pendingFollowUps.delete(key);

  function followUp() {
    if (mayCall(userId, workspaceId)) return;
    disconnectFromWorkspaceRooms(userId, workspaceId).catch((error) => {
      console.error("Follow-up disconnect failed:", error);
    });
  }
}

/**
 * Close LiveKit rooms, e.g. after their offices or workspace were deleted.
 * Deleting a room disconnects everyone in it; without this, connected clients
 * keep getting refreshed tokens and the call goes on. A room that is already
 * gone counts as closed. Returns false if LiveKit isn't configured or any room
 * couldn't be closed.
 */
/**
 * `stillDue`, when given, is asked inside each queued attempt, right before the deletion: a room it no longer wants
 * closed is kept (found in review: the authority a caller checked can change while a deletion waits or retries).
 */
export async function closeRooms(roomNames: string[], stillDue?: (room: string) => boolean): Promise<boolean> {
  if (roomNames.length === 0) return true;
  const config = getLiveKitServerConfig();
  if (!config) {
    console.error("LiveKit is not configured; cannot close deleted rooms");
    return false;
  }

  const roomService = createRoomService(config);
  const results = await Promise.all(
    roomNames.map(async (room) => {
      // One retry for a transient LiveKit error; scheduleRoomClosures tries
      // again later.
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await roomOperation(async () => {
            if (stillDue && !stillDue(room)) return;
            await roomService.deleteRoom(room);
          });
          return true;
        } catch (error) {
          if (isNotFound(error)) return true;
          console.error(`Failed to close room ${room} (attempt ${attempt}):`, error);
        }
      }
      return false;
    })
  );
  return results.every(Boolean);
}

/**
 * Close deleted offices' rooms again after a delay. Once an office is gone,
 * presence polling can't reach its room, so this is the only retry if LiveKit
 * was unavailable at delete time. Closing an already-closed room is a no-op.
 */
export function scheduleRoomClosures(
  roomNames: string[],
  delaysMs: number[] = FOLLOW_UP_DELAYS_MS
): void {
  if (roomNames.length === 0) return;
  for (const delay of delaysMs) {
    const timer = setTimeout(() => {
      closeRooms(roomNames).catch((error) => {
        console.error("Follow-up room closure failed:", error);
      });
    }, delay);
    timer.unref?.();
  }
}
