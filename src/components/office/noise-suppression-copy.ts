import type { NoiseSuppressionStatus } from "@/lib/audio/noise-suppression";

/**
 * What each state tells the person, naming the outcome rather than the model.
 * "Couldn't start" says reload because the likeliest cause is a tab that was
 * open across a deploy, which asks for asset names the deploy removed.
 */
export const NOISE_SUPPRESSION_COPY: Record<Exclude<NoiseSuppressionStatus, "unsupported">, string> = {
  off: "Off. Others hear your microphone as it is.",
  loading: "Getting ready… 11 MB, first call only. You’re heard normally meanwhile.",
  waiting: "Click anywhere to start noise suppression. You’re heard normally meanwhile.",
  on: "On. Typing and barking are removed before anyone hears them.",
  paused: "Paused: this computer couldn’t keep up. Using your browser’s basic filter. Turn off and on to try again.",
  failed: "Couldn’t start noise suppression. Using your browser’s basic filter. Reload the page to try again.",
};
