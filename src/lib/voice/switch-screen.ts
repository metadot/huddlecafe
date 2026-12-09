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

export type ScreenSwitch = "switched" | "not-sharing";

/**
 * Ask the browser for a new screen and put it in place of the current one.
 * The picker's own errors (a Cancel, a system block) go to the caller, which
 * knows which deserve a word. `current` is asked again around every step: the
 * share can stop while the picker is open or while the switch is under way.
 */
export async function switchScreen(
  current: () => ScreenShareNow | null,
  pick: () => Promise<MediaStream>
): Promise<ScreenSwitch> {
  const picked = await pick();
  // Tracks handed to LiveKit are its to stop; only the rest are ours.
  const adopted = new Set<MediaStreamTrack>();
  const release = () => picked.getTracks().forEach((track) => { if (!adopted.has(track)) track.stop(); });
  const [video] = picked.getVideoTracks();
  const [audio] = picked.getAudioTracks();
  const share = current();
  const same = () => current()?.screen === share?.screen;
  if (!share || !video) {
    release();
    return "not-sharing";
  }
  try {
    // userProvidedTrack: false hands the new capture to LiveKit, which stops
    // the old one and stops this one when the share ends.
    await share.screen.replaceTrack(video, { userProvidedTrack: false });
    adopted.add(video);
  } catch (error) {
    release();
    throw error;
  }
  // The picture is switched. Its sound follows if it can; a failure there
  // must not take the picture down with it.
  try {
    if (!same()) return "not-sharing";
    if (audio && share.screenAudio) {
      await share.screenAudio.replaceTrack(audio, { userProvidedTrack: false });
      adopted.add(audio);
    } else if (audio) {
      await share.publishAudio(audio);
      adopted.add(audio);
      if (!same()) {
        // Stopped while the sound was on its way: no sound without a picture.
        await share.withdrawAudio(audio).catch(() => {});
        adopted.delete(audio);
        return "not-sharing";
      }
    } else if (share.screenAudio) {
      await share.unpublishAudio();
    }
  } catch (error) {
    console.warn("Switched the shared screen, but not its sound:", error);
  } finally {
    release();
  }
  return "switched";
}
