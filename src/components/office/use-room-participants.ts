"use client";

import { useEffect, useState } from "react";
import { getOfficeRoomName, MAX_ROOMS_PER_POLL } from "@/lib/livekit";
import { nextHandExpiry } from "@/lib/livekit/hands";
import type { OccupancyVisibility } from "@/lib/room-extensions/types";
import { beginWorkspaceStateRead, publishWorkspaceState, subscribeWorkspaceStates, workspaceState, workspaceStateReadCurrent } from "@/components/workspace/workspace-state-store";
import type { MemberWorkspaceState } from "@/lib/workspace-state-types";
import { createPollGate } from "@/lib/poll-gate";

export interface RoomParticipant {
  identity: string;
  name: string;
  isMicOn: boolean;
  isCameraOn: boolean;
  isScreenSharing: boolean;
  /**
   * When they raised their hand, or null. The moment rather than a yes or no,
   * so a hand lowers itself on time here too: the poll is five seconds wide,
   * which would otherwise leave a lapsed hand up for up to five seconds more.
   * Read it with `isHandRaised` from `@/lib/livekit/hands`.
   */
  handRaisedAt: number | null;
  /** Their stored photo, or their Gravatar when the email has one. */
  avatarUrl: string | null;
}

/**
 * You, as this tab knows you: which office your call is in (null when you are
 * not in one) and your own mic, camera and screen share.
 */
export interface SelfInRoom extends RoomParticipant {
  officeId: string | null;
}

/**
 * Put yourself where this tab knows you are, ahead of the poll. Polling lags
 * by up to one interval plus however long LiveKit takes to list a new
 * participant, so without this your own row stayed empty for five seconds or
 * more after you walked in.
 *
 * Only a tab that is in a call knows where you are. Then it is authoritative:
 * the server keeps you in one office at a time, so you are taken out of every
 * other room and put in that one, with your live media state, which is fresher
 * than anything the poll returned. A tab that is not in a call leaves the poll
 * alone, because you may be in a room from another tab; "this tab does not
 * know" is not "you are nowhere".
 */
export function withSelf(
  byRoom: Record<string, RoomParticipant[]>,
  self: SelfInRoom | null | undefined
): Record<string, RoomParticipant[]> {
  if (!self?.officeId) return byRoom;
  const here = getOfficeRoomName(self.officeId);
  const result: Record<string, RoomParticipant[]> = {};
  for (const [room, people] of Object.entries(byRoom)) {
    result[room] = people.filter((person) => person.identity !== self.identity);
  }
  result[here] = [
    ...(result[here] ?? []),
    {
      identity: self.identity,
      name: self.name,
      isMicOn: self.isMicOn,
      isCameraOn: self.isCameraOn,
      isScreenSharing: self.isScreenSharing,
      handRaisedAt: self.handRaisedAt,
      avatarUrl: self.avatarUrl,
    },
  ];
  return result;
}

/**
 * Who is in each of these rooms right now, keyed by LiveKit room name. See
 * `useRoomOccupancy`, which also carries number-only and presence-only views.
 */
export function useRoomParticipants(
  offices: { id: string; workspaceId?: string }[],
  self?: SelfInRoom | null
): Record<string, RoomParticipant[]> {
  return useRoomOccupancy(offices, self).people;
}

/**
 * Poll workspace room occupancy. Restricted rooms have no names: headcounts
 * holds number-only views. Presence-only rooms reveal no occupancy. The server's
 * effective visibility wins over stale office props. Pass self to show your
 * own place immediately; admission and membership remain server decisions.
 */
export function useRoomOccupancy(
  offices: { id: string; workspaceId?: string }[],
  self?: SelfInRoom | null
): { people: Record<string, RoomParticipant[]>; headcounts: Record<string, number>; admitted: ReadonlySet<string>; visibility: Record<string, OccupancyVisibility>; staleRooms: ReadonlySet<string> } {
  // One value, set together by the poll, so the people and the counts on
  // screen always come from the same answer.
  const [occupancy, setOccupancy] = useState<{
    byRoom: Record<string, RoomParticipant[]>;
    headcounts: Record<string, number>;
    visibility: Record<string, OccupancyVisibility>;
    admitted: ReadonlySet<string>;
    staleRooms: ReadonlySet<string>;
    blocked: ReadonlySet<string>;
  }>({ byRoom: {}, headcounts: {}, admitted: new Set(), visibility: {}, staleRooms: new Set(), blocked: new Set() });
  // The effect depends on the identities, not the array, so a re-rendered
  // parent does not restart the poll.
  const key = offices.map((office) => office.id).join(",");
  // Joining or leaving a room restarts the poll, which asks straight away, so
  // this tab sees who is already in the room you walked into without waiting
  // out the interval. Other people's tabs still poll on their own timer, so
  // they see you arrive up to one interval later; only webhooks would fix that.
  const workspaceKey = offices.map((office) => `${office.id}:${office.workspaceId ?? ""}`).join(",");
  const currentOffice = self?.officeId ?? null;

  /**
   * A hand lapses on its own two minutes after it went up, and nothing
   * arrives to say so; without this the room list would keep showing one
   * until the next poll happened to land, up to an interval late.
   *
   * The clock is state rather than a call to `Date.now()` while rendering,
   * because time has to be something React can see change: with the React
   * Compiler on, an expiry derived only from the poll's result — one object
   * that does not change when a hand lapses — would be served from cache, and
   * the second of two hands would never get a timer.
   */
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const ids = key ? key.split(",") : [];
    // Nothing to poll. Any leftover entries are keyed by rooms no caller asks
    // about, so they are never read.
    if (!ids.length) return;

    // The endpoint answers at most MAX_ROOMS_PER_POLL rooms per request.
    const roomNames = ids.map(getOfficeRoomName);
    const batches: string[][] = [];
    for (let index = 0; index < roomNames.length; index += MAX_ROOMS_PER_POLL) {
      batches.push(roomNames.slice(index, index + MAX_ROOMS_PER_POLL));
    }
    let cancelled = false;
    const gate = createPollGate();
    const blockedRooms = new Map<string, string>();
    const workspaceByRoom = new Map(workspaceKey.split(",").map(pair => { const [id, workspaceId] = pair.split(":"); return [getOfficeRoomName(id), workspaceId] as const; }).filter((entry) => entry[1]));
    const identity = beginWorkspaceStateRead();

    const poll = () => {
      // A response slower than the interval would otherwise land after a
      // newer one and overwrite it; a hidden tab has nobody to show it to.
      if (cancelled || document.visibilityState !== "visible") return;
      const token = gate.begin();
      if (token === null) return;
      const stateRead = beginWorkspaceStateRead([...new Set(workspaceByRoom.values())]);
      const activeBatches = batches.map((batch) => batch.filter((room) => !blockedRooms.has(room))).filter((batch) => batch.length);
      if (!activeBatches.length) { gate.end(token); return; }
      Promise.all(
        activeBatches.map((batch) =>
          fetch(`/api/livekit/participants?rooms=${batch.join(",")}`).then((response) =>
            response.ok ? response.json() : null
          )
        )
      )
        .then((results) => {
          if (cancelled || !gate.isCurrent(token) || !workspaceStateReadCurrent(stateRead) || results.some((data) => !data)) return;
          // Replace rather than merge: rooms from the workspace we just left
          // must not keep counting towards this one.
          const states: Record<string, MemberWorkspaceState> = Object.assign({}, ...results.map((data) => data.workspace_states || {}));
          for (const [room, state] of Object.entries(states)) {
            workspaceByRoom.set(room, state.id);
            publishWorkspaceState(state, stateRead);
            const latest = workspaceState(state.id);
            if (latest && latest.status !== "open") blockedRooms.set(room, state.id);
          }
          const staleRooms = new Set<string>(results.flatMap((data) => data.unavailable || []));
          setOccupancy((previous) => {
            const visibility = Object.assign({}, ...results.map((data) => data.visibility || {}));
            const byRoom = Object.assign({}, ...results.map((data) => data.participants || {}));
            const headcounts = Object.assign({}, ...results.map((data) => data.headcounts || {}));
            const admitted = new Set<string>(results.flatMap((data) => data.admitted || []));
            for (const room of blockedRooms.keys()) { delete visibility[room]; delete byRoom[room]; delete headcounts[room]; admitted.delete(room); staleRooms.delete(room); }
            for (const room of staleRooms) {
              // Current visibility and admission come from database authority,
              // even when the provider did not answer. Stale display data must
              // never restore identities/counts a newly restricted view hides.
              if (visibility[room] === "people" && previous.visibility[room] === "people" && previous.byRoom[room]) byRoom[room] = previous.byRoom[room];
              if (visibility[room] === "count" && previous.visibility[room] === "count" && previous.headcounts[room] !== undefined) headcounts[room] = previous.headcounts[room];
            }
            return { visibility, byRoom, headcounts, admitted, staleRooms, blocked: new Set(blockedRooms.keys()) };
          });
        })
        .catch((error) => {
          console.error("Failed to fetch participants:", error);
        })
        .finally(() => { gate.end(token); });
    };

    poll();
    const interval = setInterval(poll, 5000);
    const resume = () => { blockedRooms.clear(); poll(); };
    const unsubscribe = subscribeWorkspaceStates(() => {
      if (!workspaceStateReadCurrent(identity)) {
        cancelled = true; clearInterval(interval);
        setOccupancy({ byRoom: {}, headcounts: {}, visibility: {}, admitted: new Set(), staleRooms: new Set(), blocked: new Set(roomNames) });
        return;
      }
      let reopened = false;
      for (const [room, workspaceId] of workspaceByRoom) {
        const state = workspaceState(workspaceId);
        if (state && state.status !== "open") blockedRooms.set(room, workspaceId);
        else if (state?.status === "open" && blockedRooms.delete(room)) reopened = true;
      }
      setOccupancy(previous => {
        const byRoom = { ...previous.byRoom }, headcounts = { ...previous.headcounts }, visibility = { ...previous.visibility }, admitted = new Set(previous.admitted), staleRooms = new Set(previous.staleRooms);
        for (const room of blockedRooms.keys()) { delete byRoom[room]; delete headcounts[room]; delete visibility[room]; admitted.delete(room); staleRooms.delete(room); }
        return { byRoom, headcounts, visibility, admitted, staleRooms, blocked: new Set(blockedRooms.keys()) };
      });
      if (reopened) poll();
    });
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      unsubscribe();
    };
  }, [key, workspaceKey, currentOffice]);

  const people = withSelf(occupancy.byRoom, self?.officeId && occupancy.blocked.has(getOfficeRoomName(self.officeId)) ? null : self);

  // The moment itself, so the effect below sees the same number until a
  // different hand is soonest and does not re-arm for nothing.
  const expiry = nextHandExpiry(Object.values(people).flat(), now);

  useEffect(() => {
    if (expiry === null) return;
    const timer = window.setTimeout(
      // Reading the clock again is what makes the next hand's expiry a new
      // value, so waking for one hand always schedules the one after it.
      () => setNow(Date.now()),
      Math.max(0, expiry - Date.now()) + 50
    );
    return () => window.clearTimeout(timer);
  }, [expiry]);

  return { people, headcounts: occupancy.headcounts, admitted: occupancy.admitted, visibility: occupancy.visibility, staleRooms: occupancy.staleRooms };
}
