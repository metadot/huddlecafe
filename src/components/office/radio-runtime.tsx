"use client";

import { createContext, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { ParticipantEvent, RoomEvent, Track, type Room } from "livekit-client";
import { listeningPreferences, RadioSession } from "@/lib/room-radio/session";

export const RadioContext = createContext<RadioSession | null>(null);

export function useRadioRuntime(room: Room, officeId: string, sid: string, deafened: boolean) {
  // A reconnect can replace the participant SID within the same joined office.
  // Recheck playback authority from scratch, but keep the caller's quiet/volume choice.
  const preferences = useMemo(() => officeId ? listeningPreferences() : null, [officeId]);
  const session = useMemo(() => preferences && sid
    ? new RadioSession({ officeId, participantSid: sid }, undefined, preferences) : null, [officeId, sid, preferences]);
  const pickers = useRef(0);
  const current = useRef<RadioSession | null>(null);
  // Screen audio can outlive the picture after a failed screen switch.
  const syncCapture = useCallback(() => {
    const local = room.localParticipant;
    current.current?.capture(pickers.current > 0 || local.isScreenShareEnabled ||
      !!local.getTrackPublication(Track.Source.ScreenShareAudio));
  }, [room]);
  useLayoutEffect(() => {
    if (!session) return;
    current.current = session;
    syncCapture();
    room.localParticipant.on(ParticipantEvent.LocalTrackPublished, syncCapture);
    room.localParticipant.on(ParticipantEvent.LocalTrackUnpublished, syncCapture);
    session.resume();
    const foreground = () => {
      if (!document.hidden) session.resume();
    };
    room.on(RoomEvent.DataReceived, session.hint);
    room.on(RoomEvent.Disconnected, session.dispose);
    room.on(RoomEvent.Reconnecting, session.dispose);
    window.addEventListener("pagehide", session.suspend);
    window.addEventListener("pageshow", session.resume);
    document.addEventListener("visibilitychange", foreground);
    document.addEventListener("freeze", session.suspend);
    document.addEventListener("resume", session.resume);
    return () => {
      current.current = null;
      room.localParticipant.off(ParticipantEvent.LocalTrackPublished, syncCapture);
      room.localParticipant.off(ParticipantEvent.LocalTrackUnpublished, syncCapture);
      room.off(RoomEvent.DataReceived, session.hint);
      room.off(RoomEvent.Disconnected, session.dispose);
      room.off(RoomEvent.Reconnecting, session.dispose);
      window.removeEventListener("pagehide", session.suspend);
      window.removeEventListener("pageshow", session.resume);
      document.removeEventListener("visibilitychange", foreground);
      document.removeEventListener("freeze", session.suspend);
      document.removeEventListener("resume", session.resume);
      session.dispose();
    };
  }, [room, session, syncCapture]);
  useLayoutEffect(() => { session?.deafen(deafened); }, [session, deafened]);

  // Release audio synchronously, before the browser snapshots the current tab.
  // Keep this stable so radio changes never rebuild the voice controls.
  const beginPicker = useCallback(() => {
    pickers.current++;
    current.current?.capture(true);
    return () => {
      pickers.current--;
      syncCapture();
    };
  }, [syncCapture]);
  return { session, beginPicker };
}
