import { safeRedirectPath } from "./redirect";

/**
 * The address a sign-in code was sent to, kept in this browser for as long as
 * the code lasts. An installed app on an iPhone may be restarted while the
 * person is in their mail, so the sign-in screen must bring the code box back.
 */
export const PENDING_KEY = "huddlecafe.signin-email";
export const PENDING_MS = 15 * 60 * 1000;

export type PendingSignIn = { email: string; at: number; redirect: string | null; resent: boolean };

export function readPending(now: number = Date.now()): PendingSignIn | null {
  try {
    const saved = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "null") as Partial<PendingSignIn> | null;
    if (typeof saved?.email === "string" && saved.email && typeof saved.at === "number" &&
        now - saved.at >= 0 && now - saved.at < PENDING_MS) {
      return { email: saved.email, at: saved.at, redirect: safeRedirectPath(saved.redirect), resent: saved.resent === true };
    }
    if (saved) localStorage.removeItem(PENDING_KEY);
  } catch {
    // Storage refused or garbled: ask for the address again.
  }
  return null;
}

export function writePending(pending: PendingSignIn | null): void {
  try {
    if (pending) localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    else localStorage.removeItem(PENDING_KEY);
  } catch {
    // A window that refuses storage still signs in; it only forgets the address on a restart.
  }
}
