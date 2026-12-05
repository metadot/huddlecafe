"use client";

import { useState, useSyncExternalStore } from "react";
import { BellRing, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  dismissPushPrompt,
  enablePush,
  pushPromptDismissed,
  pushState,
  subscribeToPushState,
} from "@/lib/push/client";

/** This browser's notification state. The server always renders "unsupported". */
export function usePushState() {
  return useSyncExternalStore(subscribeToPushState, pushState, () => "unsupported" as const);
}

/**
 * A one-time invitation in the messages list, where the reason for it is on
 * screen. The browser's own prompt only appears after a click here (or in the
 * account menu), never on page load.
 */
export function PushPrompt() {
  const state = usePushState();
  // The dismissal lives in this browser only, so the server says "dismissed".
  const dismissed = useSyncExternalStore(subscribeToPushState, pushPromptDismissed, () => true);
  const [error, setError] = useState<string | null>(null);

  if (error) {
    return <div role="status" className="mx-2 mb-2 rounded-row border border-line bg-raised px-3 py-2 text-[12px] leading-5 text-ink-2">
      <p>{error}</p>
      <Button variant="ghost" className="mt-1 h-7 px-2 text-[12px] text-ink-2 hover:bg-raised-hover hover:text-ink" onClick={() => setError(null)}>Dismiss</Button>
    </div>;
  }
  if (dismissed || (state !== "off" && state !== "working")) return null;
  if (typeof Notification !== "undefined" && Notification.permission !== "default") return null;

  const close = () => dismissPushPrompt();
  return <div className="mx-2 mb-2 flex gap-2.5 rounded-row border border-line bg-raised px-3 py-2.5 text-[12px] leading-5">
    <BellRing aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-accent-text" />
    <div className="min-w-0 flex-1">
      <p className="text-ink-2">Get a notification when someone messages you and Huddle Cafe isn&apos;t open.</p>
      <div className="mt-2 flex gap-1.5">
        <Button className="h-7 px-2.5 text-[12px]" disabled={state === "working"}
          onClick={async () => { const failure = await enablePush(); if (failure) setError(failure); }}>
          {state === "working" ? "Turning on…" : "Turn on"}
        </Button>
        <Button variant="ghost" className="h-7 px-2.5 text-[12px] text-ink-2 hover:bg-raised-hover hover:text-ink" onClick={close}>Not now</Button>
      </div>
    </div>
    <button type="button" aria-label="Dismiss" onClick={close}
      className="-mr-1 -mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-ink-3 hover:bg-raised-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent-text">
      <X aria-hidden className="h-3.5 w-3.5" />
    </button>
  </div>;
}
