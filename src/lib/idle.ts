/**
 * Whether the person has stopped moving: no pointer, key or touch activity for
 * `delay` milliseconds. The room uses it to fade the meeting buttons out of a
 * call and bring them back on the next move, the way Discord does.
 *
 * It reports only changes, so a stream of pointer moves costs nothing past the
 * first. A hold (keyboard focus on the buttons, the pointer resting on them)
 * keeps it awake for as long as it lasts, and the wait starts again from the
 * moment it is released.
 */
export interface IdleTracker {
  start(): void;
  stop(): void;
  /** Something happened: wake now and start the wait again. */
  activity(): void;
  /** Keep awake while `held` is true. */
  hold(held: boolean): void;
}

type Timers = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
};

export function createIdleTracker({
  delay,
  onChange,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>) },
  inUse = () => false,
}: {
  delay: number;
  onChange: (idle: boolean) => void;
  timers?: Timers;
  /** Asked when the wait runs out: true means something is still in use, so wait again. */
  inUse?: () => boolean;
}): IdleTracker {
  let idle = false;
  let held = false;
  let running = false;
  let timer: unknown = null;

  const set = (value: boolean) => {
    if (idle === value) return;
    idle = value;
    onChange(value);
  };
  const clear = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };
  const wait = () => {
    clear();
    if (!running || held) return;
    timer = timers.setTimeout(() => {
      timer = null;
      if (inUse()) wait();
      else set(true);
    }, delay);
  };

  return {
    start() {
      running = true;
      wait();
    },
    stop() {
      running = false;
      clear();
    },
    activity() {
      if (!running) return;
      set(false);
      wait();
    },
    hold(value) {
      held = value;
      if (!running) return;
      if (held) set(false);
      wait();
    },
  };
}
