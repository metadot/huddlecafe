/**
 * Switching what you share without stopping the share (helpdesk-1970).
 *
 * Stopping and sharing again unpublishes the screen, so everyone watching
 * sees it vanish and come back. Instead the new capture replaces the old one
 * inside the same publications: LiveKit stops the old capture and moves its
 * "ended" handling to the new one, so stopping the new share from the
 * browser's own bar still ends the share as before.
 */

/** A published track whose capture can be swapped (LiveKit's LocalTrack). */
export interface SwappableTrack {
  replaceTrack(track: MediaStreamTrack, options: { userProvidedTrack: boolean }): Promise<unknown>;
}

/** The share as it stands now, or null when you are not sharing. */
export interface ScreenShareNow {
  screen: SwappableTrack;
  /** The shared sound, when the share has one. */
  screenAudio: SwappableTrack | null;
  publishAudio(track: MediaStreamTrack): Promise<unknown>;
  unpublishAudio(): Promise<unknown>;
}

export type ScreenSwitch = "switched" | "cancelled" | "not-sharing";

/**
 * Ask the browser for a new screen and put it in place of the current one.
 * `current` is read after the picker closes: the share can end while it is
 * open. Cancelling the picker is a choice, not a failure.
 */
export async function switchScreen(
  current: () => ScreenShareNow | null,
  pick: () => Promise<MediaStream>
): Promise<ScreenSwitch> {
  let picked: MediaStream;
  try {
    picked = await pick();
  } catch (error) {
    if (isCancel(error)) return "cancelled";
    throw error;
  }
  const release = () => picked.getTracks().forEach((track) => track.stop());
  const share = current();
  const [video] = picked.getVideoTracks();
  const [audio] = picked.getAudioTracks();
  if (!share || !video) {
    release();
    return "not-sharing";
  }
  try {
    // userProvidedTrack: false hands the new capture to LiveKit, which stops
    // the old one and stops this one when the share ends.
    await share.screen.replaceTrack(video, { userProvidedTrack: false });
    if (audio && share.screenAudio) await share.screenAudio.replaceTrack(audio, { userProvidedTrack: false });
    else if (audio) await share.publishAudio(audio);
    else if (share.screenAudio) await share.unpublishAudio();
  } catch (error) {
    release();
    throw error;
  }
  return "switched";
}

/** The picker was dismissed (Chrome, Safari: NotAllowedError; some: AbortError). */
function isCancel(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "NotAllowedError" || name === "AbortError";
}
