"use client";

import { MicOff } from "lucide-react";

import { useTalkingWhileMuted } from "./use-talking-while-muted";
import { useVoicePanel } from "./voice-panel-context";

/**
 * "You're muted" when you talk into a muted microphone (helpdesk-1960). It
 * belongs to the call, not to a page: the call goes on from Messages or any
 * other page, and so does talking to a room that cannot hear you.
 */
export function MutedTalkAlert() {
  const voice = useVoicePanel();
  const talking = useTalkingWhileMuted(voice.deafened);
  if (!talking) return null;
  return (
    <div
      role="alert"
      className="fixed bottom-24 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-md border border-shut/50 bg-canvas px-4 py-2 text-base font-medium text-shut shadow-lg"
    >
      <MicOff aria-hidden className="h-5 w-5" />
      <span>You&apos;re muted. Nobody can hear you.</span>
      <button
        type="button"
        onClick={voice.toggleMicrophone}
        className="rounded-sm border border-line bg-surface px-3 py-1 text-sm text-ink hover:bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
      >
        Unmute
      </button>
    </div>
  );
}
