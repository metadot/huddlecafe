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
  /** Take back a sound this switch published (the share stopped meanwhile). */
  withdrawAudio(track: MediaStreamTrack): Promise<unknown>;
}

/**
 * "switched-without-sound": the picture moved, its sound could not follow and
 * the old sound was withdrawn. "switched-old-sound-kept": the picture moved,
 * but the old sound could not be withdrawn either, so it may still be heard.
 * "unchanged": the swap failed and the screen shared before is still shared.
 */
export type ScreenSwitch = "switched" | "switched-without-sound" | "switched-old-sound-kept" | "unchanged" | "not-sharing";

/**
 * Ask the browser for a new screen and put it in place of the current one.
 * The picker's own errors (a Cancel, a system block) go to the caller, which
 * knows which deserve a word. `current` is asked again after every step: the
 * share can stop while the picker is open or while the switch is under way,
 * and a capture swapped into a share that is gone has nobody to stop it.
 */
export async function switchScreen(
  current: () => ScreenShareNow | null,
  pick: () => Promise<MediaStream>
): Promise<ScreenSwitch> {
  // Nothing to switch: do not open the picker to capture for nobody.
  if (!current()) return "not-sharing";
  const picked = await pick();
  // Tracks handed to a share that is still live are LiveKit's to stop; the
  // rest are ours.
  const adopted = new Set<MediaStreamTrack>();
  const release = () => picked.getTracks().forEach((track) => { if (!adopted.has(track)) track.stop(); });
  const [video] = picked.getVideoTracks();
  const [audio] = picked.getAudioTracks();
  const share = current();
  const same = () => share !== null && current()?.screen === share.screen;
  try {
    if (!share || !video) return "not-sharing";
    // userProvidedTrack: false hands the new capture to LiveKit, which stops
    // the old one and stops this one when the share ends.
    try {
      await share.screen.replaceTrack(video, { userProvidedTrack: false });
    } catch (error) {
      if (!same()) return "not-sharing";
      // The old picture is still the one being shared.
      console.warn("Couldn't switch the shared screen:", error);
      return "unchanged";
    }
    if (!same()) return "not-sharing";
    adopted.add(video);
    // The picture is switched. Its sound follows if it can; a failure there
    // must not take the picture down, nor leave the old sound playing.
    try {
      if (audio && share.screenAudio) {
        await share.screenAudio.replaceTrack(audio, { userProvidedTrack: false });
        if (!same()) return "not-sharing";
        adopted.add(audio);
      } else if (audio) {
        await share.publishAudio(audio);
        if (!same()) {
          // Stopped while the sound was on its way: no sound without a picture.
          await share.withdrawAudio(audio).catch(() => {});
          return "not-sharing";
        }
        adopted.add(audio);
      } else if (share.screenAudio) {
        await share.unpublishAudio();
      }
    } catch (error) {
      // The share stopped under the switch: that is why the step failed.
      if (!same()) return "not-sharing";
      console.warn("Switched the shared screen, but not its sound:", error);
      if (share.screenAudio) {
        try {
          await share.unpublishAudio();
        } catch {
          return "switched-old-sound-kept";
        }
      }
      // A silent new screen lost nothing: its old sound is gone, as wanted.
      return audio ? "switched-without-sound" : "switched";
    }
    return "switched";
  } finally {
    release();
  }
}
