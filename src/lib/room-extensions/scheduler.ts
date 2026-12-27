/** Fastest cadence a callback may ask for (60 fps); returning nothing means 30 fps. */
const FASTEST = 1000 / 60;
const DEFAULT = 1000 / 30;
/**
 * Frame timestamps wobble by a fraction of a millisecond. Without slack, a callback due
 * every 33.3 ms keeps landing just short on a 60 Hz display and skips a frame (a 20/30 fps stutter).
 * Slack only lets a run land early against an ideal schedule that advances by the full interval,
 * so on a 144 Hz display a 60 fps callback still averages 60 runs a second, never more.
 */
const SLACK = FASTEST / 4;
/** One cancellable frame chain per scene; idle callbacks choose a slower cadence. */
export function createSceneScheduler(
  clock = {
    request: (fn: FrameRequestCallback) => requestAnimationFrame(fn),
    cancel: (id: number) => cancelAnimationFrame(id),
  },
) {
  type Tick = (now: number, delta: number) => number | void;
  const callbacks = new Map<
    Tick,
    {
      failed: () => void;
      previous: number | null;
      /** The ideal time of the next run; `due` is that, less the slack. */
      next: number | null;
      due: number;
    }
  >();
  let active = false,
    disposed = false,
    frame: number | null = null;
  let wake: ReturnType<typeof setTimeout> | null = null;
  function request() {
    if (
      active &&
      !disposed &&
      callbacks.size &&
      frame === null &&
      wake === null
    )
      frame = clock.request(tick);
  }
  function cancel() {
    if (frame !== null) clock.cancel(frame);
    if (wake !== null) clearTimeout(wake);
    frame = null;
    wake = null;
  }
  function tick(now: number) {
    frame = null;
    if (!active || disposed) return;
    for (const [callback, entry] of [...callbacks]) {
      if (now < entry.due) continue;
      const delta =
        entry.previous === null ? 0 : Math.min(250, now - entry.previous);
      entry.previous = now;
      try {
        const interval = Math.max(FASTEST, callback(now, delta) ?? DEFAULT);
        // Keep to the ideal schedule unless the run came late (a hidden tab, a long frame).
        entry.next =
          entry.next === null || now - entry.next > FASTEST
            ? now + interval
            : entry.next + interval;
        entry.due = entry.next - SLACK;
      } catch {
        callbacks.delete(callback);
        try {
          entry.failed();
        } catch {
          /* isolate reporting */
        }
      }
    }
    const delay = Math.min(
      ...[...callbacks.values()].map((entry) => entry.due - now),
    );
    if (callbacks.size && delay > 40) {
      wake = setTimeout(() => {
        wake = null;
        request();
      }, delay - 16);
    } else request();
  }
  return {
    add(callback: Tick, failed: () => void) {
      callbacks.set(callback, {
        failed,
        previous: null,
        next: null,
        due: 0,
      });
      request();
      return () => {
        callbacks.delete(callback);
        if (!callbacks.size) cancel();
      };
    },
    setActive(value: boolean) {
      if (active === value) return;
      active = value;
      for (const entry of callbacks.values()) {
        entry.previous = null;
        entry.next = null;
        entry.due = 0;
      }
      if (!value) cancel();
      else request();
    },
    dispose() {
      disposed = true;
      cancel();
      callbacks.clear();
    },
    size: () => callbacks.size,
  };
}
export type SceneScheduler = ReturnType<typeof createSceneScheduler>;
