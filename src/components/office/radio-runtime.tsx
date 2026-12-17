"use client";

import { createContext, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { RoomEvent, type Room } from "livekit-client";
import { RadioSession } from "@/lib/room-radio/session";

export const RadioContext = createContext<RadioSession | null>(null);

export function useRadioRuntime(room: Room, officeId: string, sid: string, deafened: boolean, sharing: boolean) {
  const session = useMemo(() => officeId && sid
    ? new RadioSession({ officeId, participantSid: sid }) : null, [officeId, sid]);
  const pickers = useRef(0);
  const current = useRef<RadioSession | null>(null);
  useLayoutEffect(() => {
    if (!session) return;
    current.current = session;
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
  }, [room, session]);
  useLayoutEffect(() => { session?.deafen(deafened); }, [session, deafened]);
  useLayoutEffect(() => { session?.capture(sharing || pickers.current > 0); }, [session, sharing]);

  // Release audio synchronously, before the browser snapshots the current tab.
  // Keep this stable so radio changes never rebuild the voice controls.
  const beginPicker = useCallback(() => {
    pickers.current++;
    current.current?.capture(true);
    return () => {
      pickers.current--;
      current.current?.capture(pickers.current > 0 || room.localParticipant.isScreenShareEnabled);
    };
  }, [room]);
  return { session, beginPicker };
}
