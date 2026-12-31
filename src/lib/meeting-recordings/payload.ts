import { z } from "zod";
import { RECORDING_MAX_MS } from "./config";

const segmentId = z.string().regex(/^S\d{1,4}$/);
const evidence = z.array(segmentId).min(1).max(4);
const decision = z.object({ text: z.string().trim().min(1).max(600), evidence });
const action = decision.extend({ owner: z.string().trim().max(100).nullable(), due: z.string().trim().max(100).nullable() });
export const meetingRecap = z.object({
  overview: z.string().trim().min(1).max(1600),
  decisions: z.array(decision).max(12),
  action_items: z.array(action).max(12),
});
export const recordingPayload = z.object({
  id: z.string().max(64), lease: z.string().max(64),
  // Workers from before split uploads send the whole meeting in one request.
  phase: z.enum(["audio", "transcript", "complete"]).default("complete"),
  durationMs: z.int().positive().max(RECORDING_MAX_MS + 10_000),
  captured: z.array(z.string().max(80)).min(1).max(500),
  transcript: z.array(z.object({
    id: segmentId, speakerSid: z.string().max(80), startMs: z.int().nonnegative(),
    endMs: z.int().nonnegative(), text: z.string().trim().min(1).max(2500),
  })).max(3000).nullable(),
  recap: z.unknown(),
});
export type SavedSegment = { id: string; speaker: string; startMs: number; endMs: number; text: string };
export type MeetingRecap = z.infer<typeof meetingRecap>;
