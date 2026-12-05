import type { StopwatchCommand, StopwatchState } from "./types";
type StopwatchClock = {
  state: StopwatchState;
  serverNowMs: number;
  monotonicAt: number;
};
/** A poll may arrive late; the same running revision must not undo locally elapsed time. */
export function anchorStopwatchClock(
  previous: StopwatchClock | null,
  state: StopwatchState,
  serverNowMs: number,
  monotonicAt: number,
): StopwatchClock {
  const continuing = previous && state.startedAtMs !== null &&
    previous.state.revision === state.revision &&
    previous.state.startedAtMs === state.startedAtMs &&
    previous.state.accumulatedMs === state.accumulatedMs;
  return {
    state,
    serverNowMs: continuing
      ? Math.max(serverNowMs, previous.serverNowMs + Math.max(0, monotonicAt - previous.monotonicAt))
      : serverNowMs,
    monotonicAt,
  };
}
export function elapsedMs(state: StopwatchState, now: number): number {
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    state.accumulatedMs +
      (state.startedAtMs === null ? 0 : Math.max(0, now - state.startedAtMs)),
  );
}
export function transitionStopwatch(
  state: StopwatchState,
  command: StopwatchCommand["command"],
  now: number,
): StopwatchState {
  if (
    (command === "start" && state.startedAtMs !== null) ||
    (command === "pause" && state.startedAtMs === null) ||
    (command === "reset" &&
      state.startedAtMs === null &&
      state.accumulatedMs === 0)
  )
    return state;
  return {
    accumulatedMs: command === "reset" ? 0 : elapsedMs(state, now),
    startedAtMs: command === "start" ? now : null,
    revision: state.revision + 1,
  };
}
export function formatElapsed(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / 1000),
    seconds = String(total % 60).padStart(2, "0"),
    minutes = String(Math.floor(total / 60) % 60).padStart(2, "0");
  return total < 3600
    ? `${minutes}:${seconds}`
    : `${String(Math.floor(total / 3600)).padStart(2, "0")}:${minutes}:${seconds}`;
}
