import { nanoid } from "nanoid";
import { NextRequest, NextResponse } from "next/server";
import { memberStatesForRooms } from "@/lib/workspace-state";
import { recordRoomActivity } from "@/lib/workspace-activity";
import { observeActiveCallers } from "@/lib/livekit/capacity";
import { roomOperation } from "@/lib/livekit/room-operations";
import { problemResponse } from "@/lib/problem";
import { TrackSource } from "livekit-server-sdk";
import { getCurrentUser } from "@/lib/auth";
import { getLiveKitServerConfig } from "@/lib/livekit/server";
import { knownUserIds, memberIdsForRooms, occupancyVisibilityForRooms, renewAdmission } from "@/lib/livekit/access";
import { createRoomService, removeParticipantIfPresent } from "@/lib/livekit/eviction";
import { MAX_ROOMS_PER_POLL, userIdFromIdentity } from "@/lib/livekit";
import { raisedAtFrom } from "@/lib/livekit/hands";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { inArray } from "drizzle-orm";
import { resolvedAvatarUrl } from "@/lib/gravatar";

export async function GET(request: NextRequest) {
  const requestId = nanoid(12);
  const fail = (status: number, code: string, title: string, detail: string, fix: string) => {
    console.info(JSON.stringify({ service: "participants", request_id: requestId, outcome: code }));
    return problemResponse({ requestId, status, code, title, detail, fix }, request.nextUrl.pathname);
  };
  try {
  const user = await getCurrentUser();

  if (!user) {
    return fail(401, "UNAUTHENTICATED", "Sign in", "Your sign-in ended.", "Sign in again.");
  }

  const { searchParams } = request.nextUrl;
  // Only report rooms in the user's own workspaces, each once.
  const requested = [...new Set(searchParams.get("rooms")?.split(",") || [])].slice(
    0,
    MAX_ROOMS_PER_POLL
  );
  // Membership is read in three batches per poll (before, after listing, and
  // right before answering), never per room. Each room's roster says who may
  // watch it (readers) and who may be in its call (callers): a workspace whose
  // rooms are closed has readers but no callers, so a reader's poll still runs
  // and removes everyone left in its calls.
  const initialMembers = memberIdsForRooms(requested);
  const roomNames = requested.filter((roomName) => initialMembers.get(roomName)?.readers.has(user.id));

  if (roomNames.length === 0) {
    const states = memberStatesForRooms(user.id, requested);
    return NextResponse.json({ participants: {}, ...(Object.keys(states).length ? { workspace_states: states } : {}) }, { headers: { "Cache-Control": "private, no-store" } });
  }

  const config = getLiveKitServerConfig();

  if (!config) {
    console.error("LiveKit API key or secret not configured");
    return fail(500, "LIVEKIT_NOT_CONFIGURED", "LiveKit unavailable", "LiveKit is not configured.", "Contact the operator.");
  }

    const roomService = createRoomService(config);

    const participantsByRoom: Record<string, Array<{
      identity: string;
      name: string;
      isMicOn: boolean;
      isCameraOn: boolean;
      isScreenSharing: boolean;
      /** When they raised their hand, or null. See `@/lib/livekit/hands`. */
      handRaisedAt: number | null;
      /** Their stored photo, or their Gravatar when the email has one. */
      avatarUrl: string | null;
    }>> = {};


    type Listed = Awaited<ReturnType<typeof roomService.listParticipants>>;

    // 1. Ask LiveKit who is in each room.
    const listedByRoom = new Map<string, Listed>();
    const unavailable = new Set<string>();
    await Promise.all(
      roomNames.map(async (roomName) => {
        try {
          listedByRoom.set(roomName, await roomOperation(() => roomService.listParticipants(roomName)));
        } catch (error) {
          const missing = (error as { status?: number })?.status === 404 || (error as { code?: string })?.code === "not_found";
          if (!missing) { unavailable.add(roomName); console.error(JSON.stringify({ service: "participants", outcome: "provider_unavailable" })); }
          listedByRoom.set(roomName, []);
        }
      })
    );

    // 2. Read membership again now that LiveKit has answered (someone may
    // have been removed or re-added meanwhile). Rooms the caller lost access
    // to are dropped; app users who are no longer members are cut off (e.g.
    // removed while their disconnect failed). Other LiveKit participants (a
    // recorder, an agent) aren't members but belong there.
    const afterListing = memberIdsForRooms(roomNames);
    const outsiderIds = new Set<string>();
    for (const [roomName, listed] of listedByRoom) {
      const callers = afterListing.get(roomName)?.callers;
      for (const p of listed) {
        if (!callers?.has(userIdFromIdentity(p.identity))) {
          outsiderIds.add(userIdFromIdentity(p.identity));
        }
      }
    }
    const people = outsiderIds.size > 0 ? knownUserIds([...outsiderIds]) : new Set<string>();
    await Promise.all(
      [...listedByRoom].flatMap(([roomName, listed]) => {
        const roster = afterListing.get(roomName);
        if (!roster?.readers.has(user.id)) return [];
        return listed
          .filter((p) => {
            const userId = userIdFromIdentity(p.identity);
            return !roster.callers.has(userId) && people.has(userId);
          })
          .map((p) =>
            roomOperation(async () => {
              const fresh = memberIdsForRooms([roomName]).get(roomName);
              const id = userIdFromIdentity(p.identity);
              if (!fresh?.readers.has(user.id) || fresh.callers.has(id) || !knownUserIds([id]).has(id)) return;
              await removeParticipantIfPresent(roomService, roomName, p.identity);
            }).catch((error) => {
              console.error(`Failed to disconnect non-member ${p.identity} from ${roomName}:`, error);
            })
          );
      })
    );

    // Visibility is independent of entry. Redact here, before any identity
    // reaches a browser outside a restricted room.
    const visibility = occupancyVisibilityForRooms(roomNames, user.id);
    // Who is behind each hidden door, counted once membership has settled.
    const hiddenIds = new Map<string, Set<string>>();
    // Knock-first rooms listed only because the caller was let in: the
    // client cannot see admissions, so it is told.
    const admitted = new Set<string>();
    const views: Record<string, "people" | "count" | "presence"> = {};

    for (const [roomName, listed] of listedByRoom) {
      const roster = afterListing.get(roomName);
      if (!roster?.readers.has(user.id)) continue;
      const participants = listed.filter((p) => roster.callers.has(userIdFromIdentity(p.identity)));
      const callerInside = participants.some((p) => userIdFromIdentity(p.identity) === user.id);
      const view = visibility.get(roomName) ?? "open";
      views[roomName] = callerInside || view === "admitted" || view === "open" ? "people" : view === "presence" ? "presence" : "count";
      if ((view === "hidden" || view === "presence") && !callerInside) {
        participantsByRoom[roomName] = [];
        // One person, however many tabs.
        if (view === "hidden") hiddenIds.set(roomName, new Set(participants.map((p) => userIdFromIdentity(p.identity))));
        continue;
      }
      if (view === "admitted") admitted.add(roomName);
      // You are in this call: that keeps your admission to an ask-first door
      // alive, so a reload late in a long meeting does not send you back to knock.
      if (participants.some((p) => userIdFromIdentity(p.identity) === user.id)) {
        renewAdmission(user.id, roomName);
      }

      // Deduplicate by user ID (same user may have multiple sessions)
      const seenUserIds = new Set<string>();
      const uniqueParticipants = participants.filter((p) => {
        const userId = userIdFromIdentity(p.identity);
        if (seenUserIds.has(userId)) {
          return false;
        }
        seenUserIds.add(userId);
        return true;
      });

      const mappedParticipants = uniqueParticipants.map((p) => {
        const tracks = p.tracks || [];
        const micTrack = tracks.find((t) => t.source === TrackSource.MICROPHONE);
        const cameraTrack = tracks.find((t) => t.source === TrackSource.CAMERA);
        const screenShareTrack = tracks.find((t) => t.source === TrackSource.SCREEN_SHARE);

        return {
          identity: userIdFromIdentity(p.identity), // Use userId instead of full identity
          name: p.name || p.identity,
          isMicOn: micTrack ? !micTrack.muted : false,
          isCameraOn: cameraTrack ? !cameraTrack.muted : false,
          isScreenSharing: !!screenShareTrack && !screenShareTrack.muted,
          // The moment, not a yes or no: the reader works out whether it has
          // lapsed, so a hand lowers itself on the dot everywhere rather than
          // whenever this poll next runs.
          handRaisedAt: raisedAtFrom(p.attributes),
          // Filled in below, once membership has settled.
          avatarUrl: null,
        };
      });

      // Sort participants alphabetically by name for consistent ordering
      mappedParticipants.sort((a, b) =>
        a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      );

      participantsByRoom[roomName] = mappedParticipants;

      if (mappedParticipants.length > 0) {
        console.log(`[Participants API] Room ${roomName}: ${mappedParticipants.length} unique participants:`,
          mappedParticipants.map(p => `${p.name} (mic:${p.isMicOn}, cam:${p.isCameraOn}, screen:${p.isScreenSharing})`).join(', '));
      }
    }

    // 3. The disconnects above could take a while: answer with membership as
    // it is right now, both for the caller and for the people listed.
    const current = memberIdsForRooms(Object.keys(participantsByRoom));
    for (const roomName of Object.keys(participantsByRoom)) {
      const roster = current.get(roomName);
      if (!roster?.readers.has(user.id)) {
        delete participantsByRoom[roomName];
        hiddenIds.delete(roomName);
        admitted.delete(roomName);
        delete views[roomName];
      } else {
        participantsByRoom[roomName] = participantsByRoom[roomName].filter((p) =>
          roster.callers.has(p.identity)
        );
      }
    }

    recordRoomActivity(new Map([...listedByRoom].filter(([room]) => !unavailable.has(room))));
    observeActiveCallers([...listedByRoom].filter(([room]) => !unavailable.has(room)).flatMap(([room, people]) =>
      people.map((person) => userIdFromIdentity(person.identity)).filter((id) => current.get(room)?.callers.has(id))));

    // Photos come from the account, not from LiveKit: resolve each listed
    // person's picture (stored photo, else Gravatar) in one query.
    const listedIds = [...new Set(Object.values(participantsByRoom).flat().map((p) => p.identity))];
    if (listedIds.length > 0) {
      const people = db.select({ id: users.id, email: users.email, avatarUrl: users.avatarUrl })
        .from(users).where(inArray(users.id, listedIds)).all();
      const avatarById = new Map(people.map((person) => [person.id, resolvedAvatarUrl(person)]));
      for (const roomName of Object.keys(participantsByRoom)) {
        participantsByRoom[roomName] = participantsByRoom[roomName].map((p) => ({
          ...p,
          avatarUrl: avatarById.get(p.identity) ?? null,
        }));
      }
    }

    // Counted against the same membership as the lists above, so someone
    // removed mid-poll is in no room's count either.
    const headcounts: Record<string, number> = {};
    for (const [roomName, ids] of hiddenIds) {
      const callers = current.get(roomName)?.callers;
      const count = [...ids].filter((id) => callers?.has(id)).length;
      headcounts[roomName] = count;
    }

    const states = memberStatesForRooms(user.id, requested);
    const staleRooms = [...unavailable].filter((room) => current.get(room)?.readers.has(user.id) && states[room]?.status !== "closed");

    // Each only when there is something to say: every other answer is unchanged.
    return NextResponse.json({
      participants: participantsByRoom,
      ...(Object.keys(states).length ? { workspace_states: states } : {}),
      ...(staleRooms.length ? { unavailable: staleRooms } : {}),
      ...(Object.keys(views).length ? { visibility: views } : {}),
      ...(Object.keys(headcounts).length ? { headcounts } : {}),
      ...(admitted.size ? { admitted: [...admitted] } : {}),
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return fail(500, "PARTICIPANTS_READ_FAILED", "Room activity unavailable", "Couldn’t refresh room activity.", "Try again or contact the operator.");
  }
}

