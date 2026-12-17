import { isStation, stations, RADIO_TOPIC, type Caller, type Refusal, type Snapshot } from "./catalog";

const clock = () => ({ wall: Date.now(), monotonic: performance.now() });
type Clock = ReturnType<typeof clock>;
const lifetime = 45_000;
const age = (start: Clock) => Math.max(Date.now() - start.wall, performance.now() - start.monotonic);

type View = {
  room: Snapshot | null;
  ready: boolean;
  following: boolean;
  playing: boolean;
  muted: boolean;
  deafened: boolean;
  capture: boolean;
  volume: number;
  deviceVolume: boolean;
  notice: string;
};
const initial: View = {
  room: null, ready: false, following: false, playing: false, muted: false, deafened: false,
  capture: false, volume: 25, deviceVolume: false, notice: "",
};

/** One joined participant owns one player. Only a server read can select its source. */
export class RadioSession {
  private view = initial;
  private listeners = new Set<() => void>();
  private audio?: HTMLAudioElement;
  private proof?: Clock;
  private expiry?: ReturnType<typeof setTimeout>;
  private poll?: ReturnType<typeof setTimeout>;
  private buffering?: ReturnType<typeof setTimeout>;
  private request?: AbortController;
  private trailing = false;
  private backoff = 2000;
  private inactive = false;

  constructor(readonly caller: Caller, private createAudio = () => new Audio()) {}

  get = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(patch: Partial<View>) {
    this.view = { ...this.view, ...patch };
    this.listeners.forEach((fn) => fn());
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
    audio.removeAttribute("src");
    audio.load();
  }
  stop = (notice = "") => {
    this.release();
    this.update({ following: false, playing: false, notice });
  };
  capture(active: boolean) {
    if (active && this.view.following) this.stop("Radio stopped for screen sharing. Listen again when you’re ready.");
    this.update({ capture: active });
  }
  deafen(active: boolean) {
    if (this.audio) this.audio.muted = active || this.view.muted;
    this.update({ deafened: active });
  }
  mute = () => {
    const muted = !this.view.muted;
    if (this.audio) this.audio.muted = muted || this.view.deafened;
    this.update({ muted });
  };
  volume = (value: number) => {
    if (this.audio) this.audio.volume = value / 100;
    this.update({ volume: value });
  };
  private fresh() {
    return !this.inactive && this.view.ready && this.proof && age(this.proof) < lifetime;
  }

  listen = () => {
    const { room, capture, volume, muted, deafened } = this.view;
    if (capture || !room?.stationId || !this.fresh()) return;
    const station = stations.find(s => s.id === room.stationId);
    if (!station) return;
    this.release();
    const audio = this.audio = this.createAudio();
    const fail = () => {
      if (this.audio === audio) this.stop("Playback failed. Tap Listen to retry.");
    };
    const waiting = () => {
      if (this.audio !== audio || this.buffering !== undefined) return;
      this.update({ playing: false });
      this.buffering = setTimeout(fail, 12_000);
    };
    try {
      audio.muted = muted || deafened;
      audio.volume = volume / 100;
      // Omit cross-origin credentials. Browsing and room updates alone never
      // instantiate a player or contact a broadcaster.
      audio.crossOrigin = "anonymous";
      audio.preload = "none";
      this.update({ following: true, playing: false, notice: "", deviceVolume: audio.volume !== volume / 100 });
      audio.onended = fail;
      audio.onpause = () => {
        if (this.audio === audio) this.stop("Playback paused. Tap Listen to resume.");
      };
      audio.onplaying = () => {
        if (this.audio !== audio) return;
        if (!this.fresh()) return this.expire();
        clearTimeout(this.buffering);
        this.buffering = undefined;
        this.update({ playing: true });
      };
      audio.onerror = fail;
      audio.onwaiting = waiting;
      waiting();
      audio.src = station.stream;
      void audio.play().catch(fail);
    } catch { fail(); }
  };

  private expire = () => {
    if (this.view.following) this.stop("Radio stopped. Listen again.");
    this.update({ ready: false });
  };

  accept(room: Snapshot, start: Clock) {
    if (this.inactive || age(start) >= lifetime) return;
    if (room.stationId !== null && !isStation(room.stationId)) return this.expire();
    const old = this.view.room;
    const reset = old && room.generation !== old.generation;
    if (old && !reset && room.revision < old.revision) return;
    if (this.proof && age(this.proof) >= lifetime) this.expire();
    if (this.view.following && (reset || !room.stationId || room.lastOffRevision > (old?.lastOffRevision ?? 0))) {
      this.stop(reset ? "Radio restarted. Listen again." : "Room radio turned off.");
    }
    this.proof = start;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(this.expire, lifetime - age(start));
    this.update({ room, ready: true });
    if (this.view.following && (!this.audio || old?.stationId !== room.stationId)) this.listen();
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
    this.stop("Radio unavailable. Check your call.");
    this.update({ room: null, ready: false });
  }

  // A hint or poll may be in flight when the server acknowledges a change.
  // Its early return must not let the caller check playback against stale state.
  refreshAfterChange(result?: Snapshot | Refusal) {
    this.request?.abort();
    this.request = undefined;
    this.trailing = false;
    // The action can prove loss of access even when the follow-up read fails.
    if (result && !result.success &&
        ["RADIO_SIGNED_OUT", "RADIO_FORBIDDEN", "RADIO_NOT_JOINED", "RADIO_DISABLED"].includes(result.code)) {
      this.revokeAccess();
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
    void this.refresh();
  };
  dispose = () => {
    this.suspend();
    clearTimeout(this.expiry);
    this.proof = undefined;
    this.update({ ...initial, capture: this.view.capture, deafened: this.view.deafened });
  };
}
