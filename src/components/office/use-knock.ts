"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getKnockStatus, knockOnOffice, withdrawKnock } from "@/actions/knocks";
import { KNOCK_NOT_FOUND } from "@/lib/doors";
import { playChatSound } from "@/lib/audio/chat-sounds";
import { createPollGate } from "@/lib/poll-gate";

/** How often a waiting knocker checks for an answer; matches the open chat thread. */
const KNOCK_POLL_MS = 3000;
/** How long "Not right now" stays on the card before it goes back to normal. */
const DECLINED_NOTICE_MS = 6000;

export type KnockState =
  | { phase: "idle" }
  | { phase: "knocking" }
  | { phase: "waiting"; knockId: string }
  | { phase: "declined" }
  | { phase: "lapsed" }
  | { phase: "error"; message: string };

/**
 * Knock on one office and follow the answer. `onAdmitted` runs when the door
 * lets you in, whether straight away (it was open, or you were let in before)
 * or once the tenant accepts.
 *
 * A lapsed knock says "No answer" and leaves the knock button ready: ignoring
 * a knock costs the tenant nothing, but the knocker should not be left
 * waiting on a screen that never changes, and "No answer" is not "No".
 */
export function useKnock(officeId: string, onAdmitted: () => void) {
  const [state, setState] = useState<KnockState>({ phase: "idle" });
  // The latest callback without restarting the poll each render.
  const admitted = useRef(onAdmitted);
  useEffect(() => {
    admitted.current = onAdmitted;
  }, [onAdmitted]);
  // False once this card or screen is gone, or follows another office: a
  // knock answered after you moved on must not pull you into that office.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, [officeId]);

  const knock = useCallback(async () => {
    setState({ phase: "knocking" });
    let result: Awaited<ReturnType<typeof knockOnOffice>>;
    try {
      result = await knockOnOffice(officeId);
    } catch {
      if (!live.current) return;
      // A dropped connection must not leave the button stuck on "Knocking".
      setState({ phase: "error", message: "Couldn't reach the server. Try again." });
      return;
    }
    if (!live.current) return;
    if (!result.success || !result.data) {
      setState({ phase: "error", message: result.error ?? "Could not knock" });
      return;
    }
    if (result.data.state === "enter") {
      setState({ phase: "idle" });
      admitted.current();
      return;
    }
    // Your own knock, heard as feedback. It sounds whether the room is
    // occupied or empty, so it never tells you who is inside.
    playChatSound("knock", { self: true });
    setState({ phase: "waiting", knockId: result.data.knockId! });
  }, [officeId]);

  const withdraw = useCallback(async () => {
    if (state.phase !== "waiting") return;
    const { knockId } = state;
    try {
      const result = await withdrawKnock(knockId);
      if (!live.current) return;
      if (!result.success) {
        // Too late to take back: it was answered first. If that answer was
        // yes, go in rather than throw the admission away.
        const status = await getKnockStatus(knockId);
        if (!live.current) return;
        if (status.success && status.data?.status === "accepted") {
          setState({ phase: "idle" });
          admitted.current();
          return;
        }
      }
    } catch {
      // Still waiting, so it can be taken back again.
      return;
    }
    setState({ phase: "idle" });
  }, [state]);

  const knockId = state.phase === "waiting" ? state.knockId : null;
  useEffect(() => {
    if (!knockId) return;
    let cancelled = false;
    const gate = createPollGate();
    const check = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      const token = gate.begin();
      if (token === null) return;
      try {
        const result = await getKnockStatus(knockId);
        if (cancelled || !gate.isCurrent(token)) return;
        // The knock is gone (its office was deleted, or you left the
        // workspace): nothing is waiting at any door, so stop waiting.
        if (!result.success && result.error === KNOCK_NOT_FOUND) {
          setState({ phase: "idle" });
          return;
        }
        if (!result.success || !result.data) return;
        switch (result.data.status) {
          case "accepted":
            setState({ phase: "idle" });
            admitted.current();
            break;
          case "declined":
            setState({ phase: "declined" });
            break;
          case "lapsed":
            setState({ phase: "lapsed" });
            break;
          case "withdrawn":
            setState({ phase: "idle" });
            break;
          case "waiting":
            break;
        }
      } catch {
        // Unreachable for now: still waiting, so look again next tick.
      } finally {
        gate.end(token);
      }
    };
    const timer = window.setInterval(() => void check(), KNOCK_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [knockId]);

  const declined = state.phase === "declined";
  useEffect(() => {
    if (!declined) return;
    const timer = window.setTimeout(() => setState({ phase: "idle" }), DECLINED_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [declined]);

  return { state, knock, withdraw };
}
