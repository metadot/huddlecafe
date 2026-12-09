"use client";

import { useEffect, useRef, useState } from "react";
import { answerKnock, getKnocksAtMyDoor } from "@/actions/knocks";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { playChatSound, primeChatSounds } from "@/lib/audio/chat-sounds";
import { KNOCK_NOT_FOUND, KNOCK_NOT_WAITING } from "@/lib/doors";
import { newArrivals, setWaitingKnocks } from "@/lib/knock-count";
import { createPollGate } from "@/lib/poll-gate";
import { AnimatePresence, motion } from "motion/react";
import { popVariants } from "@/lib/motion";

/** How often to look for knocks at your doors; matches the unread summaries. */
const INBOX_POLL_MS = 5000;
/** More than this many waiting is a crowd; the rest are counted, not listed. */
const SHOWN = 3;

type Knock = {
  knockId: string;
  workspaceName: string;
  knockerId: string;
  knockerName: string;
  knockerAvatarUrl: string | null;
};

/**
 * Knocks waiting at your doors, wherever you are in the app. Mounted in the
 * main layout rather than on the floor, because the person being knocked on is
 * usually in their own office, on a call.
 *
 * Unlike the rest of the app's polling, this keeps going while the tab is
 * hidden. A knock lives for ten minutes, and someone who has switched to their
 * editor mid-call is exactly who it needs to reach: the title badge and the
 * sound are how it gets to them. Web push deliberately skips anyone with a tab
 * open, so without this a knock would wait unseen until it lapsed.
 */
export function KnockInbox() {
  const [knocks, setKnocks] = useState<Knock[]>([]);
  const [answering, setAnswering] = useState<Set<string>>(new Set());
  // Why the last answer to a knock was refused, shown on its card.
  const [refused, setRefused] = useState<{ knockId: string; message: string } | null>(null);
  // Null until the first look, so knocks already waiting on load are not news.
  const seen = useRef<Set<string> | null>(null);
  // Knocks answered here, so a look that started before the answer cannot
  // put them back on screen.
  const answered = useRef<Set<string>>(new Set());

  useEffect(() => {
    // A knock is found by a timer, never by a click, so the sound has to be
    // unlocked by the person's own first click or key press beforehand.
    primeChatSounds();
    let cancelled = false;
    const gate = createPollGate();
    const look = async () => {
      if (cancelled) return;
      const token = gate.begin();
      if (token === null) return;
      try {
        const result = await getKnocksAtMyDoor();
        if (cancelled || !gate.isCurrent(token) || !result.success || !result.data) return;
        const waiting = result.data.filter((knock) => !answered.current.has(knock.knockId));
        const ids = waiting.map((knock) => knock.knockId);
        if (newArrivals(seen.current, ids).length > 0) playChatSound("knock");
        seen.current = new Set(ids);
        setKnocks(waiting);
      } catch {
        // Unreachable for now (a restart, a dropped connection): keep what is
        // on screen and look again on the next tick.
      } finally {
        gate.end(token);
      }
    };
    void look();
    const timer = window.setInterval(() => void look(), INBOX_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  // The tab badge follows what is on screen.
  useEffect(() => {
    setWaitingKnocks(knocks.length);
    return () => setWaitingKnocks(0);
  }, [knocks.length]);

  const answer = async (knockId: string, accept: boolean) => {
    setAnswering((current) => new Set(current).add(knockId));
    setRefused(null);
    try {
      const result = await answerKnock(knockId, accept);
      // Answered, or no longer answerable (it lapsed, was taken back, or its
      // office is gone): either way it is gone from the door.
      if (result.success || result.error === KNOCK_NOT_WAITING || result.error === KNOCK_NOT_FOUND) {
        answered.current.add(knockId);
        setKnocks((current) => current.filter((knock) => knock.knockId !== knockId));
      } else {
        setRefused({ knockId, message: result.error ?? "Could not answer that knock" });
      }
    } catch {
      // Unreachable: the knock stays, with its buttons back, to answer again.
      setRefused({ knockId, message: "Couldn't reach the server. Try again." });
    } finally {
      setAnswering((current) => {
        const next = new Set(current);
        next.delete(knockId);
        return next;
      });
    }
  };

  return (
    <div
      role="region"
      aria-label="Knocks at your door"
      aria-live="polite"
      className="pointer-events-none fixed left-1/2 top-3 z-50 w-[min(26rem,calc(100vw-1.5rem))] -translate-x-1/2 space-y-2"
    >
      <AnimatePresence initial={false}>
      {knocks.slice(0, SHOWN).map((knock) => {
        const busy = answering.has(knock.knockId);
        return (
          <motion.div
            layout
            variants={popVariants}
            initial="hidden"
            animate="visible"
            exit="exit"
            key={knock.knockId}
            className="pointer-events-auto flex items-center gap-3 rounded-panel border border-line bg-raised p-3 shadow-pop"
          >
            <PresenceAvatar
              size="md"
              name={knock.knockerName}
              seed={knock.knockerId}
              avatarUrl={knock.knockerAvatarUrl}
              ring="ring-raised"
            />
            <p className="min-w-0 flex-1 text-[13px] leading-5 text-ink-2">
              <span className="font-semibold text-ink">{knock.knockerName}</span> is at your door
              <span className="block truncate text-[12px] text-ink-3">in {knock.workspaceName}</span>
              {refused?.knockId === knock.knockId ? (
                <span role="alert" className="mt-1 block text-[12px] text-shut">
                  {refused.message}
                </span>
              ) : null}
            </p>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => void answer(knock.knockId, false)}
                className="h-8 rounded-row px-2.5 text-[12px] font-medium text-ink-2 transition-[transform,background-color,color] duration-100 active:scale-[0.96] hover:bg-raised-hover hover:text-ink disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent-text"
              >
                Not now
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void answer(knock.knockId, true)}
                className="h-8 rounded-row bg-accent px-3 text-[12px] font-medium text-accent-ink transition-[transform,background-color] duration-100 active:scale-[0.96] hover:bg-accent-hover disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
              >
                Let in
              </button>
            </div>
          </motion.div>
        );
      })}
      </AnimatePresence>
      {knocks.length > SHOWN ? (
        <p className="px-1 text-center text-[12px] text-ink-3">and {knocks.length - SHOWN} more at your door</p>
      ) : null}
    </div>
  );
}
