import { installPlatform } from "@/lib/install";

/**
 * An iPhone or iPad keeps the microphone for the whole call.
 *
 * iOS forgets the microphone permission each time a Home Screen web app
 * starts, and the first unmute then waited for its prompt and for the audio
 * to be set up, while every mute and unmute queued behind it (people waited
 * about twenty seconds). So on iOS the microphone is asked for once, as the
 * call starts, and published muted: nobody hears it until you unmute, and
 * from then on mute and unmute switch it on and off at once. iOS shows its
 * microphone indicator for as long as the call lasts.
 */
export function holdsMicrophoneForCall(nav: { userAgent?: string; platform?: string; maxTouchPoints?: number } | undefined): boolean {
  if (!nav?.userAgent) return false;
  return installPlatform({ userAgent: nav.userAgent, platform: nav.platform, maxTouchPoints: nav.maxTouchPoints }) === "ios";
}

interface MutableAudioTrack {
  mute(): Promise<unknown>;
  stop(): void;
}

/** The part of a LiveKit local participant this needs. */
export interface MicrophoneParticipant<T extends MutableAudioTrack> {
  getTrackPublication(source: "microphone"): unknown;
  publishTrack(track: T, options: { source: "microphone" }): Promise<unknown>;
}

/**
 * Ask for the microphone now and publish it muted, unless one is already
 * published (you unmuted first, or the call reconnected). A track that could
 * not be published, or whose call ended while iOS was asking (found in
 * review: `isCurrent` is false then), is stopped, so the indicator goes off.
 */
export async function publishMutedMicrophone<T extends MutableAudioTrack>(
  participant: MicrophoneParticipant<T>,
  createTrack: () => Promise<T>,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  if (!isCurrent() || participant.getTrackPublication("microphone")) return;
  const track = await createTrack();
  try {
    if (!isCurrent()) { track.stop(); return; }
    await track.mute();
    if (!isCurrent() || participant.getTrackPublication("microphone")) { track.stop(); return; }
    await participant.publishTrack(track, { source: "microphone" });
  } catch (error) {
    track.stop();
    throw error;
  }
}
