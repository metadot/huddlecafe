import { describeMediaError } from "./media-errors";

/** A device the user turns on and off: microphone, camera or screen share. */
export interface MediaTarget {
  readonly isEnabled: boolean;
  setEnabled(enabled: boolean): Promise<unknown>;
}

export interface MediaSyncOptions {
  /** Names the device in logs, e.g. "camera". */
  label: string;
  /** False once the user has left the room; late results are then ignored. */
  isActive: () => boolean;
  onSuccess: () => void;
  onError: (message: string) => void;
  /** The message for a failed change, or null to stay silent. */
  describeFailure: (wantedOn: boolean, error: unknown) => string | null;
  /**
   * Whether a start requested while another change was pending runs by
   * itself once that change settles. Screen sharing sets this to false: the
   * browser only opens its picker during a user click, so a queued start
   * waits for the next click instead.
   */
  replayQueuedStarts?: boolean;
}

export interface MediaSync {
  /** Whether the latest request was to turn the device on. */
  readonly wantsOn: boolean;
  /** The user clicked the button. */
  toggle: () => void;
  /** Turn the device off, e.g. the mic when deafening. */
  turnOff: () => void;
  /** Bring the device back to the latest request, e.g. after it came on unasked. */
  reconcile: () => void;
  /**
   * Run `task` as a change of its own: clicks meanwhile only update the
   * request, applied once it settles. A failed task is logged, not shown.
   */
  prepare: (task: () => Promise<unknown>) => void;
}

/**
 * Applies on/off requests one at a time, always ending on the latest one. A
 * click while a change is pending (say, behind a permission prompt) only
 * updates the request; it's applied when the pending change finishes. For
 * the mic, deafening counts as a request to turn it off, so a mic that
 * finishes turning on afterwards can't undo it.
 */
export function createMediaSync(
  target: MediaTarget,
  { label, isActive, onSuccess, onError, describeFailure, replayQueuedStarts = true }: MediaSyncOptions
): MediaSync {
  let wantsOn = false;
  let busy = false;
  // Bumped on every request, so a failed change only resets the request when
  // nothing newer has arrived.
  let revision = 0;

  function sync() {
    if (!isActive() || busy) return;
    const next = wantsOn;
    if (target.isEnabled === next) return;

    busy = true;
    const startedAt = revision;
    target
      .setEnabled(next)
      .then(() => {
        if (isActive()) onSuccess();
      })
      .catch((error: unknown) => {
        console.warn(`Failed to toggle the ${label}:`, error);
        if (!isActive()) return;
        // A failed "on" falls back to the real (off) state. A failed "off"
        // keeps the request, so a deafen still holds.
        if (next && revision === startedAt) {
          wantsOn = target.isEnabled;
        }
        const message = describeFailure(next, error);
        if (message) onError(message);
      })
      .finally(() => {
        busy = false;
        // Apply requests that arrived meanwhile. Without one, don't retry a
        // failed change on our own; the next request or reconcile will.
        if (revision === startedAt) return;
        if (wantsOn && !target.isEnabled && !replayQueuedStarts) {
          wantsOn = false;
          return;
        }
        sync();
      });
  }

  return {
    get wantsOn() {
      return wantsOn;
    },
    toggle() {
      const current = busy ? wantsOn : target.isEnabled;
      wantsOn = !current;
      revision += 1;
      sync();
    },
    turnOff() {
      wantsOn = false;
      revision += 1;
      sync();
    },
    reconcile: sync,
    prepare(task) {
      if (!isActive() || busy) return;
      busy = true;
      const startedAt = revision;
      Promise.resolve()
        .then(task)
        .catch((error: unknown) => console.warn(`Failed to prepare the ${label}:`, error))
        .finally(() => {
          busy = false;
          // Apply only a request made meanwhile; with none, the device stays as the task left it.
          if (revision !== startedAt) sync();
        });
    },
  };
}

/** The part of a LiveKit local participant the microphone sync needs. */
export interface MicrophoneTarget {
  readonly isMicrophoneEnabled: boolean;
  setMicrophoneEnabled(enabled: boolean): Promise<unknown>;
}

export type MicrophoneSync = MediaSync;

/** The media sync for the local participant's microphone. */
export function createMicrophoneSync(
  participant: MicrophoneTarget,
  options: Omit<MediaSyncOptions, "describeFailure" | "label">
): MicrophoneSync {
  return createMediaSync(
    {
      get isEnabled() {
        return participant.isMicrophoneEnabled;
      },
      setEnabled: (enabled) => participant.setMicrophoneEnabled(enabled),
    },
    {
      ...options,
      label: "microphone",
      describeFailure: (wantedOn, error) =>
        wantedOn
          ? describeMediaError("microphone", error)
          : "Couldn't mute your microphone. Others can still hear you.",
    }
  );
}
