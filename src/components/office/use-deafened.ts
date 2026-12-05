"use client";

import { useEffect, useRef, useState } from "react";
import { RoomEvent } from "livekit-client";
import { useParticipants, useRoomContext } from "@livekit/components-react";
import { setDeafened } from "@/actions/deafen";
import { deafenedIdentities } from "@/lib/livekit/deafen";

/**
 * Publish this tab's deafen to the room it is in, and keep it published.
 *
 * Writes are chained, so a quick deafen–undeafen cannot land out of order
 * and leave the room reading the older one. A refused write is dropped:
 * the attribute is a courtesy copy of a local fact, and the toggle that
 * owns that fact must never block on telling anyone.
 */
export function useDeafenBroadcast(officeId: string, deafened: boolean) {
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (!officeId) return;
    chain.current = chain.current
      .then(() => setDeafened(officeId, deafened))
      .catch(() => {});
  }, [officeId, deafened]);
}

/**
 * Everyone in this room who is deafened, by identity.
 *
 * An attribute change produces no track event, so subscribe to it
 * explicitly and redraw, the way the raised hands do.
 */
export function useDeafenedIdentities(): ReadonlySet<string> {
  const room = useRoomContext();
  const participants = useParticipants();
  const [, setTick] = useState(0);

  useEffect(() => {
    const redraw = () => setTick((tick) => tick + 1);
    room.on(RoomEvent.ParticipantAttributesChanged, redraw);
    return () => {
      room.off(RoomEvent.ParticipantAttributesChanged, redraw);
    };
  }, [room]);

  return deafenedIdentities(participants);
}
