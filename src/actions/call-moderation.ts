"use server";

import { eq } from "drizzle-orm";
import { DataPacket_Kind, TrackSource } from "livekit-server-sdk";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { logInstanceAdminAction, type InstanceAdminAction } from "@/lib/instance-admin-log";
import { isInstanceAdmin } from "@/lib/instance-admins";
import { encodeOfficeSessionMessage, getOfficeRoomName, OFFICE_SESSION_TOPIC, userIdFromIdentity, type OfficeSessionMessage } from "@/lib/livekit";
import { canAccessRoom } from "@/lib/livekit/access";
import { createRoomService, removeParticipantIfPresent } from "@/lib/livekit/eviction";
import { roomOperation } from "@/lib/livekit/room-operations";
import { getLiveKitServerConfig } from "@/lib/livekit/server";

const inputSchema = z.object({
  action: z.enum(["mute", "disconnect"]),
  officeId: z.string().min(1).max(64),
  userId: z.string().min(1).max(64),
});
export type ModerationAction = z.infer<typeof inputSchema>["action"];
export type ModerationResult = { success: true; message: string } | { success: false; error: string };

const LOGGED_AS: Record<ModerationAction, InstanceAdminAction> = {
  mute: "mute_person",
  disconnect: "disconnect_person",
};

/** What stops an action: `code` goes in the log, the words to whoever asked. */
class Refusal extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/**
 * Mute someone in a call, or disconnect them. Instance admins only, in rooms
 * they could be in themselves, and never on themselves.
 *
 * There is no unmute, and no asking for one, by the product owner's choice:
 * whether a microphone is on is for the person it listens to.
 *
 * Disconnecting ends the call for them and bans nobody: they can walk back in
 * through the door, like anyone. Removing them from the workspace is the way
 * to keep them out.
 */
export async function moderateParticipant(action: ModerationAction, officeId: string, userId: string): Promise<ModerationResult> {
  const actor = await getCurrentUser();
  if (!actor) return { success: false, error: "Your session expired. Sign in again." };
  const input = inputSchema.safeParse({ action, officeId, userId });
  if (!input.success) return { success: false, error: "Pick someone in a room." };
  if (userId === actor.id) return { success: false, error: "Use your own controls for yourself." };

  const log = (outcome: string) => logInstanceAdminAction({
    actorId: actor.id, action: LOGGED_AS[action], target: userId, from: null, to: { office: officeId }, outcome });
  const room = getOfficeRoomName(officeId);
  // Read again at each step: a grant can be revoked while LiveKit answers.
  const allowed = () => {
    const current = db.select().from(users).where(eq(users.id, actor.id)).get();
    return !!current && isInstanceAdmin(current) && canAccessRoom(actor.id, room);
  };
  try {
    if (!isInstanceAdmin(actor) || !allowed()) throw new Refusal("FORBIDDEN", "Only an instance admin in this workspace can do that.");
    const config = getLiveKitServerConfig();
    if (!config) throw new Refusal("UNAVAILABLE", "Calls are unavailable right now.");
    const service = createRoomService(config);
    const change = <T,>(run: () => Promise<T>) => roomOperation(async () => {
      if (!allowed()) throw new Refusal("FORBIDDEN", "Only an instance admin in this workspace can do that.");
      return run();
    });
    // Saying who did it is a courtesy: what was done stands without it.
    const mention = (identity: string, message: OfficeSessionMessage) => change(() =>
      service.sendData(room, encodeOfficeSessionMessage(message), DataPacket_Kind.RELIABLE, {
        destinationIdentities: [identity], topic: OFFICE_SESSION_TOPIC,
      })).catch((error) => {
      if (error instanceof Refusal) throw error;
      console.error(`Failed to tell ${identity} in ${room} what an admin did:`, error);
    });

    const people = await change(() => service.listParticipants(room));
    const sessions = people.filter((person) => userIdFromIdentity(person.identity) === userId);
    if (sessions.length === 0) throw new Refusal("NOT_IN_ROOM", "They are not in this room any more.");
    const name = sessions[0].name || "them";
    const live = sessions.flatMap((person) => person.tracks
      .filter((track) => track.source === TrackSource.MICROPHONE && !track.muted)
      .map((track) => ({ identity: person.identity, sid: track.sid })));

    let message: string;
    if (action === "mute") {
      if (live.length === 0) throw new Refusal("ALREADY_MUTED", `${sessions[0].name || "Their microphone"} is already muted.`);
      for (const track of live) {
        await change(() => service.mutePublishedTrack(room, track.identity, track.sid, true));
        await mention(track.identity, { type: "muted", by: actor.name });
      }
      message = `Muted ${name}.`;
    } else {
      for (const person of sessions) {
        await mention(person.identity, { type: "disconnected", by: actor.name });
        await change(() => removeParticipantIfPresent(service, room, person.identity));
      }
      message = `Disconnected ${name}.`;
    }
    log("ok");
    return { success: true, message };
  } catch (error) {
    if (error instanceof Refusal) { log(`refused:${error.code}`); return { success: false, error: error.message }; }
    console.error(`Failed to ${action} someone in ${room}:`, error);
    log("refused:UNAVAILABLE");
    return { success: false, error: "That did not go through. Try again." };
  }
}
