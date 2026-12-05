/**
 * Noise suppression for the local microphone: DeepFilterNet3 from
 * `@workadventure/noise-suppression`, run in this tab, attached to the mic
 * through LiveKit's track processor. Nothing leaves the browser that a call
 * did not already send, and every byte of the model is served from this
 * origin (the bundler emits the package's three assets into
 * `/_next/static/media`). The user guide is
 * `docs/NOISE_SUPPRESSION.md`.
 *
 * Engine state, published as `VoiceState.noiseSuppression`:
 *
 *                    preference off ─────────────────────────────► off
 *  start (call joined, gate ok, pref on)       gate fails ───────► unsupported
 *         │
 *         ▼
 *   context running? ── no ──► waiting ("Click anywhere…") ── gesture ──┐
 *         │ yes ◄───────────────────────────────────────────────────────┘
 *         ▼
 *      loading ── 120 s, fetch/init error ─────────────────────────► failed
 *         │ ready
 *         ▼
 *        on ◄─ one worklet node for the call (the warm-up node, kept):
 *         │      unmuted mic → its source feeds the node, 5 s attach check
 *         │      muted       → after FLUSH_MS of silence, unfed (no model CPU)
 *         │      track gone  → unhooked, node drained with FLUSH_MS of zeros
 *         ├── overload, or the attach check hears input but no output ─► paused
 *         ├── processorerror, port error, context stops running ──────► failed
 *         └── switch off ─► stopProcessor ─► off
 *  a click that cannot resume the context ──────────────────────────► failed
 *  stopProcessor rejects → restartTrack() → rejects → onMicError (+ failed while on)
 *  endCall (a real end, not a room switch) → close the context, forget paused/failed
 *
 * Chrome's own noise suppression, gain control and echo cancellation are left
 * exactly as the Room captures them; the model runs after them.
 */
import type { DeepFilterNetAudioWorkletHandle } from "@workadventure/noise-suppression/deepfilternet";
import { readStorageItem } from "@/lib/browser-storage";

export type NoiseSuppressionStatus =
  | "unsupported"
  | "off"
  | "loading"
  | "waiting"
  | "on"
  | "paused"
  | "failed";

/** The first call downloads about 11 MB; past this, say so rather than wait forever. */
export const NOISE_LOAD_TIMEOUT_MS = 120_000;
/** How long after attaching a node the engine listens for it to produce sound. */
export const ATTACH_CHECK_MS = 5_000;
export const ATTACH_CHECK_INTERVAL_MS = 250;
/**
 * Pinned rather than left to the package default: the pause gate attenuates
 * by this much, which keeps a non-zero input non-zero at the output, and the
 * attach check relies on that to tell a closed gate from a dead node.
 */
export const PAUSE_ATTENUATION_DB = 45;
/**
 * Silence fed through the node before it is unhooked, so its 30–70 ms of
 * lookahead holds nothing from before a mute or from the previous room.
 */
export const FLUSH_MS = 150;
export const NOISE_SUPPRESSION_KEY = "huddlecafe.noise-suppression";
/** Below this, a sample counts as silence when deciding whether the mic hears anything. */
const SIGNAL_THRESHOLD = 1e-4;

interface GateNavigator {
  userAgent?: string;
  maxTouchPoints?: number;
  userAgentData?: { mobile?: boolean };
}

/**
 * Desktop browsers that can run an AudioWorklet. Phones and tablets keep the
 * capture they have today: published DeepFilterNet3 builds spend 40 to 60% of
 * a core per stream on Android phones. Safari and Firefox have no
 * `userAgentData`, so they fall back to the user agent, and an iPad in
 * desktop mode says "Macintosh" but has a touch screen.
 */
export function isNoiseSuppressionSupported(): boolean {
  const scope = globalThis as unknown as {
    navigator?: GateNavigator;
    AudioContext?: unknown;
    AudioWorkletNode?: unknown;
  };
  const nav = scope.navigator;
  if (!nav) return false;
  if (typeof scope.AudioContext !== "function" || typeof scope.AudioWorkletNode !== "function") return false;
  // The user agent first: Chrome on an Android tablet reports `mobile: false`.
  const agent = nav.userAgent ?? "";
  if (/iPhone|iPad|iPod|Android/i.test(agent)) return false;
  if (/Macintosh/.test(agent) && (nav.maxTouchPoints ?? 0) > 1) return false;
  if (typeof nav.userAgentData?.mobile === "boolean") return !nav.userAgentData.mobile;
  return true;
}

function storage(): Storage | null {
  try {
    return (globalThis as unknown as { window?: { localStorage?: Storage } }).window?.localStorage ?? null;
  } catch {
    return null;
  }
}

/** On unless this browser was told otherwise. */
export function readNoiseSuppressionPreference(): boolean {
  try {
    const stored = storage();
    return !stored || readStorageItem(stored, NOISE_SUPPRESSION_KEY) !== "0";
  } catch {
    return true;
  }
}

export function writeNoiseSuppressionPreference(on: boolean): void {
  try {
    storage()?.setItem(NOISE_SUPPRESSION_KEY, on ? "1" : "0");
  } catch {
    // A browser that refuses storage still honours the choice for this tab.
  }
}

/** The part of LiveKit's processor interface this engine provides. */
export interface MicProcessor {
  name: string;
  processedTrack?: MediaStreamTrack;
  init(options: { track: MediaStreamTrack }): Promise<void>;
  restart(options: { track: MediaStreamTrack }): Promise<void>;
  destroy(): Promise<void>;
}

/** The part of a LiveKit `LocalAudioTrack` the engine needs. */
export interface MicTrack {
  readonly isMuted: boolean;
  /**
   * LiveKit's `LocalTrack.isStopped`: the track was stopped and has no processor
   * left to remove. (Its `mediaStreamTrack` is our processed track while the
   * processor is attached, so that is no guide.)
   */
  readonly isStopped?: boolean;
  on(event: "muted" | "unmuted", listener: () => void): unknown;
  off(event: "muted" | "unmuted", listener: () => void): unknown;
  setProcessor(processor: MicProcessor): Promise<void>;
  stopProcessor(): Promise<void>;
  restartTrack(): Promise<void>;
}

export interface NoiseEngineOptions {
  /** Whether this browser passes the launch gate. */
  supported: boolean;
  /** The saved preference at the time the engine is made. */
  enabled: boolean;
  onStatus: (status: NoiseSuppressionStatus) => void;
  /** The microphone could not be given back after the model let go of it. */
  onMicError: (error: unknown) => void;
  /** Dev-only telemetry from the package, after a minute of processed audio. */
  onLoadReport?: (report: unknown) => void;
}

export interface NoiseEngine {
  readonly status: NoiseSuppressionStatus;
  /** The call has a room: load if the preference is on. */
  start(): void;
  /** The current microphone track, or null when none is published. */
  setTrack(track: MicTrack | null): void;
  /**
   * The switch in the user bar. Turning it on also retries after a fallback,
   * and, when it is already on but waiting for a gesture, starts it: the
   * caller is a click, which the browser counts as one.
   */
  setEnabled(on: boolean): void;
  /** The call really ended (not a room switch): let everything go. */
  endCall(): void;
}

type Fallback = "paused" | "failed";

interface Wiring {
  processor: MicProcessor;
  /** Whether this track's source feeds the shared node (unmuted) or not. */
  setLive(live: boolean): void;
  isLive(): boolean;
  /** The source the attach check listens to. */
  source(): AudioNode | null;
}

/**
 * The processor LiveKit holds for one microphone track. The engine's one
 * worklet node feeds this track's destination for as long as the track lives;
 * the track's source is connected into that node only while the mic is live,
 * so a muted mic costs no model time. One source at a time: a new `init` or
 * `restart` disconnects the old one first.
 */
function createWiring(context: AudioContext, node: AudioNode): Wiring {
  let source: MediaStreamAudioSourceNode | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;
  let live = false;

  const wire = (track: MediaStreamTrack) => {
    source?.disconnect();
    source = context.createMediaStreamSource(new MediaStream([track]));
    if (!destination) {
      destination = context.createMediaStreamDestination();
      node.connect(destination);
      processor.processedTrack = destination.stream.getAudioTracks()[0];
    }
    if (live) source.connect(node);
  };

  const processor: MicProcessor = {
    name: "huddlecafe-noise-suppression",
    processedTrack: undefined,
    async init({ track }) { wire(track); },
    async restart({ track }) { wire(track); },
    async destroy() {
      // LiveKit's track stop() calls this without stopping processedTrack
      // (only stopProcessor does), and the context outlives the track across a
      // room switch: let go of the destination and its track as well.
      source?.disconnect();
      if (destination) {
        try { node.disconnect(destination); } catch { /* already apart */ }
        destination.disconnect();
      }
      processor.processedTrack?.stop();
      source = null;
      destination = null;
      live = false;
      processor.processedTrack = undefined;
    },
  };

  return {
    processor,
    setLive(next) {
      if (live === next) return;
      live = next;
      if (!source) return;
      if (next) source.connect(node);
      else {
        try { source.disconnect(node); } catch { /* already apart */ }
      }
    },
    isLive: () => live,
    source: () => source,
  };
}

export function createNoiseEngine(options: NoiseEngineOptions): NoiseEngine {
  const { supported, onStatus, onMicError, onLoadReport } = options;
  let enabled = options.enabled;
  let status: NoiseSuppressionStatus = !supported ? "unsupported" : enabled ? "loading" : "off";
  let started = false;
  let fallback: Fallback | null = null;
  /** Bumped when the context's life ends: a fallback, the switch, the call ending. */
  let era = 0;
  let context: AudioContext | null = null;
  let ready = false;
  let loading = false;
  let gestureArmed: (() => void) | null = null;
  let track: MicTrack | null = null;
  /**
   * The track the processor is on. `parked` while LiveKit has unpublished it
   * (a full reconnect republishes the same track without stopping it): the
   * mic is unhooked from the node, but the processor is still ours to remove.
   */
  let attached: { track: MicTrack; wiring: Wiring; parked: boolean } | null = null;
  let attaching = false;
  /**
   * The one worklet node for this context. Kept for the whole call, never
   * rebuilt on a mute or a room switch: the package's dispose never frees a
   * node's model state, so every rebuilt node would leak about 13 MB.
   */
  let node: DeepFilterNetAudioWorkletHandle | null = null;
  /** Keeps the node pulled by the audio graph whatever it is feeding: gain 0 into the context's output. */
  let sink: GainNode | null = null;
  /** Zeros, fed into the node for FLUSH_MS after a track goes away, so no buffered audio reaches the next one. */
  let silence: ConstantSourceNode | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let stopCheck: (() => void) | null = null;

  const setStatus = (next: NoiseSuppressionStatus) => {
    if (status === next) return;
    status = next;
    onStatus(next);
  };

  const loadPackage = () => import("@workadventure/noise-suppression/deepfilternet");

  const createNode = async (ctx: AudioContext) => {
    const { createDeepFilterNetAudioWorklet } = await loadPackage();
    return createDeepFilterNetAudioWorklet(ctx, {
      pauseAttenuationDb: PAUSE_ATTENUATION_DB,
      bypassUntilReady: true,
      // A late message from a node of an earlier context must not pause this one.
      onOverload: () => { if (context === ctx) fail("paused"); },
      ...(onLoadReport ? { onLoadReport } : {}),
    });
  };

  const disarmGesture = () => {
    if (!gestureArmed) return;
    const win = (globalThis as unknown as { window?: Window }).window;
    win?.removeEventListener("pointerdown", gestureArmed);
    win?.removeEventListener("keydown", gestureArmed);
    gestureArmed = null;
  };

  const clearTimers = () => {
    stopCheck?.();
    stopCheck = null;
    if (idleTimer) clearTimeout(idleTimer);
    if (flushTimer) clearTimeout(flushTimer);
    idleTimer = null;
    flushTimer = null;
  };

  const closeContext = () => {
    disarmGesture();
    clearTimers();
    node?.dispose();
    node = null;
    sink = null;
    silence = null;
    const ctx = context;
    context = null;
    ready = false;
    loading = false;
    if (ctx) {
      ctx.onstatechange = null;
      // Closing the context frees the worklet scope, and the model state with it.
      void ctx.close().catch(() => {});
    }
  };

  /** Drain whatever the node still buffers by feeding it zeros for FLUSH_MS. */
  const flush = () => {
    const quiet = silence;
    const handle = node;
    if (!quiet || !handle) return;
    if (flushTimer) clearTimeout(flushTimer);
    quiet.connect(handle.node);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      try { quiet.disconnect(handle.node); } catch { /* already apart */ }
      // A track that arrived while the node was draining attaches now.
      reconcile();
    }, FLUSH_MS);
  };

  /** Give the raw mic back. If LiveKit cannot, recapture; if that fails too, say so. */
  const release = async (target: MicTrack, { stale = false } = {}) => {
    // A stopped track has no processor left to remove, and recapturing it
    // would turn a microphone back on for a track nobody uses.
    if (target.isStopped) return;
    // The era that asked for this release owns its outcome; a later switch
    // or fallback owns the status from then on.
    const startedIn = era;
    const wasOn = enabled;
    try {
      await target.stopProcessor();
    } catch {
      try {
        await target.restartTrack();
      } catch (error) {
        // A track that is being replaced anyway has nothing to report.
        if (stale) return;
        onMicError(error);
        // Switched off, the status stays "off" and the error says the rest.
        if (!wasOn || startedIn !== era || !enabled) return;
        // Owned like any other fallback, so reconcile and the switch see it.
        if (fallback) {
          fallback = "failed";
          setStatus("failed");
        } else {
          fail("failed");
        }
      }
    }
  };

  const detach = () => {
    const current = attached;
    clearTimers();
    attached = null;
    if (current) void release(current.track);
  };

  function fail(kind: Fallback) {
    if (fallback || !enabled) return;
    era += 1;
    fallback = kind;
    setStatus(kind);
    detach();
    closeContext();
  }

  /**
   * After the mic goes live, wait up to ATTACH_CHECK_MS for the node to make
   * sound. Input with signal and output that stays exactly zero means the node
   * is dead. No input signal (a hardware mute, a silent room) gives no verdict.
   */
  const startAttachCheck = (ctx: AudioContext, wiring: Wiring, handle: DeepFilterNetAudioWorkletHandle) => {
    stopCheck?.();
    const input = ctx.createAnalyser();
    const output = ctx.createAnalyser();
    const source = wiring.source();
    source?.connect(input);
    handle.node.connect(output);
    const inBuffer = new Float32Array(input.fftSize);
    const outBuffer = new Float32Array(output.fftSize);
    let heardInput = false;
    let elapsed = 0;
    const finish = () => {
      clearInterval(timer);
      try { source?.disconnect(input); } catch { /* already gone */ }
      try { handle.node.disconnect(output); } catch { /* already gone */ }
      if (stopCheck === finish) stopCheck = null;
    };
    const timer = setInterval(() => {
      elapsed += ATTACH_CHECK_INTERVAL_MS;
      if (track?.isMuted) { finish(); return; }
      input.getFloatTimeDomainData(inBuffer);
      output.getFloatTimeDomainData(outBuffer);
      const inputSignal = inBuffer.some((sample) => Math.abs(sample) > SIGNAL_THRESHOLD);
      const outputSound = outBuffer.some((sample) => sample !== 0);
      if (inputSignal) heardInput = true;
      if (inputSignal && outputSound) { finish(); return; }
      if (elapsed >= ATTACH_CHECK_MS) {
        finish();
        if (heardInput) fail("paused");
      }
    }, ATTACH_CHECK_INTERVAL_MS);
    stopCheck = finish;
  };

  /** The mic is unmuted: feed it to the node, and check that sound comes out. */
  const goLive = (ctx: AudioContext, wiring: Wiring, handle: DeepFilterNetAudioWorkletHandle) => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (wiring.isLive()) return;
    wiring.setLive(true);
    startAttachCheck(ctx, wiring, handle);
  };

  /**
   * The mic is muted. LiveKit has already disabled the track, so the node is
   * being fed silence, which drains its lookahead; after FLUSH_MS, stop
   * feeding it at all, so a muted mic costs no model time.
   */
  const goIdle = (wiring: Wiring) => {
    stopCheck?.();
    stopCheck = null;
    if (!wiring.isLive() || idleTimer) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (attached?.wiring === wiring && track?.isMuted) wiring.setLive(false);
    }, FLUSH_MS);
  };

  /** The track this wiring served is gone or replaced: unhook it and drain the node. */
  const retire = (wiring: Wiring) => {
    clearTimers();
    wiring.setLive(false);
    flush();
  };

  const attach = async (target: MicTrack) => {
    const ctx = context;
    const handle = node;
    if (!ctx || !handle || attaching) return;
    attaching = true;
    const startedIn = era;
    const wiring = createWiring(ctx, handle.node);
    let rejected = false;
    try {
      await target.setProcessor(wiring.processor);
    } catch {
      rejected = true;
    }
    attaching = false;
    // Replaced by another track: hand this one back quietly and carry on. A
    // null track is not a replacement (an unpublish, maybe for a republish):
    // the attach is kept and reconcile() parks it.
    const replaced = track !== null && track !== target;
    if (rejected && startedIn === era && !replaced) {
      // LiveKit assigns the processor before it swaps the sender's track, so a
      // rejection can leave it on the track: adopt it so fail() removes it.
      attached = { track: target, wiring, parked: track === null };
      fail("failed");
      return;
    }
    if (rejected || startedIn !== era || replaced) {
      // Quiet only when the track was replaced; a switch or a fallback during
      // the attach leaves this the person's live mic.
      void release(target, { stale: replaced });
      // Whatever replaced this attach (a new era, a new track) may have been
      // turned away while it was in flight.
      reconcile();
      return;
    }
    attached = { track: target, wiring, parked: false };
    reconcile();
  };

  const load = async (ctx: AudioContext) => {
    if (ready || loading) return;
    loading = true;
    const startedIn = era;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      const handle = await createNode(ctx);
      try {
        await handle.ready;
      } catch (error) {
        handle.dispose();
        throw error;
      }
      return handle;
    })();
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), NOISE_LOAD_TIMEOUT_MS);
    });
    let outcome: DeepFilterNetAudioWorkletHandle | "timeout" | "error";
    try {
      outcome = await Promise.race([work, timeout]);
    } catch {
      outcome = "error";
    }
    clearTimeout(timer);
    if (outcome === "timeout" || outcome === "error") {
      // Whatever finishes later goes nowhere.
      void work.then((handle) => handle.dispose(), () => {});
      if (startedIn === era) fail("failed");
      return;
    }
    if (startedIn !== era || context !== ctx) {
      outcome.dispose();
      return;
    }
    const handle = outcome;
    node = handle;
    handle.node.addEventListener("processorerror", () => { if (node === handle) fail("failed"); });
    handle.node.port.addEventListener("message", (event: MessageEvent) => {
      if (node === handle && (event.data as { type?: string } | null)?.type === "error") fail("failed");
    });
    sink = ctx.createGain();
    sink.gain.value = 0;
    handle.node.connect(sink);
    sink.connect(ctx.destination);
    silence = ctx.createConstantSource();
    silence.offset.value = 0;
    silence.start();
    loading = false;
    ready = true;
    reconcile();
  };

  const armGesture = (ctx: AudioContext) => {
    if (gestureArmed) return;
    const win = (globalThis as unknown as { window?: Window }).window;
    if (!win) return;
    const startedIn = era;
    gestureArmed = () => {
      disarmGesture();
      if (startedIn !== era || context !== ctx) return;
      void ctx.resume().then(
        () => { if (startedIn === era) reconcile(); },
        // A refused start is a failure the person can act on ("Reload the
        // page"), not a "Click anywhere" that no click can answer.
        () => { if (startedIn === era && context === ctx) fail("failed"); },
      );
    };
    win.addEventListener("pointerdown", gestureArmed);
    win.addEventListener("keydown", gestureArmed);
  };

  /**
   * Start a context that is waiting for a gesture, from inside one. The window
   * listener can spend itself on a press the browser does not count as
   * activation (a first touch on a touchscreen laptop, Escape), leaving
   * resume() pending and nothing listening; and assistive tech can click
   * without any press at all. The user-bar button's click covers both, so it
   * re-arms the listener if needed and fires it now.
   */
  function startFromGesture() {
    const ctx = context;
    if (!ctx || ctx.state === "running" || ctx.state === "closed") return;
    armGesture(ctx);
    gestureArmed?.();
  }

  function reconcile() {
    if (!supported) { setStatus("unsupported"); return; }
    if (!enabled) { setStatus("off"); return; }
    if (fallback) { setStatus(fallback); return; }
    if (!started) return;

    if (!context) {
      try {
        const Context = (globalThis as unknown as { AudioContext: typeof AudioContext }).AudioContext;
        const ctx = new Context({ sampleRate: 48_000, latencyHint: "interactive" });
        context = ctx;
        let wasRunning = ctx.state === "running";
        ctx.onstatechange = () => {
          if (context !== ctx) return;
          if (ctx.state === "running") { wasRunning = true; reconcile(); return; }
          if (wasRunning) fail("failed");
        };
      } catch {
        fail("failed");
        return;
      }
    }
    const ctx = context;
    if (ctx.state !== "running") {
      setStatus("waiting");
      armGesture(ctx);
      return;
    }
    if (!ready || !node) {
      setStatus("loading");
      void load(ctx);
      return;
    }
    setStatus("on");

    if (attached && track && attached.track !== track) {
      // A new mic track (a room switch). LiveKit usually stopped the old one,
      // and its processor with it; if it did not, take our processor off it.
      const old = attached;
      if (!old.parked) retire(old.wiring);
      attached = null;
      void release(old.track, { stale: true });
    }
    if (!track) {
      // Unpublished, maybe only for a republish: unhook and drain, but keep
      // the processor ours so a switch-off or a fallback still removes it.
      if (attached && !attached.parked) {
        retire(attached.wiring);
        attached.parked = true;
      }
      return;
    }
    if (!attached) {
      // Never wire a new track to a node still draining the last one: its
      // lookahead may hold the previous room's audio. The raw mic goes out
      // until the flush ends and reconcile runs again.
      if (flushTimer) return;
      void attach(track);
      return;
    }
    attached.parked = false;
    if (track.isMuted) goIdle(attached.wiring);
    else goLive(ctx, attached.wiring, node);
  }

  const onMuteChange = () => { reconcile(); };

  return {
    get status() { return status; },
    start() {
      started = true;
      reconcile();
    },
    setTrack(next) {
      if (track === next) return;
      track?.off("muted", onMuteChange);
      track?.off("unmuted", onMuteChange);
      track = next;
      track?.on("muted", onMuteChange);
      track?.on("unmuted", onMuteChange);
      attaching = false;
      reconcile();
    },
    setEnabled(on) {
      if (!supported) return;
      writeNoiseSuppressionPreference(on);
      if (on === enabled && !(on && fallback)) {
        if (on) startFromGesture();
        return;
      }
      era += 1;
      enabled = on;
      fallback = null;
      if (!on) {
        detach();
        closeContext();
      }
      reconcile();
    },
    endCall() {
      era += 1;
      started = false;
      fallback = null;
      track?.off("muted", onMuteChange);
      track?.off("unmuted", onMuteChange);
      track = null;
      // The room's own disconnect stops the track, and LiveKit destroys its
      // processor with it; there is nothing to give back.
      attached = null;
      attaching = false;
      closeContext();
      setStatus(!supported ? "unsupported" : enabled ? "loading" : "off");
    },
  };
}
