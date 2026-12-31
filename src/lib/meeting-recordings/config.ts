import { timingSafeEqual } from "node:crypto";

export const RECORDING_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const RECORDING_MAX_MS = 60 * 60 * 1000;
export const RECORDING_MAX_BYTES = 24 * 1024 * 1024;

export function meetingRecordingConfig() {
  if (process.env.HUDDLECAFE_CANDIDATE === "1") return null;
  const workspaceId = process.env.MEETING_RECORDING_WORKSPACE_ID?.trim();
  const secret = process.env.MEETING_RECORDING_WORKER_SECRET;
  if (!workspaceId || !secret || !/^[!-~]{32,}$/.test(secret)) return null;
  return { workspaceId, secret };
}

export function meetingWorkerConfig(request: Request) {
  const config = meetingRecordingConfig();
  if (!config) return null;
  const provided = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${config.secret}`);
  return provided.length === expected.length && timingSafeEqual(provided, expected) ? config : null;
}
