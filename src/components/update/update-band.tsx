"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { callHere, subscribeToCallHere, watchForUpdate } from "@/lib/update-check";

/**
 * "New version available. Reload now", across the top of the app, when the
 * server runs another build than this tab loaded. It takes the install band's
 * place (`children`) and its layout rules (globals.css). It never reloads by
 * itself: that would drop a call or lose what someone is writing.
 *
 * `build` is the commit the page was rendered with, or null for a build that
 * names none (`make dev`), which is never told to reload.
 */
export function UpdateBand({ build, children }: { build: string | null; children?: ReactNode }) {
  // What this tab loaded: a later render of the layout must not change it.
  const [loaded] = useState(build);
  const [available, setAvailable] = useState(false);
  const inCall = useSyncExternalStore(subscribeToCallHere, callHere, () => false);
  useEffect(() => (loaded ? watchForUpdate(loaded, setAvailable) : undefined), [loaded]);

  return <>
    {/* Always in the page, so a screen reader hears the message arrive. */}
    <div role="status" className="contents">
      {available ? <div data-install-band data-update-band
        className="install-band flex items-center gap-2.5 border-b border-line bg-surface pl-3 pr-1.5 text-[13px]">
        <RefreshCw aria-hidden className="h-4 w-4 shrink-0 text-ink-2" />
        {/* Two short lines fit a phone; cut short, the warning would be lost. */}
        <p className="min-w-0 flex-1 leading-4 text-ink-2">
          <span className="font-medium text-ink">New version available.</span>
          {inCall ? " Reloading drops your call." : null}
        </p>
        <Button size="sm" className="h-7 px-2.5 text-[12px]" onClick={() => window.location.reload()}>Reload now</Button>
      </div> : null}
    </div>
    {/* Hidden, not removed: its open steps (a dialog, outside this box) stay open. */}
    <div className={available ? "hidden" : "contents"}>{children}</div>
  </>;
}
