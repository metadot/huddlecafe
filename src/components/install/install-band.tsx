"use client";

import { useState, useSyncExternalStore } from "react";
import { Ellipsis, EllipsisVertical, MonitorDown, Share, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  dismissInstallBand,
  installBandState,
  installGuide,
  installPlatform,
  promptInstall,
  subscribeToInstallBand,
  type InstallPlatform,
  type StepPart,
} from "@/lib/install";

const ICONS = { share: Share, "menu-vertical": EllipsisVertical, "menu-horizontal": Ellipsis, install: MonitorDown } as const;

function Part({ part }: { part: StepPart }) {
  if (typeof part === "string") return <>{part}</>;
  if ("ui" in part) return <strong className="font-medium text-ink">{part.ui}</strong>;
  const Icon = ICONS[part.icon];
  return <span className="inline-flex h-5 w-5 translate-y-[3px] items-center justify-center rounded-xs border border-line bg-raised text-ink">
    <Icon aria-hidden className="h-3.5 w-3.5" />
  </span>;
}

/** The numbered steps for one platform. */
export function InstallGuideSteps({ platform, ipad = false }: { platform: InstallPlatform; ipad?: boolean }) {
  const { steps } = installGuide(platform, { ipad });
  return <ol className="flex flex-col gap-3">
    {steps.map((step, index) => <li key={index} className="flex gap-3 text-[13px] leading-6 text-ink-2">
      <span aria-hidden className="annot mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-xs border border-line text-ink-3">{index + 1}</span>
      <span className="min-w-0">{step.map((part, partIndex) => <Part key={partIndex} part={part} />)}</span>
    </li>)}
  </ol>;
}

/**
 * A band across the top of the app, shown only in a browser tab: inside the
 * installed app there is nothing to install. Where the browser can install on
 * a click (Chrome, Edge, Android) the band has an Install button; everywhere
 * else "Show me how" opens the steps for this browser.
 */
export function InstallBand() {
  // The server cannot know how the page is displayed, so it renders nothing.
  const state = useSyncExternalStore(subscribeToInstallBand, () => installBandState(), () => "hidden" as const);
  const [guideOpen, setGuideOpen] = useState(false);
  if (state === "hidden") return null;

  const platform = installPlatform(navigator);
  const ipad = platform === "ios" && !/iPhone|iPod/.test(navigator.userAgent);
  const { device, intro } = installGuide(platform, { ipad });
  const install = async () => {
    const outcome = await promptInstall();
    // Declined, or the prompt went stale: the written steps still work.
    if (outcome !== "accepted") setGuideOpen(true);
  };

  return <>
    <div data-install-band role="region" aria-label="Install Huddle Cafe"
      className="install-band flex items-center gap-2.5 border-b border-line bg-surface pl-3 pr-1.5 text-[13px]">
      {/* Our own static icon; next/image has nothing to optimise. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/icon-192.png" alt="" width={24} height={24} className="h-6 w-6 shrink-0 rounded-xs" />
      <p className="min-w-0 flex-1 truncate text-ink-2">
        <span className="font-medium text-ink">Install Huddle Cafe on your {device}</span>
        <span className="max-md:hidden"> — its own icon and window, one click from your {device === "computer" ? "Dock or taskbar" : "Home Screen"}.</span>
      </p>
      {state === "prompt"
        ? <>
          <Button size="sm" className="h-7 px-2.5 text-[12px]" onClick={() => { void install(); }}>Install</Button>
          <Button size="sm" variant="ghost" className="h-7 px-2 text-[12px]" onClick={() => setGuideOpen(true)}>How?</Button>
        </>
        : <Button size="sm" className="h-7 px-2.5 text-[12px]" onClick={() => setGuideOpen(true)}>Show me how</Button>}
      <button type="button" aria-label="Not now" title="Not now" onClick={() => dismissInstallBand()}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-ink-3 hover:bg-raised-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent-text">
        <X aria-hidden className="h-4 w-4" />
      </button>
    </div>
    <Dialog open={guideOpen} onOpenChange={setGuideOpen}>
      <DialogContent className="max-w-md border-line bg-surface text-ink">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2.5 text-[19px]">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/icon-192.png" alt="" width={28} height={28} className="h-7 w-7 rounded-xs" />
            Install Huddle Cafe on your {device}
          </DialogTitle>
          <DialogDescription className="text-[13px] leading-5 text-ink-2">{intro}</DialogDescription>
        </DialogHeader>
        <InstallGuideSteps platform={platform} ipad={ipad} />
        {state === "prompt" && <Button className="justify-self-start" onClick={() => { setGuideOpen(false); void install(); }}>Install Huddle Cafe now</Button>}
      </DialogContent>
    </Dialog>
  </>;
}
