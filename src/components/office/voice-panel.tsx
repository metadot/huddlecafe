"use client";
import { MicrophoneRecovery } from "./microphone-recovery";

import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import Link from "next/link";
import { StatusMenu } from "@/components/presence/status-menu";
import { useVoicePanel } from "./voice-panel-context";
import { useCall } from "./call-provider";
import { MEDIA_TONE } from "./media-tones";
import { NoiseSuppressionGlyph } from "./noise-suppression-glyph";
import { NOISE_SUPPRESSION_COPY } from "./noise-suppression-copy";
import { isNoiseSuppressionSupported, readNoiseSuppressionPreference, type NoiseSuppressionStatus } from "@/lib/audio/noise-suppression";
import { isHandRaised } from "@/lib/livekit/hands";
import {
  Mic,
  MicOff,
  Video,
  VideoOff,
  MonitorUp,
  MonitorX,
  PhoneOff,
  Settings,
  Signal,
  Headphones,
  HeadphoneOff,
  Hand,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";

interface VoicePanelProps {
  userId: string;
  userName: string;
  userAvatarUrl: string | null;
  /** Where the cog in the user bar goes: this person's own settings. */
  userSettingsHref: string;
}

interface ControlButtonProps {
  label: string;
  /** Whether to show the active tone. */
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  /** Tone while active; idle otherwise. */
  activeTone: string;
  /** When set, the control is unavailable and its tooltip says why. */
  unavailableReason?: string;
  /** What the tooltip says when the control is available; the label otherwise. */
  tooltip?: React.ReactNode;
  /**
   * Called when a press begins (pointerdown, or a first Enter/Space keydown),
   * before its click, with the button and pointer ID for a primary press. With it set, a held
   * Enter's repeats do not click again.
   */
  onPress?: (button?: HTMLElement, pointerId?: number) => void;
  /** Called when a press ends without its click (cancelled, or focus left). */
  onPressCancel?: (pointerId?: number) => void;
  className?: string;
}

function ControlButton({
  label,
  active,
  onClick,
  icon,
  activeTone,
  unavailableReason,
  tooltip,
  onPress,
  onPressCancel,
  className,
}: ControlButtonProps) {
  const unavailable = Boolean(unavailableReason);
  let tone: string = active ? activeTone : MEDIA_TONE.idle;
  if (unavailable) tone = MEDIA_TONE.unavailable;

  // aria-disabled rather than disabled, so the tooltip can still explain why.
  // No aria-pressed: the label already names the action ("Mute microphone").
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={unavailable ? undefined : onClick}
          onPointerDown={onPress ? (event) => {
            // Secondary/context-menu presses never click this button. A second
            // touch must not replace the first finger's starting press either.
            if (event.button !== 0 || event.ctrlKey || event.isPrimary === false) return;
            onPress(event.currentTarget, event.pointerId);
          } : undefined}
          onPointerCancel={onPressCancel ? (event) => onPressCancel(event?.pointerId) : undefined}
          onBlur={onPressCancel ? () => onPressCancel() : undefined}
          onKeyDown={onPress ? (event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            // A held key repeats keydown, and each Enter repeat would click again.
            if (event.repeat) { if (event.key === "Enter") event.preventDefault(); return; }
            onPress();
          } : undefined}
          aria-disabled={unavailable || undefined}
          aria-label={label}
          className={cn(
            "flex h-9 items-center justify-center rounded-row transition-[transform,background-color,color] duration-100 active:scale-[0.94]",
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text",
            tone,
            className
          )}
        >
          {icon}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{unavailableReason ?? tooltip ?? label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * How the noise suppression button looks in each state. Working is a green
 * glyph on the usual grey: it is the normal state, so it stays quiet rather than
 * filling like a camera that is on. Not working (paused, failed) borrows the
 * door colours for "wait" and "no", and loses the sparkle, because the call is
 * then hearing the raw mic whatever the switch says.
 */
const NOISE_LOOK: Record<Exclude<NoiseSuppressionStatus, "unsupported">, { tone: string; glyphOn: boolean; pulse?: boolean }> = {
  on: { tone: "bg-raised text-open hover:bg-raised-hover", glyphOn: true },
  loading: { tone: MEDIA_TONE.idle, glyphOn: true, pulse: true },
  // Waiting is not work in progress: it needs a click, so it holds still.
  waiting: { tone: MEDIA_TONE.idle, glyphOn: true },
  off: { tone: MEDIA_TONE.idle, glyphOn: false },
  paused: { tone: "bg-raised text-ask hover:bg-raised-hover", glyphOn: false },
  failed: { tone: "bg-raised text-shut hover:bg-raised-hover", glyphOn: false },
};

/**
 * The noise suppression switch in the user bar, beside the mute button. One
 * click flips it; the tooltip says what it is doing now, in the words the mic
 * menu used to carry under its switch. Paused and failed still count as "on"
 * (the person asked for it), so a click turns it off, and a second click is
 * the retry the paused copy asks for.
 *
 * Waiting is the exception. Its copy says "Click anywhere to start", the
 * engine starts on any pointerdown or keydown in the window, and this button
 * is where the person is pointing when they read that. If the click also
 * flipped the switch, the gesture that starts noise suppression would turn it
 * off and save "off" for every later call. So a press that begins in waiting
 * asks to start (`onChange(true)`), which the engine answers by resuming from
 * inside the click: that also covers a click with no press at all (assistive
 * tech) and a window listener already spent on a press the browser did not
 * count. Whether the press began in waiting is decided when it begins, not
 * from what is on screen when the click lands: the window's pointerdown starts
 * the engine, which re-renders this button as loading well inside the
 * 80-150 ms a human click takes, and Space only clicks on keyup.
 */
export function NoiseSuppressionButton({
  status,
  inCall,
  onChange,
}: {
  status: NoiseSuppressionStatus;
  inCall: boolean;
  onChange: (on: boolean) => void;
}) {
  const press = useRef<{ waiting: boolean; pointerId?: number; cleanup?: () => void }>({ waiting: false });
  const savedOn = useSyncExternalStore(subscribeNever, readNoiseSuppressionPreference, () => true);
  useEffect(() => () => { press.current.cleanup?.(); }, []);
  function cancelPress(pointerId?: number) {
    if (pointerId !== undefined && pointerId !== press.current.pointerId) return;
    press.current.cleanup?.();
    press.current = { waiting: false };
  }
  if (status === "unsupported") return null;
  const look = NOISE_LOOK[inCall ? status : savedOn ? "on" : "off"];
  const on = status !== "off";
  const waiting = inCall && status === "waiting";
  const copy = NOISE_SUPPRESSION_COPY[status];
  let label = on ? "Turn off noise suppression" : "Turn on noise suppression";
  if (waiting) label = "Start noise suppression";
  // Outside a call there is no live status to flip, only the reason it is grey.
  if (!inCall) label = "Noise suppression";
  return (
    <>
      <ControlButton
        className="w-9 shrink-0"
        label={label}
        active
        activeTone={look.tone}
        onPress={(button, pointerId) => {
          cancelPress();
          press.current = { waiting, pointerId };
          if (!waiting || !button) return;
          // A mouse press dragged off the button and released elsewhere never
          // clicks it, fires no pointercancel and moves no focus: its release
          // landing outside is the only sign the press is over.
          const release = (event: PointerEvent) => {
            if (event.pointerId !== pointerId) return;
            // Not once: another pointer's release must leave this listener up.
            press.current.cleanup?.();
            const target = event.target as Node | null;
            if (!target || typeof target.nodeType !== "number" || !button.contains(target)) {
              cancelPress();
            }
          };
          press.current.cleanup = () => window.removeEventListener("pointerup", release, true);
          window.addEventListener("pointerup", release, true);
        }}
        onPressCancel={cancelPress}
        onClick={() => {
          const starting = waiting || press.current.waiting;
          cancelPress();
          // Starting is a no-op once the engine is running (see above).
          onChange(starting ? true : !on);
        }}
        unavailableReason={inCall ? undefined : "Join an office to use noise suppression"}
        tooltip={
          <span className="block max-w-56">
            <span className="block font-semibold">Noise suppression</span>
            <span className="block">{copy}</span>
          </span>
        }
        icon={
          <span data-noise-suppression={inCall ? status : undefined} className={cn("flex", look.pulse && "motion-safe:animate-pulse")}>
            <NoiseSuppressionGlyph on={look.glyphOn} />
          </span>
        }
      />
      {inCall ? (
        <span role="status" className="sr-only">
          Noise suppression: {copy}
        </span>
      ) : null}
    </>
  );
}

/**
 * Support is fixed; the saved preference is re-read on renders (including when
 * a call ends). Neither needs its own subscription to call runtime updates.
 */
function subscribeNever() {
  return () => {};
}

export function VoicePanel({
  userId,
  userName,
  userAvatarUrl,
  userSettingsHref,
}: VoicePanelProps) {
  const {
    state,
    hasControls,
    deafened,
    mediaError,
    reportMediaError,
    toggleMicrophone,
    toggleCamera,
    toggleScreenShare,
    toggleHand,
    toggleDeafen,
    setNoiseSuppression,
    disconnect,
  } = useVoicePanel();
  const call = useCall();
  // Phones and tablets never get noise suppression, but outside a call the
  // voice state says "off" rather than "unsupported" (nothing has asked the
  // engine yet), which would show them a grey button that vanishes once they
  // join. The browser answers on its own; the server render assumes support so
  // desktop markup matches, and a phone drops the button after hydration.
  const noiseSupported = useSyncExternalStore(subscribeNever, isNoiseSuppressionSupported, () => true);

  // The card and the mini call say the same thing, so only one of them does:
  // this one while you are looking at the room, the mini call everywhere else.
  const connected = state.connected && hasControls && call.floorOnScreen;
  const inCall = state.connected && hasControls;
  const micOn = inCall && state.micEnabled;
  const handRaised = isHandRaised(state.handRaisedAt);

  // Keep the sidebar lists clear of the fixed panel by publishing its height.
  const panelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const apply = () => {
      document.documentElement.style.setProperty(
        "--voice-panel-height",
        `${el.offsetHeight}px`
      );
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(el);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty("--voice-panel-height");
    };
  }, []);

  return (
    <div
      ref={panelRef}
      data-voice-panel
      className="fixed bottom-0 left-0 z-40 border-t border-line bg-surface/95 p-2 backdrop-blur transition-[width] duration-300 ease-in-out"
      style={{ width: "var(--voice-panel-width, calc(var(--rail-width, 5rem) + 16rem))" }}
    >
      {/* Voice connected card - grows in when we join a room */}
      {connected && (
        <div className="mb-2 rounded-panel border border-open p-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Signal aria-hidden className="h-4 w-4 shrink-0 text-open" />
              <div className="min-w-0">
                <p className="truncate text-[13px] font-semibold text-open">
                  Voice connected
                </p>
                <p className="truncate text-[11px] text-ink-3">
                  {state.officeName} / {state.workspaceName}
                </p>
              </div>
            </div>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={disconnect}
                  aria-label="Disconnect"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-row bg-raised text-ink-2 transition-[transform,background-color,color] duration-100 active:scale-[0.92] hover:bg-shut hover:text-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
                >
                  <PhoneOff className="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">Leave room</TooltipContent>
            </Tooltip>
          </div>

          {/* Quick actions */}
          <div className="mt-2 flex items-center gap-1.5">
            <ControlButton
              className="flex-1"
              label={state.cameraEnabled ? "Turn off camera" : "Turn on camera"}
              active={state.cameraEnabled}
              activeTone={MEDIA_TONE.on}
              onClick={toggleCamera}
              icon={
                state.cameraEnabled ? (
                  <Video className="h-4 w-4" />
                ) : (
                  <VideoOff className="h-4 w-4" />
                )
              }
            />
            <ControlButton
              className="flex-1"
              label={handRaised ? "Lower your hand" : "Raise your hand"}
              active={handRaised}
              activeTone={MEDIA_TONE.raised}
              onClick={toggleHand}
              icon={<Hand className="h-4 w-4" />}
            />
            <ControlButton
              className="flex-1"
              label={
                state.screenShareEnabled ? "Stop sharing" : "Share your screen"
              }
              active={state.screenShareEnabled}
              activeTone={MEDIA_TONE.on}
              onClick={toggleScreenShare}
              icon={
                state.screenShareEnabled ? (
                  <MonitorX className="h-4 w-4" />
                ) : (
                  <MonitorUp className="h-4 w-4" />
                )
              }
            />
          </div>
        </div>
      )}

      {inCall && mediaError && (
        <div
          role={call.floorOnScreen ? undefined : "alert"}
          className="mb-2 flex items-start gap-2 rounded-row border border-shut bg-raised px-2 py-1.5 text-base text-ink"
        >
          <div className="min-w-0 flex-1"><p>{mediaError}</p><MicrophoneRecovery message={mediaError} /></div>
          <button
            type="button"
            onClick={() => reportMediaError(null)}
            aria-label="Dismiss"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-sm text-shut hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-shut"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* User row: identity and presence first, call controls after. */}
      <div className="flex items-center gap-1">
        <StatusMenu userId={userId} userName={userName} userAvatarUrl={userAvatarUrl} />

        <ControlButton
          className="w-9 shrink-0"
          label={micOn ? "Mute microphone" : "Unmute microphone"}
          // Muted shows red; a live mic stays neutral.
          active={!state.micEnabled}
          activeTone={MEDIA_TONE.off}
          onClick={toggleMicrophone}
          unavailableReason={
            inCall ? undefined : "Join an office to use your microphone"
          }
          icon={
            state.micEnabled ? (
              <Mic className="h-4 w-4" />
            ) : (
              <MicOff className="h-4 w-4" />
            )
          }
        />

        <NoiseSuppressionButton
          status={noiseSupported ? state.noiseSuppression : "unsupported"}
          inCall={inCall}
          onChange={setNoiseSuppression}
        />

        <ControlButton
          className="w-9 shrink-0"
          label={deafened ? "Undeafen" : "Deafen"}
          active={deafened}
          activeTone={MEDIA_TONE.off}
          onClick={toggleDeafen}
          unavailableReason={inCall ? undefined : "Join an office to deafen"}
          icon={
            deafened ? (
              <HeadphoneOff className="h-4 w-4" />
            ) : (
              <Headphones className="h-4 w-4" />
            )
          }
        />

        <Tooltip>
          <TooltipTrigger asChild>
            <Link
              href={userSettingsHref}
              aria-label="User settings"
              className={cn(
                "flex h-9 w-9 shrink-0 items-center justify-center rounded-row transition-[transform,background-color,color] duration-100 active:scale-[0.92]",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text",
                MEDIA_TONE.idle
              )}
            >
              <Settings aria-hidden className="h-4 w-4" />
            </Link>
          </TooltipTrigger>
          <TooltipContent side="top">User settings</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}
