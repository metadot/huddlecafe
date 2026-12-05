/**
 * One request in flight at a time for a poll, without letting a lost
 * request wedge the poll forever.
 *
 * Every poll used to guard itself with a `busy` flag that only cleared
 * when its request settled. A request that never settles — the machine
 * slept, the server restarted, the connection hung — left the flag set
 * for the rest of the tab's life, so the UI kept whatever it last knew
 * (presence dots stayed green for people long gone) until a reload.
 *
 * A gate instead treats a request still in flight after
 * `REQUEST_STALE_MS` as lost: the next poll begins a fresh request, and
 * the lost one's token stops being current, so if its answer ever does
 * arrive it is dropped rather than repainting stale state.
 */
export const REQUEST_STALE_MS = 30_000;

export interface PollGate {
  /**
   * Begin a request and return its token, or null while a fresh request
   * is still in flight. `now` is injectable for tests.
   */
  begin: (now?: number) => number | null;
  /** Whether a begun request is still the latest one (its answer counts). */
  isCurrent: (token: number) => boolean;
  /**
   * Renew a request that is making progress (a multi-page refresh whose
   * pages keep landing), so staleness is measured from its last progress
   * rather than its start. A foreign token changes nothing.
   */
  touch: (token: number, now?: number) => void;
  /** Release the in-flight slot if this request still owns it. */
  end: (token: number) => boolean;
}

export function createPollGate(staleMs: number = REQUEST_STALE_MS): PollGate {
  let inFlightSince: number | null = null;
  let seq = 0;
  return {
    begin(now = Date.now()) {
      if (inFlightSince !== null && now - inFlightSince < staleMs) return null;
      inFlightSince = now;
      return ++seq;
    },
    isCurrent: (token) => token === seq,
    touch: (token, now = Date.now()) => {
      // Only a live slot renews; an ended request's late touch must not
      // resurrect it and wedge the next begin behind a phantom request.
      if (token === seq && inFlightSince !== null) inFlightSince = now;
    },
    end: (token) => {
      if (token !== seq) return false;
      inFlightSince = null;
      return true;
    },
  };
}
