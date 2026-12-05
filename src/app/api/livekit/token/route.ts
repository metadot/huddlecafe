import { NextRequest, NextResponse } from "next/server";
import { AccessToken, TrackSource } from "livekit-server-sdk";
import { nanoid } from "nanoid";
import { getCurrentUser } from "@/lib/auth";
import { getLiveKitServerConfig } from "@/lib/livekit/server";
import { canAccessRoom, entryDecisionForRoom, roomAccessRefusal } from "@/lib/livekit/access";
import { endSessionsInOtherRooms } from "@/lib/livekit/eviction";
import { checkCallCapacity } from "@/lib/livekit/capacity";
import { CALL_TOKEN_TTL_SECONDS } from "@/lib/livekit/timing";
import { problemResponse, type ProblemExtensions } from "@/lib/problem";

export async function GET(request: NextRequest) {
  const requestId = nanoid(12);
  const fail = (status: number, code: string, detail: string, fix: string, extra?: ProblemExtensions, retryAfter?: number) => {
    console.info(JSON.stringify({ service: "call_admission", request_id: requestId, outcome: code }));
    return problemResponse({ status, code, title: detail, detail, fix, extra, retryAfter, requestId }, request.nextUrl.pathname);
  };
  try {
    const user = await getCurrentUser();
    if (!user) return fail(401, "UNAUTHENTICATED", "Sign in to join a room.", "Sign in and try again.");
    const roomName = request.nextUrl.searchParams.get("room");
    if (!roomName) return fail(400, "ROOM_REQUIRED", "Choose a room.", "Supply the room name.");
    const refusal = () => {
      if (!canAccessRoom(user.id, roomName)) {
        const code = roomAccessRefusal(user.id, roomName);
        return fail(403, code, code === "ROOMS_CLOSED" ? "This workspace's rooms are closed." : code === "WORKSPACE_SUSPENDED" ? "This workspace is suspended." : "You cannot join this room.", "Ask the workspace owner or operator.");
      }
      const entry = entryDecisionForRoom(user.id, roomName);
      return entry && !entry.allowed ? fail(403, entry.reason === "closed" ? "DOOR_CLOSED" : "KNOCK_REQUIRED",
        entry.reason === "closed" ? "Their door is closed" : "Knock first", "Wait for the door to open or knock first.", { reason: entry.reason }) : null;
    };
    const first = refusal(); if (first) return first;
    const config = getLiveKitServerConfig();
    if (!config) return fail(500, "LIVEKIT_NOT_CONFIGURED", "LiveKit is not configured.", "Ask the operator to check the LiveKit settings.");
    const capacity = await checkCallCapacity(user.id, roomName);
    if (!capacity.allowed) return fail(503, "AT_CAPACITY", "Huddle Cafe is at capacity right now.", "Try again shortly. Your current call is unchanged.", undefined, capacity.retryAfter);
    const stillSignedIn = async () => (await getCurrentUser())?.id === user.id;
    if (!await stillSignedIn()) return fail(401, "UNAUTHENTICATED", "Your sign-in ended.", "Sign in again.");
    const afterCapacity = refusal(); if (afterCapacity) return afterCapacity;
    const token = new AccessToken(config.apiKey, config.apiSecret, { identity: user.id, name: user.name, ttl: CALL_TOKEN_TTL_SECONDS });
    token.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canPublishData: true,
      canPublishSources: [TrackSource.CAMERA, TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO] });
    const jwt = await token.toJwt();
    if (!await stillSignedIn()) return fail(401, "UNAUTHENTICATED", "Your sign-in ended.", "Sign in again.");
    const beforeSupersession = refusal(); if (beforeSupersession) return beforeSupersession;
    await endSessionsInOtherRooms(user.id, roomName, async () => {
      if (!await stillSignedIn() || !canAccessRoom(user.id, roomName)) return false;
      const entry = entryDecisionForRoom(user.id, roomName);
      return !entry || entry.allowed;
    });
    if (!await stillSignedIn()) return fail(401, "UNAUTHENTICATED", "Your sign-in ended.", "Sign in again.");
    const last = refusal(); if (last) return last;
    return NextResponse.json({ token: jwt }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return fail(500, "TOKEN_GENERATION_FAILED", "Could not join this room.", "Try once more, then contact the operator with request_id.");
  }
}
