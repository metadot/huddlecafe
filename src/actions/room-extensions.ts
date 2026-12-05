"use server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { officeStopwatches } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { roomExtensionsEnabled } from "@/lib/room-extensions/config";
import {
  canControlRoom,
  conflict,
  readRoomExtensions,
  roomAuthority,
  unexpectedFailure,
} from "@/lib/room-extensions/server";
import {
  failure,
  type ExtensionResult,
  type StopwatchCommand,
} from "@/lib/room-extensions/types";
import { revisionSchema } from "@/lib/room-extensions/validation";
import { transitionStopwatch } from "@/lib/room-extensions/stopwatch";
const schema = z
  .object({
    command: z.enum(["start", "pause", "reset"]),
    expectedExtensionsRevision: revisionSchema,
    expectedStopwatchRevision: revisionSchema,
  })
  .strict();
export async function commandStopwatch(
  officeId: string,
  input: StopwatchCommand,
): Promise<ExtensionResult> {
  const user = await getCurrentUser();
  if (!user)
    return failure("unauthenticated", "Sign in to control the stopwatch.");
  if (typeof officeId !== "string" || !officeId || officeId.length > 64)
    return failure("not_found", "This room is unavailable.");
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    return failure("validation", "Refresh the stopwatch before trying again.");
  try {
    return db.transaction((tx) => {
      const authority = roomAuthority(tx, user.id, officeId);
      if (!authority || !canControlRoom(authority, user.id))
        return failure(
          "forbidden",
          "Only the room tenant and workspace admins can control this stopwatch.",
        );
      if (!roomExtensionsEnabled())
        return failure(
          "disabled",
          "Room extensions are temporarily unavailable.",
        );
      const snapshot = readRoomExtensions(tx, user.id, officeId);
      if (!snapshot.success) return snapshot;
      const state = snapshot.data.stopwatch;
      if (
        !state ||
        !snapshot.data.selections.some(
          (x) => x.extensionId === "stopwatch" && x.available,
        ) ||
        snapshot.data.extensionsRevision !==
          parsed.data.expectedExtensionsRevision ||
        state.revision !== parsed.data.expectedStopwatchRevision
      )
        return conflict(snapshot.data, ["stopwatch"]);
      const next = transitionStopwatch(state, parsed.data.command, Date.now());
      if (next !== state)
        tx.update(officeStopwatches)
          .set(next)
          .where(eq(officeStopwatches.officeId, officeId))
          .run();
      return readRoomExtensions(tx, user.id, officeId);
    });
  } catch (cause) {
    return unexpectedFailure("stopwatch", officeId, cause);
  }
}
