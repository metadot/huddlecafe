"use server";

import { getCurrentUser } from "@/lib/auth";
import { canAccessRoom } from "@/lib/livekit/access";
import { roomOperation } from "@/lib/livekit/room-operations";
import { createRoomService } from "@/lib/livekit/eviction";
import { getLiveKitServerConfig } from "@/lib/livekit/server";
import { getOfficeRoomName } from "@/lib/livekit";
import { handAttribute } from "@/lib/livekit/hands";
import { z } from "zod";

const idSchema = z.string().min(1).max(64);

type Result = { success: true; data: { handRaisedAt: number | null } } | { success: false; error: string };

/**
 * Put your hand up in the room you are in, or take it down.
 *
 * The hand is a LiveKit participant attribute, but the **server** writes it,
 * for two reasons. A token that could write its own attributes could also
 * write its own name (LiveKit gates both behind `canUpdateOwnMetadata`), which
 * would let a member appear under a colleague's name. And the moment is
 * stamped by one clock instead of each browser's, so a hand lasts the two
 * minutes it claims to rather than two minutes plus however wrong one laptop
 * is. Readers still learn about it the instant LiveKit broadcasts the change.
 */
export async function setRaisedHand(officeId: string, raised: boolean): Promise<Result> {
  const user = await getCurrentUser();
  if (!user) return { success: false, error: "Not authenticated" };
  if (!idSchema.safeParse(officeId).success || typeof raised !== "boolean") {
    return { success: false, error: "Invalid room" };
  }

  const roomName = getOfficeRoomName(officeId);
  if (!canAccessRoom(user.id, roomName)) {
    return { success: false, error: "You are not a member of this office's workspace" };
  }

  const config = getLiveKitServerConfig();
  if (!config) {
    console.error("LiveKit API key or secret not configured");
    return { success: false, error: "Raising a hand is unavailable right now" };
  }

  // Server time, so every reader works out the same two minutes.
  const handRaisedAt = raised ? Date.now() : null;
  try {
    // The identity is the user's own id, never one supplied by the caller, and
    // LiveKit refuses an identity that is not in the room — which is right:
    // you cannot raise a hand in a room you are not in.
    await roomOperation(async () => {
      if (!canAccessRoom(user.id, roomName)) throw new Error("CALL_ACCESS_CHANGED");
      await createRoomService(config).updateParticipant(roomName, user.id, {
        attributes: handAttribute(handRaisedAt),
      });
    });
    return { success: true, data: { handRaisedAt } };
  } catch (error) {
    console.error("Failed to change a raised hand:", error);
    return { success: false, error: "Your hand could not be changed. Try again." };
  }
}
