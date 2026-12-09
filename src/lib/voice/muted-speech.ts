/**
 * Noticing that someone is talking while muted (helpdesk-1960), so the room
 * can tell them at once rather than after a sentence nobody heard.
 *
 * Fed the microphone's level a few times a second, it decides from how much
 * of the last moment was loud, not from one sample: speech has gaps between
 * words, and a cough or a door is one short burst. Once raised it stays up
 * through pauses between sentences, and clears after a few quiet seconds.
 * Levels are root-mean-square amplitudes, 0 to 1.
 */
export const MUTED_SPEECH = {
  /** A level at or above this is loud: well above a quiet room, below normal speech. */
  threshold: 0.03,
  /** How far back to look. */
  windowMs: 1500,
  /** Loud samples within the window that count as talking (~0.6 s of a 100 ms cadence). */
  loudSamples: 6,
  /** Quiet this long, and the alert clears. */
  quietMs: 2500,
} as const;

export function createMutedSpeechDetector({
  onChange,
  threshold = MUTED_SPEECH.threshold,
  windowMs = MUTED_SPEECH.windowMs,
  loudSamples = MUTED_SPEECH.loudSamples,
  quietMs = MUTED_SPEECH.quietMs,
}: {
  onChange: (talking: boolean) => void;
  threshold?: number;
  windowMs?: number;
  loudSamples?: number;
  quietMs?: number;
}): {
  /** One level reading, taken at `now` (ms). */
  sample(level: number, now: number): void;
  /** Forget everything, quietly (unmuted, or listening stopped). */
  reset(): void;
} {
  let loud: number[] = [];
  let talking = false;
  let lastLoud = -Infinity;
  const set = (value: boolean) => {
    if (talking === value) return;
    talking = value;
    onChange(value);
  };
  return {
    sample(level, now) {
      loud = loud.filter((at) => now - at < windowMs);
      if (level >= threshold) {
        loud.push(now);
        lastLoud = now;
      }
      if (!talking && loud.length >= loudSamples) set(true);
      else if (talking && now - lastLoud >= quietMs) set(false);
    },
    reset() {
      loud = [];
      lastLoud = -Infinity;
      talking = false;
    },
  };
}
