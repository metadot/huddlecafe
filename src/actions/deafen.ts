"use server";

import { getCurrentUser } from "@/lib/auth";
import { canAccessRoom } from "@/lib/livekit/access";
import { roomOperation } from "@/lib/livekit/room-operations";
import { createRoomService } from "@/lib/livekit/eviction";
import { getLiveKitServerConfig } from "@/lib/livekit/server";
import { getOfficeRoomName } from "@/lib/livekit";
import { deafenAttribute } from "@/lib/livekit/deafen";
import { z } from "zod";

const idSchema = z.string().min(1).max(64);

type Result = { success: true; data: { deafened: boolean } } | { success: false; error: string };

/**
 * Tell the room you have deafened yourself, or that you can hear again.
 *
 * Deafening itself is local (your tab stops playing the room); this only
 * publishes the fact, as a participant attribute the **server** writes, for
 * the same reason as a raised hand: a token that could write its own
 * attributes could also write its own name. The identity is the caller's
 * own, never one supplied by the caller.
 */
export async function setDeafened(officeId: string, deafened: boolean): Promise<Result> {
  const user = await getCurrentUser();
  if (!user) return { success: false, error: "Not authenticated" };
  if (!idSchema.safeParse(officeId).success || typeof deafened !== "boolean") {
    return { success: false, error: "Invalid room" };
  }

  const roomName = getOfficeRoomName(officeId);
  if (!canAccessRoom(user.id, roomName)) {
    return { success: false, error: "You are not a member of this office's workspace" };
  }

  const config = getLiveKitServerConfig();
  if (!config) {
    console.error("LiveKit API key or secret not configured");
    return { success: false, error: "Deafening is unavailable right now" };
  }

  try {
    await roomOperation(async () => {
      if (!canAccessRoom(user.id, roomName)) throw new Error("CALL_ACCESS_CHANGED");
      await createRoomService(config).updateParticipant(roomName, user.id, {
        attributes: deafenAttribute(deafened),
      });
    });
    return { success: true, data: { deafened } };
  } catch (error) {
    console.error("Failed to change a deafen:", error);
    return { success: false, error: "Your deafen could not be changed. Try again." };
  }
}
