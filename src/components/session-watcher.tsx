"use client";

import { useEffect } from "react";
import { checkAuthStatus } from "@/actions/auth";
import { writePending } from "@/lib/sign-in-pending";

interface SessionWatcherProps {
  userId: string;
}

/**
 * All tabs share one session cookie, so signing in as someone else (or out)
 * in one tab silently changes who every other tab acts as. When a tab comes
 * back into view, check who is signed in and reload if it is no longer the
 * user this page was rendered for. It also checks once when the app starts,
 * which renews the sign-in (an iPhone app opened from scratch may fire no
 * focus event), and forgets the address a sign-in code was sent to: whoever
 * reaches here is signed in, and the next person must not see it.
 */
export function SessionWatcher({ userId }: SessionWatcherProps) {
  useEffect(() => {
    let isChecking = false;

    async function check() {
      if (document.visibilityState !== "visible" || isChecking) return;
      isChecking = true;
      try {
        const status = await checkAuthStatus();
        if (status.userId === userId) return;
        // Start over from the home page: the new account may not belong to
        // this workspace, and any open room connection is the old user's.
        window.location.assign(status.authenticated ? "/" : "/login");
      } catch {
        // Offline or the server is restarting; check again on the next focus.
      } finally {
        isChecking = false;
      }
    }

    writePending(null);
    void check();
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [userId]);

  return null;
}
