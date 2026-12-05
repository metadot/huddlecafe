"use client";

import { useState, useSyncExternalStore } from "react";
import {
  chatSoundsMuted,
  setChatSoundsMuted,
  subscribeToChatSounds,
} from "@/lib/audio/chat-sounds";
import { disablePush, enablePush, type PushState } from "@/lib/push/client";
import { usePushState } from "@/components/push/push-prompt";
import { sendTestNotification } from "@/actions/push";
import { cn } from "@/lib/utils";

/** One on/off row: a label, a line about it, and the switch itself. */
function SettingToggle({
  label,
  description,
  checked,
  disabled,
  onClick,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <p className="text-sm font-medium text-ink">{label}</p>
        <p className="mt-0.5 text-sm text-ink-2">{description}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          "flex h-6 w-11 shrink-0 items-center rounded-full px-0.5 transition-colors", // design-allow: a switch track is a pill
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text",
          "disabled:cursor-not-allowed disabled:opacity-50",
          checked ? "justify-end bg-accent" : "justify-start bg-line"
        )}
      >
        <span aria-hidden className={cn("h-5 w-5 rounded-full", checked ? "bg-accent-ink" : "bg-ink-3")} /> {/* design-allow: a switch knob is round */}
      </button>
    </div>
  );
}

/** Chat sounds live in this browser, so the server always renders "on". */
export function ChatSoundsSetting() {
  const muted = useSyncExternalStore(subscribeToChatSounds, chatSoundsMuted, () => false);
  return (
    <SettingToggle
      label="Chat sounds"
      description="A short cue when a message lands, and when yours is sent. Off silences them in this browser."
      checked={!muted}
      onClick={() => setChatSoundsMuted(!muted)}
    />
  );
}

// Why the switch cannot be flipped, or what it is doing, under its label.
const PUSH_HINT: Partial<Record<PushState, string>> = {
  install: "Add Huddle Cafe to your Home Screen to get these",
  denied: "Blocked in your browser's site settings",
  working: "Updating…",
};

export function NotificationsSetting() {
  const push = usePushState();
  const [pushError, setPushError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  const runTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await sendTestNotification();
      if (!result.success) {
        setTestResult(result.error);
        return;
      }
      const { attempted, delivered } = result.data;
      const browsers = (count: number) => (count === 1 ? "1 browser" : `${count} browsers`);
      if (attempted === 0) setTestResult("No browser is subscribed for your account yet. Turn notifications on in a browser first.");
      else if (delivered === attempted) setTestResult(`Accepted for ${browsers(delivered)}. Look for “Test notification” from Huddle Cafe — it shows even while this tab is in front.`);
      else if (delivered === 0) setTestResult("No browser accepted it. The subscription may have expired: turn notifications off and on again here.");
      else setTestResult(`Accepted for ${browsers(delivered)} of ${attempted}. The rest refused: turn notifications off and on again in those browsers.`);
    } catch {
      setTestResult("The test could not be sent. Please try again.");
    } finally {
      setTesting(false);
    }
  };

  if (push === "unsupported") {
    return (
      <div>
        <p className="text-sm font-medium text-ink">Message notifications</p>
        <p className="mt-0.5 text-sm text-ink-2">
          This browser cannot receive them, so there is nothing to turn on here.
        </p>
      </div>
    );
  }

  const hint = pushError ?? PUSH_HINT[push] ?? "When Huddle Cafe isn't open";
  return (
    <div>
      <SettingToggle
        label="Message notifications"
        description={hint}
        checked={push === "on"}
        disabled={push === "install" || push === "denied" || push === "working"}
        // The browser's permission prompt needs this click as its gesture.
        onClick={async () => {
          setPushError(null);
          setPushError(await (push === "on" ? disablePush() : enablePush()));
        }}
      />
      {pushError ? (
        <p role="alert" className="mt-3 border-l-2 border-shut pl-3 text-sm text-shut">
          {pushError}
        </p>
      ) : null}
      {push === "on" ? (
        <div className="mt-3">
          <button
            type="button"
            disabled={testing}
            onClick={() => void runTest()}
            className="h-8 rounded-row bg-raised px-3 text-[13px] font-medium text-ink transition-colors hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text disabled:cursor-not-allowed disabled:opacity-50"
          >
            {testing ? "Sending…" : "Send test notification"}
          </button>
          <p className="mt-1.5 text-sm text-ink-2">
            Sends one to every browser you are signed in on. Unlike a real message it is not held back while you are looking at Huddle Cafe.
          </p>
          {testResult ? (
            <p role="status" className="mt-2 text-sm text-ink-2">
              {testResult}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
