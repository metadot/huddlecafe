/**
 * Whether the server now runs another build than the one this tab loaded.
 * After a deploy an open tab keeps the old build, and some of what it asks
 * for fails until it is reloaded (docs/OPERATIONS.md).
 */
export const UPDATE_CHECK_MS = 60_000;
/** Well under the interval: a check that hangs never overlaps the next. */
export const UPDATE_CHECK_TIMEOUT_MS = 10_000;
const COMMIT = /^[0-9a-f]{7,40}$/i;

/**
 * The server's commit, or null when it cannot say: offline, restarting, the
 * updating page (503), or a build that names no commit. Null is never "new".
 */
export async function serverCommit(fetcher: typeof fetch = fetch): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS);
  try {
    const response = await fetcher("/api/health", { cache: "no-store", signal: controller.signal });
    if (!response.ok) return null;
    const body = (await response.json()) as { commit?: unknown };
    return typeof body.commit === "string" && COMMIT.test(body.commit) ? body.commit : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask now, every minute, and when the tab is looked at again; a hidden tab
 * asks nothing. `onChange` gets true when the server runs another build and
 * false when it runs this one again (a rollback). Returns the stop function.
 */
export function watchForUpdate(build: string, onChange: (available: boolean) => void, ask: () => Promise<string | null> = serverCommit): () => void {
  let stopped = false;
  let asking = false;
  const check = async () => {
    if (stopped || asking || document.visibilityState !== "visible") return;
    asking = true;
    try {
      const commit = await ask();
      if (!stopped && commit !== null) onChange(commit !== build);
    } finally {
      asking = false;
    }
  };
  const run = () => { void check(); };
  run();
  const interval = setInterval(run, UPDATE_CHECK_MS);
  document.addEventListener("visibilitychange", run);
  window.addEventListener("focus", run);
  return () => {
    stopped = true;
    clearInterval(interval);
    document.removeEventListener("visibilitychange", run);
    window.removeEventListener("focus", run);
  };
}

/** Whether this tab is in a call, for the band: it sits above the call's provider. */
let inCall = false;
const listeners = new Set<() => void>();
export function reportCallHere(value: boolean): void {
  if (inCall === value) return;
  inCall = value;
  for (const listener of listeners) listener();
}
export const callHere = () => inCall;
export function subscribeToCallHere(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
