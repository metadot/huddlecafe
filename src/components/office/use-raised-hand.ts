"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { RoomEvent } from "livekit-client";
import { useLocalParticipant, useParticipants, useRoomContext } from "@livekit/components-react";
import { setRaisedHand } from "@/actions/hands";
import { firstToLapse, HAND_RAISE_MS, raisedAtFrom, raisedHands } from "@/lib/livekit/hands";

/**
 * How long what we asked for speaks for the hand, before the attribute does.
 * Long enough for the server's answer and LiveKit's broadcast of it to arrive
 * in either order, short enough that a lost broadcast corrects itself.
 */
const INTENT_TTL_MS = 5000;

/** How long a refused change keeps saying so, with no further attempt. */
const HAND_ERROR_TTL_MS = 15000;

export interface RaisedHand {
  identity: string;
  name: string;
  raisedAt: number;
  isOwn: boolean;
}

/**
 * Raising a hand in the room you are in.
 *
 * The hand is a participant attribute written by the server
 * (`src/actions/hands.ts`), so everyone in the room sees it the moment LiveKit
 * broadcasts the change and it leaves with the connection;
 * `src/lib/livekit/hands.ts` explains why it is not a table. Lowering happens
 * on its own after HAND_RAISE_MS, and every viewer reaches that moment from
 * the stored timestamp rather than waiting to be told, so a tab that stopped
 * running cannot leave a hand up for anybody else. The timers here only redraw
 * and tidy the attribute away.
 */
export function useRaisedHand(officeId: string): {
  raised: boolean;
  /** When your own hand went up, or null. */
  raisedAt: number | null;
  toggle: () => void;
  /** Take your hand down, after any change already on its way. */
  lower: () => void;
  /** Whether a raise has been sent and not yet answered. */
  raising: () => boolean;
  /** Why the last change failed, if it did. */
  error: string | null;
  /** Everyone with a hand up, first to raise first. */
  hands: RaisedHand[];
} {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const participants = useParticipants();
  /**
   * The clock this hook reads hands against, as state rather than a call to
   * `Date.now()` while rendering. Time has to be something React can see
   * change: with the React Compiler on, a value derived only from the
   * participants would be served from cache when a timer asked for a redraw,
   * and a lapsed hand would still look raised.
   */
  const [now, setNow] = useState(() => Date.now());
  const readTheClock = () => setNow(Date.now());
  /**
   * What we last asked for, until LiveKit's broadcast of it comes back.
   * The server's answer and the attribute change travel separately, so for a
   * moment after a write the attribute still shows the old state: deciding
   * the next press from it would turn "lower" into a second raise.
   *
   * Both this and the error carry the room they were made in, because walking
   * into another room keeps this hook mounted — a hand raised next door must
   * not read as raised here.
   */
  const [asked, setAsked] = useState<{ officeId: string; raisedAt: number | null } | null>(null);
  const [failure, setFailure] = useState<{ officeId: string; message: string } | null>(null);
  const intent = asked?.officeId === officeId ? asked.raisedAt : undefined;
  const error = failure?.officeId === officeId ? failure.message : null;

  // An attribute change produces no track event, so don't depend on a
  // re-render from the participant hooks: say which event matters.
  useEffect(() => {
    room.on(RoomEvent.ParticipantAttributesChanged, readTheClock);
    return () => {
      room.off(RoomEvent.ParticipantAttributesChanged, readTheClock);
    };
  }, [room]);

  const hands = raisedHands(participants, now).map(({ person, raisedAt }) => ({
    identity: person.identity,
    name: person.name || person.identity,
    raisedAt,
    isOwn: person.identity === localParticipant.identity,
  }));

  const attributeRaisedAt = raisedAtFrom(localParticipant.attributes, now);
  // Once the broadcast agrees, the two are the same value, so nothing has to
  // notice that it arrived.
  const ownRaisedAt = intent !== undefined ? intent : attributeRaisedAt;

  // Both of these lapse on their own, and on a timer that belongs to the
  // attempt rather than to the room on screen — otherwise walking next door
  // would park them, and walking back in would show a hand nobody raised
  // there, or an error from an attempt made long ago somewhere else.
  useEffect(() => {
    if (!asked) return;
    const timer = window.setTimeout(() => setAsked(null), INTENT_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [asked]);

  useEffect(() => {
    if (!failure) return;
    const timer = window.setTimeout(() => setFailure(null), HAND_ERROR_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [failure]);

  /**
   * The change on its way to the server, if any, and the room it is for: a
   * room switch neither blocks the new room's button nor sends this room's
   * queued lower to the next one. `lowerAfter` holds the raise a lower was
   * asked for behind (unmuting just after raising); the lower runs only if
   * that raise went through.
   */
  const inFlight = useRef<{ officeId: string; raise: boolean } | null>(null);
  const lowerAfter = useRef<{ officeId: string; raise: boolean } | null>(null);
  const sendRef = useRef<(office: string, raise: boolean) => void>(() => {});
  const send = useCallback((office: string, raise: boolean) => {
    const mine = { officeId: office, raise };
    inFlight.current = mine;
    setFailure(null);
    let raised = false;
    void setRaisedHand(office, raise)
      .then((result) => {
        // Hold what we asked for until the room is told; on a refusal the
        // button goes back to describing the attribute, and says why.
        if (result.success) {
          raised = raise;
          setAsked({ officeId: office, raisedAt: result.data.handRaisedAt });
        } else setFailure({ officeId: office, message: result.error });
      })
      .catch(() => setFailure({ officeId: office, message: "Your hand could not be changed. Try again." }))
      .finally(() => {
        if (inFlight.current === mine) inFlight.current = null;
        if (lowerAfter.current !== mine) return;
        lowerAfter.current = null;
        if (raised) sendRef.current(office, false);
      });
  }, []);
  useEffect(() => { sendRef.current = send; }, [send]);

  const toggle = useCallback(() => {
    if (inFlight.current?.officeId === officeId) return;
    send(officeId, ownRaisedAt === null);
  }, [send, officeId, ownRaisedAt]);

  /** Take your hand down: now, or once a raise already on its way lands. */
  const lower = useCallback(() => {
    const pending = inFlight.current?.officeId === officeId ? inFlight.current : null;
    if (pending) {
      // A lower on its way already does the job.
      if (pending.raise) lowerAfter.current = pending;
      return;
    }
    if (ownRaisedAt !== null) send(officeId, false);
  }, [send, officeId, ownRaisedAt]);

  // Every hand up has a moment when it stops being up, and nothing arrives to
  // announce it: wake once for the nearest one and draw again. A lapsed
  // attribute is deliberately left where it is rather than tidied away —
  // every reader has already stopped counting it, so clearing it would change
  // nothing anyone can see while racing a hand going straight back up.
  // The moment the first of them lapses, not how long was left when this
  // hook last read the clock: someone leaving changes which hand is soonest
  // without changing `now`, and waiting out a remaining time measured from an
  // old sample would leave the hand that is left standing well past its time.
  const nextExpiry = firstToLapse(hands);
  useEffect(() => {
    if (nextExpiry === null) return;
    // Reading the clock again is what makes the next hand's expiry a new
    // value, so waking for one hand always schedules the one after it.
    const timer = window.setTimeout(readTheClock, Math.max(0, nextExpiry - Date.now()) + 50);
    return () => window.clearTimeout(timer);
  }, [nextExpiry]);

  const raising = useCallback(() => inFlight.current?.officeId === officeId && inFlight.current.raise, [officeId]);

  return { raised: ownRaisedAt !== null, raisedAt: ownRaisedAt, toggle, lower, raising, hands, error };
}

export { HAND_RAISE_MS };
