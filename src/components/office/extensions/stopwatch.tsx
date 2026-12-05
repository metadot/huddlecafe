"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { restoreRoomFocus } from "./restore-focus";
import { Button } from "@/components/ui/button";
import { commandStopwatch } from "@/actions/room-extensions";
import {
  elapsedMs,
  anchorStopwatchClock,
  formatElapsed,
  transitionStopwatch,
} from "@/lib/room-extensions/stopwatch";
import { mutationDeadline, type RoomFeed } from "@/lib/room-extensions/feed";
import type {
  RoomExtensionsSnapshot,
  StopwatchCommand,
  StopwatchState,
} from "@/lib/room-extensions/types";
const INITIAL: StopwatchState = {
  accumulatedMs: 0,
  startedAtMs: null,
  revision: 0,
};
export function ExtensionStopwatch({
  snapshot,
  feed,
  authority = 0,
  stale = false,
  preview = false,
  readOnly = false,
}: {
  snapshot?: RoomExtensionsSnapshot;
  feed?: RoomFeed;
  authority?: number;
  stale?: boolean;
  preview?: boolean;
  readOnly?: boolean;
}) {
  const [local, setLocal] = useState(INITIAL),
    [pending, setPending] = useState(false),
    [notice, setNotice] = useState(""),
    [unknown, setUnknown] = useState(false),
    [display, setDisplay] = useState("00:00");
  const alive = useRef(true);
  const clock = useRef<ReturnType<typeof anchorStopwatchClock> | null>(null);
  const heldFocus = useRef(false);
  const controls = preview || snapshot?.canControl;
  useLayoutEffect(
    () => () => {
      if (heldFocus.current) restoreRoomFocus();
    },
    [controls, readOnly],
  );
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const state = preview ? local : snapshot?.stopwatch;
  const now = preview ? Date.now() : snapshot?.serverNowMs;
  useEffect(() => {
    if (!state || now === undefined) return;
    const start = performance.now();
    const anchor = anchorStopwatchClock(clock.current, state, now, start);
    clock.current = anchor;
    const draw = () =>
      setDisplay(
        formatElapsed(
          elapsedMs(
            state,
            anchor.serverNowMs + (state.startedAtMs !== null ? performance.now() - start : 0),
          ),
        ),
      );
    draw();
    if (state.startedAtMs === null) return;
    const interval = setInterval(() => {
      if (!document.hidden) draw();
    }, 250);
    document.addEventListener("visibilitychange", draw);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", draw);
    };
  }, [state, now]);
  if (!state) return null;
  async function command(command: StopwatchCommand["command"]) {
    if (preview) {
      setLocal((s) => transitionStopwatch(s, command, Date.now()));
      return;
    }
    if (!snapshot || !state || !feed || pending || unknown || stale) return;
    setPending(true);
    setNotice("");
    try {
      const result = await mutationDeadline(
        commandStopwatch(snapshot.officeId, {
          command,
          expectedExtensionsRevision: snapshot.extensionsRevision,
          expectedStopwatchRevision: state.revision,
        }),
      );
      if (!alive.current) return;
      if (result.success) {
        feed.adopt(result.data, authority);
        setNotice(
          command === "start"
            ? "Stopwatch running."
            : command === "pause"
              ? "Stopwatch paused."
              : "Stopwatch reset.",
        );
      } else {
        await feed.refresh();
        if (alive.current) setNotice(result.error);
      }
    } catch {
      if (!alive.current) return;
      setUnknown(true);
      setNotice("Checking whether the stopwatch changed…");
      await feed.reconcile();
      if (alive.current)
        setNotice(
          "The last command’s outcome is uncertain. Review the current timer before another command.",
        );
    } finally {
      if (alive.current) setPending(false);
    }
  }
  return (
    <div
      className="extension-stopwatch"
      role="group"
      onFocusCapture={() => {
        heldFocus.current = true;
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          heldFocus.current = false;
      }}
      aria-label={preview ? "Preview stopwatch" : "Room stopwatch"}
    >
      <div className="extension-stopwatch-heading">
        <span className="annot">STOPWATCH</span>
        <span className="annot">
          {stale
            ? "LAST KNOWN"
            : pending
              ? "SAVING…"
              : state.startedAtMs !== null
                ? "RUNNING"
                : state.accumulatedMs
                  ? "PAUSED"
                  : "READY"}
        </span>
      </div>
      <output className="extension-time" aria-live="off">
        {display}
      </output>
      {!readOnly &&
        (controls ? (
          <div className="extension-timer-controls">
            <Button
              type="button"
              disabled={pending || stale || unknown}
              onClick={() =>
                void command(state.startedAtMs !== null ? "pause" : "start")
              }
            >
              {state.startedAtMs !== null
                ? "Pause"
                : state.accumulatedMs
                  ? "Resume"
                  : "Start"}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={pending || stale || unknown}
              onClick={() => void command("reset")}
            >
              Reset
            </Button>
          </div>
        ) : (
          <p className="text-xs text-ink-2">
            {snapshot?.controllerName
              ? `Controlled by ${snapshot.controllerName} and workspace admins`
              : "Controlled by workspace admins"}
          </p>
        ))}
      {notice && (
        <p className="extension-timer-notice text-xs text-ink-2" role="status">
          {notice}
        </p>
      )}
      {(unknown || stale) && !pending && (
        <Button
          type="button"
          variant="ghost"
          onClick={async () => {
            const current = await feed?.refresh();
            if (current?.status === "fresh") {
              setUnknown(false);
              setNotice("Current timer loaded.");
            }
          }}
        >
          Check again
        </Button>
      )}
    </div>
  );
}
