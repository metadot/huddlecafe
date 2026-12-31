"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { workspaceAccess } from "@/lib/access";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { meetingRecordings } from "@/lib/db/schema";
import { inRecordingHistory } from "@/lib/meeting-recordings/state";
import { meetingTitle } from "@/lib/meeting-recordings/title";
import type { ActionResult } from "./workspaces";

const key = z.string().min(1).max(64);

async function changeRecording(workspaceId: string, id: string, change: { title: string } | "delete"): Promise<ActionResult> {
  const user = await getCurrentUser();
  const unavailable = { success: false, error: "You can’t change this recording. Refresh your history and try again." };
  if (!user || !key.safeParse(workspaceId).success || !key.safeParse(id).success) return unavailable;

  const changed = db.transaction((tx) => {
    const { can } = workspaceAccess(tx, user.id, workspaceId);
    if (!can.read) return false;
    const target = and(
      eq(meetingRecordings.id, id),
      inRecordingHistory(workspaceId, user.id),
      can.admin ? undefined : eq(meetingRecordings.starterId, user.id),
    );
    // Deleting the recording also removes its audio and participant rows by cascade.
    return change === "delete"
      ? tx.delete(meetingRecordings).where(target).run().changes
      : tx.update(meetingRecordings).set(change).where(target).run().changes;
  }, { behavior: "immediate" });
  if (!changed) return unavailable;
  revalidatePath("/");
  return { success: true };
}

export async function renameMeetingRecording(workspaceId: string, id: string, title: string): Promise<ActionResult> {
  const parsed = meetingTitle.safeParse(title);
  if (!parsed.success) return { success: false, error: "Enter a meeting name of 1 to 120 characters." };
  return changeRecording(workspaceId, id, { title: parsed.data });
}

export async function deleteMeetingRecording(workspaceId: string, id: string): Promise<ActionResult> {
  return changeRecording(workspaceId, id, "delete");
}
