/**
 * A failed token request, with its HTTP status. A 403 is either not a member
 * or a door refusing a member; `reason` says which door answer it was.
 */
export class LiveKitTokenError extends Error {
  /**
   * `reason` is set when a door refused a member: "knock" for an ask-first
   * door, "closed" for a closed one. Absent for every other refusal.
   */
  constructor(
    readonly status: number,
    readonly reason?: "knock" | "closed",
    readonly code?: string,
    readonly retryAfter?: number
  ) {
    super(`Failed to get LiveKit token (HTTP ${status})`);
    this.name = "LiveKitTokenError";
  }
}

/**
 * Get a LiveKit token for joining a room
 */
export async function getLiveKitToken(roomName: string): Promise<string> {
  const response = await fetch(`/api/livekit/token?room=${encodeURIComponent(roomName)}`);

  if (!response.ok) {
    // A door refusal says whether to knock or that the door is closed, so the
    // room can say that instead of implying the person is not a member.
    const body = await response.json().catch(() => null);
    const reason = body?.reason === "knock" || body?.reason === "closed" ? body.reason : undefined;
    const code = typeof body?.code === "string" ? body.code : undefined;
    const retry = Number(body?.retry_after ?? response.headers.get("Retry-After"));
    const retryAfter = Number.isSafeInteger(retry) && retry > 0 ? Math.min(retry, 300) : undefined;
    throw new LiveKitTokenError(response.status, reason, code, retryAfter);
  }

  const data = await response.json();
  return data.token;
}

export const OFFICE_ROOM_PREFIX = "office-";

/** Most rooms one presence poll may ask about; callers batch beyond this. */
export const MAX_ROOMS_PER_POLL = 50;

/**
 * The user ID behind a LiveKit identity. Identities are user IDs; tokens
 * issued before 2026-10-17 used userId:sessionId, and sessions that joined
 * then can still be live.
 */
export function userIdFromIdentity(identity: string): string {
  const colonIndex = identity.indexOf(":");
  return colonIndex > 0 ? identity.substring(0, colonIndex) : identity;
}

/**
 * Generate a room name for an office
 */
export function getOfficeRoomName(officeId: string): string {
  return `${OFFICE_ROOM_PREFIX}${officeId}`;
}

/** LiveKit data topic for app-level session messages (never used for chat). */
export const OFFICE_SESSION_TOPIC = "dropin.office-session";
export const MEETING_RECORDING_TOPIC = "huddlecafe.meeting-recording";

/**
 * What the server tells one session: it ended because the user joined
 * another office elsewhere ("superseded"), or an owner or admin moved them
 * to another room in the workspace ("move"; the tab walks there itself, so
 * the token route's door check still applies). The last two are an instance
 * admin's (`moderateParticipant`): "muted" says who did it, and "disconnected"
 * says why the call is about to end.
 */
export type OfficeSessionMessage =
  | { type: "superseded" }
  | { type: "move"; officeId: string; name: string; by: string }
  | { type: "muted" | "disconnected"; by: string };

/**
 * Encode a session message for the LiveKit data channel. The server sends
 * these to a participant; the tab decodes it to act on it, or to show the
 * right reason instead of mistaking an ended session for a removal.
 */
export function encodeOfficeSessionMessage(message: OfficeSessionMessage): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(message));
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_TEXT_MAX = 200;
const shortText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= SESSION_TEXT_MAX;

/** Decode a session message, or null when the payload isn't one of ours. */
export function decodeOfficeSessionMessage(payload: Uint8Array): OfficeSessionMessage | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payload));
    if (parsed?.type === "superseded") return { type: "superseded" };
    if (parsed?.type === "move" && typeof parsed.officeId === "string" && SESSION_ID.test(parsed.officeId)
      && shortText(parsed.name) && shortText(parsed.by)) {
      return { type: "move", officeId: parsed.officeId, name: parsed.name, by: parsed.by };
    }
    if ((parsed?.type === "muted" || parsed?.type === "disconnected") && shortText(parsed.by)) {
      return { type: parsed.type, by: parsed.by };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * A session message off the room's data channel, only when the server sent
 * it. Every member may publish data (`canPublishData`), so a packet that
 * names a participant as its sender is a colleague's, and must not end or
 * move anyone's session.
 */
export function serverSessionMessage(
  payload: Uint8Array,
  sender: unknown,
  topic: string | undefined
): OfficeSessionMessage | null {
  if (topic !== OFFICE_SESSION_TOPIC || sender !== undefined) return null;
  return decodeOfficeSessionMessage(payload);
}

