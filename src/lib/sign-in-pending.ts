/**
 * The address a sign-in code was sent to, kept in this browser for as long as
 * the code lasts. An installed app on an iPhone may be restarted while the
 * person is in their mail, so the sign-in screen must bring the code box back.
 */
export const PENDING_KEY = "huddlecafe.signin-email";
export const PENDING_MS = 15 * 60 * 1000;

export function readPending(now: number = Date.now()): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "null") as { email?: unknown; at?: unknown } | null;
    if (typeof saved?.email === "string" && typeof saved.at === "number" && now - saved.at >= 0 && now - saved.at < PENDING_MS) return saved.email;
  } catch {
    // Storage refused or garbled: ask for the address again.
  }
  return null;
}

export function writePending(email: string | null, now: number = Date.now()): void {
  try {
    if (email) localStorage.setItem(PENDING_KEY, JSON.stringify({ email, at: now }));
    else localStorage.removeItem(PENDING_KEY);
  } catch {
    // A window that refuses storage still signs in; it only forgets the address on a restart.
  }
}
