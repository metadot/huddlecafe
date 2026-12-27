import { isStation, stations, RADIO_NAME, RADIO_TOPIC, type Caller, type Refusal, type Snapshot } from "./catalog";
import { createRadioGraph } from "./audio-graph";
import { defaultEqualizer, isEqualizer, readPlayerSettings, savePlayerSetting, type Equalizer, type PlayerSkin } from "./player-settings";

const clock = () => ({ wall: Date.now(), monotonic: performance.now() });
type Clock = ReturnType<typeof clock>;
const lifetime = 45_000;
const age = (start: Clock) => Math.max(Date.now() - start.wall, performance.now() - start.monotonic);

type View = {
  room: Snapshot | null;
  ready: boolean;
  enabled: boolean;
  playing: boolean;
  interrupted: boolean;
  muted: boolean;
  deafened: boolean;
  capture: boolean;
  volume: number;
  deviceVolume: boolean;
  equalizer: Equalizer;
  equalizerAvailable: boolean;
  skin: PlayerSkin;
  notice: string;
};
const initial: View = {
  room: null, ready: false, enabled: true, playing: false, interrupted: false, muted: false, deafened: false,
  capture: false, volume: 25, deviceVolume: false, notice: "",
  equalizer: defaultEqualizer, equalizerAvailable: true, skin: "classic",
};

export function listeningPreferences() {
  return { enabled: initial.enabled, muted: initial.muted, volume: initial.volume, ...readPlayerSettings() };
}

/** The room can be on air while this caller hears silence. */
export function radioAudible(view: View) {
  return view.ready && view.playing && !view.interrupted && view.enabled && !view.capture && !view.muted && !view.deafened &&
    (view.deviceVolume || view.volume > 0);
}

/** One joined participant owns one player. Only a server read can select its source. */
export class RadioSession {
  private view: View;
  private listeners = new Set<() => void>();
  private audio?: HTMLAudioElement;
  private graph?: ReturnType<typeof createRadioGraph>;
  private proof?: Clock;
  private expiry?: ReturnType<typeof setTimeout>;
  private poll?: ReturnType<typeof setTimeout>;
  private buffering?: ReturnType<typeof setTimeout>;
  private request?: AbortController;
  private trailing = false;
  private backoff = 2000;
  private inactive = false;

  constructor(readonly caller: Caller, private createAudio = () => new Audio(),
    private preferences = listeningPreferences()) {
    this.view = { ...initial, ...preferences };
  }

  get = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(patch: Partial<View>) {
    this.view = { ...this.view, ...patch };
    this.listeners.forEach((fn) => fn());
  }

  readSpectrum() {
    return radioAudible(this.view) ? this.graph?.readSpectrum() ?? null : null;
  }

  readVuLevels() {
    return radioAudible(this.view) ? this.graph?.readVuLevels() ?? null : null;
  }
  releaseVuMeter() {
    this.graph?.releaseVuMeter();
  }

  setEqualizer = (equalizer: Equalizer) => {
    if (!isEqualizer(equalizer)) return;
    this.preferences.equalizer = equalizer;
    this.graph?.setEqualizer(equalizer);
    this.update({ equalizer });
    savePlayerSetting("equalizer", equalizer);
  };
  setSkin = (skin: PlayerSkin) => {
    this.preferences.skin = skin;
    this.update({ skin });
    savePlayerSetting("skin", skin);
  };

  private attachGraph(audio: HTMLAudioElement) {
    if (this.graph !== undefined) return;
    // Playback owns the EQ even when the meter is hidden or motion is reduced.
    const unavailable = () => this.update({ equalizerAvailable: false });
    const onInterruption = (interrupted: boolean) => {
      if (this.audio === audio && this.view.interrupted !== interrupted) this.update({ interrupted });
    };
    this.update({ equalizerAvailable: true });
    try { this.graph = createRadioGraph(audio, this.view.equalizer, this.view.deviceVolume, unavailable, onInterruption); }
    catch { this.graph = null; }
    if (!this.graph) unavailable();
  }

  private release() {
    const audio = this.audio;
    this.audio = undefined;
    clearTimeout(this.buffering);
    this.buffering = undefined;
    if (!audio) return;
    audio.onended = audio.onplaying = audio.onerror = audio.onwaiting = audio.onpause = null;
    audio.muted = true;
    audio.pause();
    this.graph?.dispose();
    this.graph = undefined;
    audio.removeAttribute("src");
    audio.load();
    if (this.view.interrupted) this.update({ interrupted: false });
  }
  stop = (notice = "") => {
    this.release();
    this.preferences.enabled = false;
    this.update({ enabled: false, playing: false, notice });
  };
  capture(active: boolean) {
    if (active && this.view.enabled) this.stop("Radio paused for screen sharing. Choose Listen when you’re ready.");
    this.update({ capture: active });
  }
  deafen(active: boolean) {
    if (this.audio) this.audio.muted = active || this.view.muted;
    this.update({ deafened: active });
  }
  mute = () => {
    const muted = !this.view.muted;
    if (this.audio) this.audio.muted = muted || this.view.deafened;
    this.preferences.muted = muted;
    this.update({ muted });
  };
  volume = (value: number) => {
    if (this.audio) this.audio.volume = value / 100;
    if (this.view.equalizer.preset === "Loudness") this.graph?.setEqualizer(this.view.equalizer);
    this.preferences.volume = value;
    this.update({ volume: value });
  };
  private fresh() {
    return !this.inactive && this.view.ready && this.proof && age(this.proof) < lifetime;
  }

  listen = () => {
    if (this.view.capture || !this.fresh()) return;
    // A gesture can start a fresh native player even if resuming the routed context stalled.
    if (this.view.interrupted) this.release();
    this.preferences.enabled = true;
    this.update({ enabled: true, notice: "" });
    this.playStation();
  };

  private playStation() {
    const { room, capture, volume, muted, deafened } = this.view;
    if (this.audio || !this.view.enabled || capture || !room?.stationId || !this.fresh()) return;
    const station = stations.find(s => s.id === room.stationId);
    if (!station) return;
    const audio = this.audio = this.createAudio();
    const fail = (reason?: unknown) => {
      if (this.audio !== audio) return;
      this.stop(reason instanceof DOMException && reason.name === "NotAllowedError"
        ? "Your browser needs a tap. Choose Listen to hear the radio."
        : "The stream couldn’t play. Choose Listen to retry.");
    };
    const waiting = () => {
      if (this.audio !== audio || this.buffering !== undefined) return;
      this.update({ playing: false });
      this.buffering = setTimeout(fail, 12_000);
    };
    try {
      audio.muted = muted || deafened;
      audio.volume = volume / 100;
      // Omit cross-origin credentials on the direct broadcaster connection.
      audio.crossOrigin = "anonymous";
      audio.preload = "none";
      this.update({ playing: false, notice: "", deviceVolume: audio.volume !== volume / 100 });
      audio.onended = fail;
      audio.onpause = () => {
        if (this.audio === audio) this.stop("Playback paused. Tap Listen to resume.");
      };
      audio.onplaying = () => {
        if (this.audio !== audio) return;
        if (!this.fresh()) return this.expire();
        clearTimeout(this.buffering);
        this.buffering = undefined;
        this.attachGraph(audio);
        this.update({ playing: true });
      };
      audio.onerror = fail;
      audio.onwaiting = waiting;
      waiting();
      audio.src = station.stream;
      void audio.play().catch(fail);
    } catch { fail(); }
  }

  private expire = () => {
    if (this.view.enabled && this.view.room?.stationId) this.stop("Radio lost its connection. Choose Listen to resume.");
    this.update({ ready: false });
  };

  accept(room: Snapshot, start: Clock) {
    if (this.inactive || age(start) >= lifetime) return;
    if (room.stationId !== null && !isStation(room.stationId)) return this.expire();
    const old = this.view.room;
    const reset = old && room.generation !== old.generation;
    if (old && !reset && room.revision < old.revision) return;
    if (this.proof && age(this.proof) >= lifetime) this.expire();
    if (reset && old.stationId && this.view.enabled) {
      this.stop(`${RADIO_NAME} restarted. Choose Listen to resume.`);
    } else if (old?.stationId !== room.stationId || old?.lastOffRevision !== room.lastOffRevision) {
      // Even a missed Off followed by the same station is a new broadcast.
      // Room transport never changes this listener’s personal stop or mute.
      this.release();
      this.update({ playing: false });
    }
    this.proof = start;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(this.expire, lifetime - age(start));
    this.update({ room, ready: true });
    this.playStation();
  }

  // Server packets are hints only. Never accept a station or identity from peers.
  hint = (bytes: Uint8Array, sender: unknown, _kind: unknown, topic?: string, _encryption?: unknown, identity?: string) => {
    // LiveKit still provides the packet identity when the peer has left its local roster.
    if (sender !== undefined || identity || topic !== RADIO_TOPIC || bytes.length > 256) return;
    try {
      const { officeId, revision } = JSON.parse(new TextDecoder().decode(bytes));
      if (officeId === this.caller.officeId && Number.isSafeInteger(revision) && revision > (this.view.room?.revision ?? -1)) {
        void this.refresh();
      }
    } catch { /* Ignore unrelated or malformed packets. */ }
  };

  private revokeAccess() {
    // LiveKit can still be admitting the caller on the very first read.
    if (this.proof) this.stop("Radio unavailable. Check your call.");
    this.update({ room: null, ready: false });
  }

  // A hint or poll may be in flight when the server acknowledges a change.
  // Its early return must not let the caller check playback against stale state.
  refreshAfterChange(result?: Snapshot | Refusal) {
    if (this.inactive) return;
    this.request?.abort();
    this.request = undefined;
    this.trailing = false;
    // The action can prove loss of access even when the follow-up read fails.
    if (result && !result.success &&
        ["RADIO_SIGNED_OUT", "RADIO_FORBIDDEN", "RADIO_NOT_JOINED"].includes(result.code)) {
      this.revokeAccess();
    }
    // A confirmed Stop needs no second network round trip to silence this
    // player. A newer broadcast may already have arrived via a server hint.
    const room = this.view.room;
    if (result?.success && result.stationId === null && room?.generation === result.generation &&
        room.revision <= result.revision) {
      this.release();
      this.update({ room: result, playing: false });
    }
    return this.refresh();
  }

  refresh = async () => {
    if (this.inactive) return;
    if (this.request) { this.trailing = true; return; }
    clearTimeout(this.poll);
    const request = this.request = new AbortController();
    const started = clock();
    const timeout = setTimeout(() => request.abort(), 8000);
    let delay = 19_000 + Math.random() * 2000;
    try {
      const response = await fetch(`/api/offices/${encodeURIComponent(this.caller.officeId)}/radio`, {
        headers: { "X-Participant-Sid": this.caller.participantSid },
        cache: "no-store", signal: request.signal,
      });
      if (this.request !== request) return;
      if (!response.ok) {
        if ([401, 403, 404].includes(response.status)) this.revokeAccess();
        if (response.status === 404) return this.dispose();
        throw Error("Radio unavailable");
      }
      const result = await response.json();
      if (this.request !== request) return;
      if (result.success !== true || age(started) > 8000) throw Error("Radio unavailable");
      this.accept(result, started);
      this.backoff = 2000;
    } catch {
      if (this.request !== request) return;
      this.release();
      this.update({ ready: false, playing: false });
      delay = this.backoff;
      this.backoff = Math.min(20_000, delay * 2);
    } finally {
      clearTimeout(timeout);
      if (this.request === request) {
        this.request = undefined;
        this.poll = setTimeout(this.refresh, this.trailing ? 0 : delay);
        this.trailing = false;
      }
    }
  };

  suspend = () => {
    this.inactive = true;
    this.request?.abort();
    this.request = undefined;
    this.trailing = false;
    clearTimeout(this.poll);
    this.release();
    this.update({ ready: false, playing: false });
  };
  resume = () => {
    this.inactive = false;
    if (!this.proof || age(this.proof) >= lifetime) this.expire();
    else if (this.view.interrupted) this.graph?.resumeOutput();
    void this.refresh();
  };
  dispose = () => {
    this.suspend();
    clearTimeout(this.expiry);
    this.proof = undefined;
    this.update({ ...initial, ...this.preferences, capture: this.view.capture, deafened: this.view.deafened });
  };
}
