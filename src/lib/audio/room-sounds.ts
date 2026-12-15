/**
 * Cues for what other people do in the room you are in. Your own entry, exit and
 * media changes already have theirs in the call provider; these reuse the same tones
 * so that someone else arriving sounds like you arriving.
 *
 * Silent while you are deafened (you asked not to hear the room), and through a
 * reconnect: LiveKit replays everyone already inside as leaving and arriving again,
 * which is not anyone coming or going.
 */
import { ConnectionState, RoomEvent, Track } from "livekit-client";
import type { LocalParticipant, RemoteParticipant, Room, TrackPublication } from "livekit-client";
import { playSound, type SoundType } from "./sounds";

const VIEW_TOPIC = "huddlecafe.screen-viewed";
const VIEW_BURST_MS = 1500;

/** A best-effort cue for just the presenter. The share SID expires with that share. */
export function announceScreenView(viewer: LocalParticipant, presenter: string, trackSid: string) {
  if (!presenter || viewer.identity === presenter || !trackSid) return;
  void viewer.publishData(new TextEncoder().encode(trackSid), {
    topic: VIEW_TOPIC,
    destinationIdentities: [presenter],
    reliable: true,
  }).catch(() => {}); // Losing a cue must never interrupt the video.
}

export interface RoomSoundOptions {
  /** Read at the moment of the event, so a deafen in between counts. */
  deafened: () => boolean;
  play?: (sound: SoundType) => void;
}

/** Listen to `room` and play its cues. Returns the function that stops listening. */
export function attachRoomSounds(room: Room, { deafened, play = playSound }: RoomSoundOptions): () => void {
  let listening = true;
  // True from the moment the room is (back) up until the events LiveKit buffered while it
  // was down have been replayed. A full reconnect re-announces everyone already inside and
  // their tracks in one synchronous burst right after the state turns Connected; none of
  // that is anyone arriving.
  let settling = false;
  const cue = (sound: SoundType) => {
    if (!listening || settling || room.state !== ConnectionState.Connected || deafened()) return false;
    play(sound);
    return true;
  };
  const stateChanged = (state: ConnectionState) => {
    if (state !== ConnectionState.Connected) return;
    settling = true;
    queueMicrotask(() => { settling = false; });
  };
  const arrived = () => cue("join");
  // Leaving and dropping out sound the same: either way they are no longer there. Judged a
  // moment later, because a full reconnect unwinds every participant while the room still
  // says Connected and only then switches to Reconnecting.
  const departed = () => queueMicrotask(() => cue("leave"));
  // Only a screen share is news; their camera and mic come and go all call long.
  const published = (publication: TrackPublication) => {
    if (publication.source === Track.Source.ScreenShare) cue("screenShareOn");
  };
  // Peers can send arbitrary data. Only ring for our current share, and
  // coalesce a burst when several people see the first frame together.
  let lastView: { trackSid: string; time: number } | undefined;
  const viewed = (payload: Uint8Array, sender?: RemoteParticipant, _kind?: unknown, topic?: string) => {
    if (topic !== VIEW_TOPIC || !sender || payload.length > 128 || sender.identity === room.localParticipant.identity) return;
    const share = room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
    if (!share || share.isMuted || share.trackSid !== new TextDecoder().decode(payload)) return;
    const now = performance.now();
    if (lastView?.trackSid === share.trackSid && now - lastView.time < VIEW_BURST_MS) return;
    if (cue("screenViewed")) lastView = { trackSid: share.trackSid, time: now };
  };
  room.on(RoomEvent.DataReceived, viewed);
  room.on(RoomEvent.ConnectionStateChanged, stateChanged);
  room.on(RoomEvent.ParticipantConnected, arrived);
  room.on(RoomEvent.ParticipantDisconnected, departed);
  room.on(RoomEvent.TrackPublished, published);
  return () => {
    listening = false;
    room.off(RoomEvent.DataReceived, viewed);
    room.off(RoomEvent.ConnectionStateChanged, stateChanged);
    room.off(RoomEvent.ParticipantConnected, arrived);
    room.off(RoomEvent.ParticipantDisconnected, departed);
    room.off(RoomEvent.TrackPublished, published);
  };
}
