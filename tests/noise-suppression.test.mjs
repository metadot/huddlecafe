import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

// Same loader as tests/voice-media.test.mjs: transpile the source and run it
// with an injected `require`, so the package import can be a fake.
function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  const requireDependency = (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name));
  new Function("require", "module", "exports", outputText)(requireDependency, sourceModule, sourceModule.exports);
  return sourceModule.exports;
}

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** An AudioNode that records what it is connected to. */
class FakeNode {
  constructor(name) { this.name = name; this.targets = new Set(); }
  connect(target) { this.targets.add(target); return target; }
  disconnect(target) { if (target) this.targets.delete(target); else this.targets.clear(); }
}

class FakeAnalyser extends FakeNode {
  constructor(context) { super("analyser"); this.context = context; this.fftSize = 8; }
  getFloatTimeDomainData(buffer) {
    // What the analyser hears: the input analyser reads the mic, the output one the node.
    const fill = this.context.signals[this.role] ?? 0;
    buffer.fill(fill);
  }
}

let contexts = [];
class FakeAudioContext {
  constructor(options) {
    this.options = options;
    this.sampleRate = options?.sampleRate;
    this.state = FakeAudioContext.initialState;
    this.closed = false;
    this.onstatechange = null;
    this.signals = { input: 0.2, output: 0.01 };
    this.analysers = [];
    this.destination = new FakeNode("speakers");
    contexts.push(this);
  }
  createMediaStreamSource(stream) {
    if (FakeAudioContext.sourceThrows) throw new Error("NotSupportedError: sample rate mismatch");
    const node = new FakeNode("source");
    node.stream = stream;
    (this.sources ??= []).push(node);
    const analyserRole = () => "input";
    node.connect = (target) => { if (target instanceof FakeAnalyser) target.role = analyserRole(); node.targets.add(target); return target; };
    return node;
  }
  createMediaStreamDestination() {
    const node = new FakeNode("destination");
    node.stream = { getAudioTracks: () => [{ id: "processed", stopped: false, stop() { this.stopped = true; } }] };
    return node;
  }
  createAnalyser() { const analyser = new FakeAnalyser(this); this.analysers.push(analyser); return analyser; }
  createGain() { const gain = new FakeNode("gain"); gain.gain = { value: 1 }; return gain; }
  createConstantSource() { const quiet = new FakeNode("silence"); quiet.offset = { value: 1 }; quiet.start = () => {}; this.silence = quiet; return quiet; }
  async resume() { this.state = "running"; this.onstatechange?.(); }
  async close() { this.state = "closed"; this.closed = true; }
}
FakeAudioContext.initialState = "running";
FakeAudioContext.sourceThrows = false;

class FakeMediaStream { constructor(tracks) { this.tracks = tracks; } }

/** The package: every node it makes is recorded, and each one's readiness is in the test's hands. */
function fakePackage() {
  const made = [];
  const pkg = {
    made,
    fail: null,
    hang: false,
    readyFails: false,
    async createDeepFilterNetAudioWorklet(context, options) {
      if (pkg.fail) throw pkg.fail;
      if (pkg.hang) return new Promise(() => {});
      const node = new FakeNode("worklet");
      node.listeners = {};
      node.addEventListener = (type, fn) => { node.listeners[type] = fn; };
      node.port = { listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } };
      node.connect = (target) => { if (target instanceof FakeAnalyser) target.role = "output"; node.targets.add(target); return target; };
      const handle = { node, options, context, disposed: false, dispose() { this.disposed = true; } };
      handle.ready = pkg.readyFails ? Promise.reject(new Error("init failed")) : Promise.resolve({ type: "ready", frameSamples: 480 });
      handle.ready.catch(() => {});
      made.push(handle);
      return handle;
    },
  };
  return pkg;
}

/** A LiveKit LocalAudioTrack, as far as the engine sees it. */
function fakeTrack({ muted = false } = {}) {
  const listeners = { muted: new Set(), unmuted: new Set() };
  const track = {
    isMuted: muted,
    processor: null,
    stopCalls: 0,
    restartCalls: 0,
    stopFails: false,
    restartFails: false,
    isStopped: false,
    raw: { id: "mic" },
    // LiveKit's getter: the processed track while a processor is attached.
    get mediaStreamTrack() { return track.processor?.processedTrack ?? track.raw; },
    on(event, fn) { listeners[event].add(fn); },
    off(event, fn) { listeners[event].delete(fn); },
    emit(event) { for (const fn of [...listeners[event]]) fn(); },
    async setProcessor(processor) {
      await processor.init({ track: track.raw, kind: "audio" });
      track.processor = processor;
    },
    async stopProcessor() {
      track.stopCalls += 1;
      if (track.stopFails) throw new Error("applyConstraints failed");
      await track.processor?.destroy();
      track.processor = null;
    },
    async restartTrack() {
      track.restartCalls += 1;
      if (track.restartFails) throw new Error("device gone");
    },
    mute() { track.isMuted = true; track.emit("muted"); },
    unmute() { track.isMuted = false; track.emit("unmuted"); },
  };
  return track;
}

function setup(t, { supported = true, enabled = true, initialState = "running" } = {}) {
  contexts = [];
  FakeAudioContext.initialState = initialState;
  FakeAudioContext.sourceThrows = false;
  const windowListeners = {};
  const stored = new Map();
  globalThis.AudioContext = FakeAudioContext;
  globalThis.MediaStream = FakeMediaStream;
  globalThis.window = {
    localStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    addEventListener(type, fn) { windowListeners[type] = fn; },
    removeEventListener(type, fn) { if (windowListeners[type] === fn) delete windowListeners[type]; },
  };
  t.after(() => { delete globalThis.AudioContext; delete globalThis.MediaStream; delete globalThis.window; });
  const pkg = fakePackage();
  const mod = loadSource("src/lib/audio/noise-suppression.ts", { "@workadventure/noise-suppression/deepfilternet": pkg });
  const statuses = [];
  const micErrors = [];
  const engine = mod.createNoiseEngine({
    supported,
    enabled,
    onStatus: (status) => statuses.push(status),
    onMicError: (error) => micErrors.push(error),
  });
  return { mod, pkg, engine, statuses, micErrors, windowListeners, stored };
}

// The node doing the work for the current track: the last one made and not disposed.
const liveNodes = (pkg) => pkg.made.filter((handle) => !handle.disposed);

// Whether the current mic source feeds the worklet node: its targets include that node.
const feeds = (context, handle) => (context.sources ?? []).some((source) => source.targets.has(handle.node));

test("launch gate: desktop Chromium, Safari and Firefox pass; phones, tablets and missing APIs do not", (t) => {
  const { mod } = setup(t);
  const cases = [
    [{ userAgentData: { mobile: false }, userAgent: "Chrome" }, true],
    [{ userAgentData: { mobile: true }, userAgent: "Chrome Android" }, false],
    // Chrome on an Android tablet reports mobile: false; the user agent still rules it out.
    [{ userAgentData: { mobile: false }, userAgent: "Mozilla/5.0 (Linux; Android 14; SM-X710) Chrome/140.0" }, false],
    [{ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_5) AppleWebKit Safari/605.1.15", maxTouchPoints: 0 }, true],
    [{ userAgent: "Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0" }, true],
    [{ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }, false],
    [{ userAgent: "Mozilla/5.0 (Linux; Android 15) Firefox/140.0" }, false],
    [{ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_5) Safari/605.1.15", maxTouchPoints: 5 }, false],
  ];
  // Node's own navigator is restored by hand: the test runner reads it too.
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const withNavigator = (value) => Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
  t.after(() => {
    delete globalThis.AudioWorkletNode;
    if (original) Object.defineProperty(globalThis, "navigator", original);
  });
  globalThis.AudioWorkletNode = function AudioWorkletNode() {};
  for (const [nav, expected] of cases) {
    withNavigator(nav);
    assert.equal(mod.isNoiseSuppressionSupported(), expected, JSON.stringify(nav));
  }
  delete globalThis.AudioWorkletNode;
  withNavigator({ userAgentData: { mobile: false } });
  assert.equal(mod.isNoiseSuppressionSupported(), false, "no AudioWorklet");
  if (original) Object.defineProperty(globalThis, "navigator", original);
});

test("preference is on by default, remembers off, and survives a browser that refuses storage", (t) => {
  const { mod, stored } = setup(t);
  assert.equal(mod.readNoiseSuppressionPreference(), true);
  mod.writeNoiseSuppressionPreference(false);
  assert.equal(stored.get(mod.NOISE_SUPPRESSION_KEY), "0");
  assert.equal(mod.readNoiseSuppressionPreference(), false);
  globalThis.window.localStorage = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } };
  assert.equal(mod.readNoiseSuppressionPreference(), true);
  assert.doesNotThrow(() => mod.writeNoiseSuppressionPreference(true));
});

test("an off saved under the old key name stays off after the rename", (t) => {
  const { mod, stored } = setup(t);
  stored.set("dropin.noise-suppression", "0");
  assert.equal(mod.NOISE_SUPPRESSION_KEY, "huddlecafe.noise-suppression");
  assert.equal(mod.readNoiseSuppressionPreference(), false);
  assert.equal(stored.get("huddlecafe.noise-suppression"), "0");
});

test("unsupported browsers never make a context and say so", async (t) => {
  const { engine, statuses } = setup(t, { supported: false });
  engine.start();
  engine.setTrack(fakeTrack());
  await flush();
  assert.equal(engine.status, "unsupported");
  assert.equal(contexts.length, 0);
  assert.deepEqual(statuses, []);
});

// Value: protects=joining loads the model once and feeds the unmuted mic through that same node, with
// the gate floor and bypass pinned; fails_when=the warm-up node is thrown away and rebuilt (the
// package never frees a disposed node's model state), or the mic is not fed to it;
// why_new=the node-per-call lifecycle; seam=none; no_claim=real audio (fakes)
test("joining loads the model once and feeds the unmuted mic through that one node", async (t) => {
  const { engine, pkg, statuses } = setup(t);
  const track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  assert.equal(engine.status, "loading");
  await flush();
  assert.equal(engine.status, "on");
  // It starts as "loading", so only the change to "on" is announced.
  assert.deepEqual(statuses, ["on"]);
  assert.equal(contexts[0].sampleRate, 48000);
  assert.equal(pkg.made.length, 1, "one node: the warm-up node is the working node");
  const [node] = liveNodes(pkg);
  assert.equal(node.options.pauseAttenuationDb, 45);
  assert.equal(node.options.bypassUntilReady, true);
  assert.ok(track.processor, "processor attached");
  assert.ok(feeds(contexts[0], node), "the unmuted mic feeds the node");
  assert.ok([...node.node.targets].some((target) => target.name === "gain"), "kept pulled through a silent sink");
});


// Value: protects=a muted mic is unhooked from the node after FLUSH_MS of silence (no model time while
// muted) and the same node is fed again on unmute; fails_when=mute stops unhooking, or unmute builds a
// new node (a 13 MB leak per unmute); why_new=the node-per-call design replaced the node-per-unmute one;
// seam=none; no_claim=real CPU use (fakes)
test("mute unhooks the mic after a flush, unmute feeds the same node again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { engine, pkg, mod } = setup(t);
  const track = fakeTrack({ muted: true });
  engine.setTrack(track);
  engine.start();
  await flush();
  assert.equal(engine.status, "on");
  const [node] = liveNodes(pkg);
  assert.ok(track.processor, "processor attached while muted");
  assert.equal(feeds(contexts[0], node), false, "a muted mic does not feed the model");

  track.unmute();
  await flush();
  assert.ok(feeds(contexts[0], node), "unmute feeds the node");

  track.mute();
  await flush();
  assert.ok(feeds(contexts[0], node), "still fed while the silence drains it");
  t.mock.timers.tick(mod.FLUSH_MS);
  await flush();
  assert.equal(feeds(contexts[0], node), false, "unhooked after the flush");

  track.unmute();
  await flush();
  assert.ok(feeds(contexts[0], node));
  assert.equal(pkg.made.length, 1, "the same node, never rebuilt");
});


// Value: protects=an unmute inside the flush window keeps the mic fed instead of unhooking it a
// moment later; fails_when=the idle timer is not cancelled on unmute, so the person goes silent
// to the model 150 ms after speaking again; why_new=a new timer; seam=none;
// no_claim=real timing (mocked timers)
test("an unmute inside the flush window keeps the mic fed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { engine, pkg, mod } = setup(t);
  const track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  await flush();
  const [node] = liveNodes(pkg);
  track.mute();
  await flush();
  t.mock.timers.tick(mod.FLUSH_MS - 1);
  track.unmute();
  await flush();
  t.mock.timers.tick(mod.FLUSH_MS);
  await flush();
  assert.ok(feeds(contexts[0], node), "still fed after the old timer's deadline");
});


// Value: protects=the leak fix: any number of mutes, unmutes and room switches in one call use one
// worklet node; fails_when=anything rebuilds the node mid-call (the package's dispose never frees a
// node's model state, measured at about 13 MB per rebuild); why_new=found in review, a
// measured leak; seam=none; no_claim=real WASM memory (fake package; the QA probe measured the real one)
test("twenty mute cycles and two room switches use one node for the whole call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { engine, pkg, mod } = setup(t);
  let track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  await flush();
  for (let i = 0; i < 20; i += 1) {
    track.mute();
    await flush();
    t.mock.timers.tick(mod.FLUSH_MS);
    track.unmute();
    await flush();
    if (i % 10 === 9) {
      track = fakeTrack();
      engine.setTrack(track);
      await flush();
    }
  }
  assert.equal(pkg.made.length, 1);
  assert.equal(liveNodes(pkg).length, 1);
  assert.equal(contexts.length, 1);
});


test("the switch: off during load discards the late result; off stops the processor; on loads again", async (t) => {
  const { engine, pkg, stored } = setup(t);
  const track = fakeTrack();
  engine.setTrack(track);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const original = pkg.createDeepFilterNetAudioWorklet;
  pkg.createDeepFilterNetAudioWorklet = async (...args) => { await gate; return original(...args); };
  engine.start();
  engine.setEnabled(false);
  assert.equal(stored.get("huddlecafe.noise-suppression"), "0");
  release();
  await flush();
  assert.equal(engine.status, "off");
  assert.equal(track.processor, null);
  assert.ok(pkg.made.every((handle) => handle.disposed), "late warm-up disposed");
  assert.equal(contexts[0].closed, true);

  pkg.createDeepFilterNetAudioWorklet = original;
  engine.setEnabled(true);
  await flush();
  assert.equal(engine.status, "on");
  assert.ok(track.processor);
  engine.setEnabled(false);
  await flush();
  assert.equal(track.stopCalls, 1, "switching off gives the raw mic back");
  assert.equal(engine.status, "off");
});

test("a download that never finishes gives up after 120 s and drops the late result", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { engine, pkg, mod } = setup(t);
  pkg.hang = true;
  engine.setTrack(fakeTrack());
  engine.start();
  await flush();
  assert.equal(engine.status, "loading");
  t.mock.timers.tick(mod.NOISE_LOAD_TIMEOUT_MS - 1);
  await flush();
  assert.equal(engine.status, "loading");
  t.mock.timers.tick(1);
  await flush();
  assert.equal(engine.status, "failed");
  assert.equal(contexts[0].closed, true);
});

test("load and initialization failures end in 'failed' with the raw mic kept", async (t) => {
  for (const breakIt of [
    (pkg) => { pkg.fail = new Error("Failed to load df_bg.wasm: 404"); },
    (pkg) => { pkg.readyFails = true; },
    () => { FakeAudioContext.sourceThrows = true; },
  ]) {
    const { engine, pkg } = setup(t);
    breakIt(pkg);
    const track = fakeTrack();
    engine.setTrack(track);
    engine.start();
    await flush();
    assert.equal(engine.status, "failed");
    assert.equal(track.processor, null);
  }
});

test("a context that starts suspended waits for a click, then loads", async (t) => {
  const { engine, windowListeners, statuses } = setup(t, { initialState: "suspended" });
  engine.setTrack(fakeTrack());
  engine.start();
  await flush();
  assert.equal(engine.status, "waiting");
  assert.equal(typeof windowListeners.pointerdown, "function");
  windowListeners.pointerdown();
  await flush();
  assert.equal(engine.status, "on");
  assert.deepEqual(statuses, ["waiting", "loading", "on"]);
  assert.equal(windowListeners.pointerdown, undefined, "listener removed");
});

// Value: protects=the user-bar button can start noise suppression from waiting by itself, even after the
// window's one-shot listener spent itself on a press that did not count as user activation (a first touch,
// Escape) and left resume() pending; fails_when=setEnabled(true) while already enabled returns without
// resuming, so a stuck waiting has no exit short of a reload, or a click-only activation (assistive tech)
// never starts it; why_new=the button no longer turns it off in waiting, so this is the only way out;
// seam=none; no_claim=which events a real browser counts as activation (fake context)
test("a waiting engine starts from the button's click, even after the window listener was spent", async (t) => {
  const { engine, windowListeners, stored } = setup(t, { initialState: "suspended" });
  engine.setTrack(fakeTrack());
  engine.start();
  await flush();
  assert.equal(engine.status, "waiting");
  const ctx = contexts.at(-1);
  // A press the browser does not count as activation: resume() never settles.
  ctx.resume = () => new Promise(() => {});
  windowListeners.pointerdown();
  await flush();
  assert.equal(engine.status, "waiting", "still waiting");
  assert.equal(windowListeners.pointerdown, undefined, "the listener spent itself");
  // The button's click is real activation: it asks to start, and that resumes.
  delete ctx.resume;
  engine.setEnabled(true);
  await flush();
  assert.equal(engine.status, "on");
  assert.equal(stored.get("huddlecafe.noise-suppression"), "1", "starting never saves off");
  assert.equal(windowListeners.pointerdown, undefined, "no listener left behind");
  // Once on, asking to start again changes nothing.
  engine.setEnabled(true);
  await flush();
  assert.equal(engine.status, "on");
});

// Added by a coverage audit.
// Value: protects=asking to start when there is no audio context (before joining, or a press begun in
// waiting whose click lands after the call ended) neither throws nor leaves a window listener or a
// context behind; fails_when=startFromGesture loses its no-context guard and fires the gesture handler
// on a null context (TypeError out of the button's click) or arms a listener with nothing to resume;
// why_new=the waiting test only asks to start while a context exists; seam=none;
// no_claim=whether React would surface the thrown error to the person
test("asking to start with no audio context does nothing: before joining and after the call ends", async (t) => {
  const { engine, windowListeners, statuses, stored } = setup(t, { initialState: "suspended" });
  assert.doesNotThrow(() => engine.setEnabled(true), "before joining");
  await flush();
  assert.equal(contexts.length, 0, "no context made before the call starts");
  assert.deepEqual(Object.keys(windowListeners), [], "no listener armed before joining");
  assert.deepEqual(statuses, []);
  assert.equal(stored.get("huddlecafe.noise-suppression"), "1");

  engine.setTrack(fakeTrack());
  engine.start();
  await flush();
  assert.equal(engine.status, "waiting");
  engine.endCall();
  await flush();
  assert.deepEqual(Object.keys(windowListeners), [], "ending the call disarms the listener");
  assert.doesNotThrow(() => engine.setEnabled(true), "after the call ended");
  await flush();
  assert.deepEqual(Object.keys(windowListeners), [], "nothing armed after the call ended");
  assert.equal(engine.status, "loading", "the next call's status, untouched");
  assert.equal(contexts.length, 1, "no new context outside a call");
});

test("a context that stops running mid-call fails over to the raw mic", async (t) => {
  const { engine } = setup(t);
  const track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  await flush();
  contexts[0].state = "interrupted";
  contexts[0].onstatechange();
  await flush();
  assert.equal(engine.status, "failed");
  assert.equal(track.stopCalls, 1);
});

test("overload pauses for the rest of the call, survives a room switch, and clears when the call ends", async (t) => {
  const { engine, pkg } = setup(t);
  const track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  await flush();
  liveNodes(pkg)[0].options.onOverload(0.9);
  await flush();
  assert.equal(engine.status, "paused");
  assert.equal(track.stopCalls, 1);
  const made = pkg.made.length;

  // A room switch: a new mic track in the same call. No retry.
  engine.setTrack(fakeTrack());
  await flush();
  assert.equal(engine.status, "paused");
  assert.equal(pkg.made.length, made, "no new download or node");

  engine.endCall();
  assert.equal(engine.status, "loading");
  engine.start();
  engine.setTrack(fakeTrack());
  await flush();
  assert.equal(engine.status, "on", "the next call tries again");
});

test("worklet errors mid-call fail over", async (t) => {
  for (const crash of [(node) => node.listeners.processorerror(), (node) => node.port.listeners.message({ data: { type: "error", message: "boom" } })]) {
    const { engine, pkg } = setup(t);
    const track = fakeTrack();
    engine.setTrack(track);
    engine.start();
    await flush();
    crash(liveNodes(pkg)[0].node);
    await flush();
    assert.equal(engine.status, "failed");
    assert.equal(track.stopCalls, 1);
  }
});

test("attach check: passes when sound comes out, pauses when input is heard but output stays zero, waits out silence", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { mod } = setup(t);
  const run = async (signals, { muteMidway = false } = {}) => {
    const { engine, pkg } = setup(t);
    const track = fakeTrack();
    engine.setTrack(track);
    engine.start();
    await flush();
    Object.assign(contexts.at(-1).signals, signals);
    if (muteMidway) track.isMuted = true;
    for (let elapsed = 0; elapsed < mod.ATTACH_CHECK_MS; elapsed += mod.ATTACH_CHECK_INTERVAL_MS) {
      t.mock.timers.tick(mod.ATTACH_CHECK_INTERVAL_MS);
      await flush();
    }
    return { engine, pkg, track };
  };

  const healthy = await run({ input: 0.2, output: 0.01 });
  assert.equal(healthy.engine.status, "on");
  const [node] = liveNodes(healthy.pkg);
  assert.equal([...node.node.targets].some((target) => target.name === "analyser"), false, "analysers released");

  const dead = await run({ input: 0.2, output: 0 });
  assert.equal(dead.engine.status, "paused");
  assert.equal(dead.track.stopCalls, 1);

  const silentRoom = await run({ input: 0, output: 0 });
  assert.equal(silentRoom.engine.status, "on", "no input, no verdict");

  const muted = await run({ input: 0.2, output: 0 }, { muteMidway: true });
  assert.equal(muted.engine.status, "on", "muted during the window, no verdict");
});

test("when the raw mic cannot be given back, recapture it, and report a mic error if that fails too", async (t) => {
  const recovered = setup(t);
  const track = fakeTrack();
  recovered.engine.setTrack(track);
  recovered.engine.start();
  await flush();
  track.stopFails = true;
  recovered.engine.setEnabled(false);
  await flush();
  assert.equal(track.restartCalls, 1, "recaptured with the stored device and constraints");
  assert.deepEqual(recovered.micErrors, []);

  const broken = setup(t);
  const dead = fakeTrack();
  broken.engine.setTrack(dead);
  broken.engine.start();
  await flush();
  dead.stopFails = true;
  dead.restartFails = true;
  broken.pkg.made.at(-1).options.onOverload(0.95);
  await flush();
  assert.equal(broken.micErrors.length, 1);
  assert.equal(broken.engine.status, "failed", "the person sees a problem, not 'paused'");
});

// Value: protects=a new mic track gets its own processor on the same node, the old source no longer
// feeds it, and the node is drained with silence so nothing from the previous room reaches the next;
// fails_when=the old source stays hooked up, or the flush is dropped; why_new=the node-per-call design;
// seam=none; no_claim=real buffered audio (fakes)
test("a new mic track gets its own processor on the same node, which is drained between them", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { engine, pkg, mod } = setup(t);
  const first = fakeTrack();
  engine.setTrack(first);
  engine.start();
  await flush();
  const [node] = liveNodes(pkg);
  const firstSource = contexts[0].sources.at(-1);
  const second = fakeTrack({ muted: true });
  engine.setTrack(second);
  await flush();
  assert.equal(firstSource.targets.has(node.node), false, "the old source is unhooked");
  assert.ok(contexts[0].silence.targets.has(node.node), "silence drains the node");
  t.mock.timers.tick(mod.FLUSH_MS);
  await flush();
  assert.equal(contexts[0].silence.targets.has(node.node), false, "and stops after the flush");
  assert.ok(second.processor, "processor on the new track");
  assert.equal(pkg.made.length, 1, "the same node");
});


test("one source at a time: re-initialising the processor disconnects the previous source", async (t) => {
  const { engine } = setup(t);
  const track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  await flush();
  const processor = track.processor;
  const sources = [];
  const create = contexts[0].createMediaStreamSource.bind(contexts[0]);
  contexts[0].createMediaStreamSource = (stream) => { const node = create(stream); sources.push(node); return node; };
  await processor.restart({ track: { id: "mic-2" } });
  await processor.restart({ track: { id: "mic-3" } });
  assert.equal(sources[0].targets.size, 0, "first source disconnected");
  assert.equal(sources[1].targets.size, 1, "latest source routed");
});

// Value: protects=`pnpm install --frozen-lockfile` (the Dockerfile builder) succeeding with the
// noise-suppression devDependency, which drags in protobufjs through onnxruntime-web: pnpm 12 exits 1
// on any build script that pnpm-workspace.yaml neither allows nor denies;
// fails_when=the `protobufjs: false` entry is dropped while the package is still installed;
// why_new=no test reads pnpm-workspace.yaml; seam=none; no_claim=other new transitive build scripts
test("pnpm-workspace.yaml decides protobufjs's build script, so a frozen install does not exit 1", () => {
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(manifest.devDependencies["@workadventure/noise-suppression"], "0.2.0", "pinned exactly, dev only");
  assert.equal(manifest.dependencies?.["@workadventure/noise-suppression"], undefined, "never a runtime dependency");
  const workspace = readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
  assert.match(workspace, /^\s+protobufjs:\s*false\s*$/m);
});

// Value: protects=a fallback is not a dead end within the call: the switch turned on again after
// "paused" retries straight away (the documented setEnabled contract), and off then on after
// "failed" (what the mic menu's switch does, since it shows checked while failed) loads again and
// attaches a fresh node; fails_when=setEnabled(true) while a fallback stands is swallowed by the
// "already on" early return, or switching off keeps the fallback so the next on lands back in it;
// why_new=the switch test starts from a healthy engine and the overload test only clears a
// fallback through endCall; seam=none; no_claim=whether the machine keeps up the second time
test("after a fallback, the switch tries again: on retries 'paused', off then on retries 'failed'", async (t) => {
  const { engine, pkg, stored } = setup(t);
  const track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  await flush();
  liveNodes(pkg)[0].options.onOverload(0.9);
  await flush();
  assert.equal(engine.status, "paused");
  engine.setEnabled(true);
  await flush();
  assert.equal(engine.status, "on", "turning it on again retries");
  assert.equal(liveNodes(pkg).length, 1, "with one fresh node");
  assert.ok(track.processor, "attached again");

  liveNodes(pkg)[0].node.listeners.processorerror();
  await flush();
  assert.equal(engine.status, "failed");
  engine.setEnabled(false);
  assert.equal(engine.status, "off");
  engine.setEnabled(true);
  await flush();
  assert.equal(engine.status, "on", "off then on starts over");
  assert.equal(stored.get("huddlecafe.noise-suppression"), "1");
  assert.equal(liveNodes(pkg).length, 1);
});

// Value: protects=a room switch costs nothing: LiveKit unpublishes the old mic (setTrack(null))
// and publishes a new one, and the engine keeps its one AudioContext and its loaded model, makes
// no new warm-up, never flashes "loading", and attaches exactly one node to the new track;
// fails_when=losing the track is treated like the call ending (closing the context, dropping
// `ready`), which re-downloads or re-warms on every switch and flashes "Getting ready…";
// why_new=the new-track test swaps tracks directly and checks nodes, not the context, the
// warm-up count or the statuses announced; seam=none; no_claim=the provider deciding what a
// switch is (tests/chat-state.test.mjs, call-ends signal). Also: the new track waits for the node
// to drain the old room's audio (FLUSH_MS) before it is wired in (found in review).
test("a room switch keeps the context and the loaded model, with no 'loading' flash", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { mod, engine, pkg, statuses } = setup(t);
  const first = fakeTrack();
  engine.setTrack(first);
  engine.start();
  await flush();
  assert.equal(engine.status, "on");
  const made = pkg.made.length;

  engine.setTrack(null);
  await flush();
  const second = fakeTrack();
  engine.setTrack(second);
  await flush();
  assert.equal(second.processor, null, "not wired while the node still drains the old room");
  t.mock.timers.tick(mod.FLUSH_MS);
  await flush();

  assert.equal(contexts.length, 1, "one AudioContext for the call");
  assert.equal(contexts[0].closed, false);
  assert.equal(pkg.made.length, made, "the same node: no rebuild, no second warm-up");
  assert.equal(liveNodes(pkg).length, 1);
  assert.ok(second.processor, "the new track is processed");
  assert.deepEqual(statuses, ["on"], "nothing but 'on' was announced");
});

// Value: protects=switching off when the raw mic cannot be given back reports one mic error, keeps
// the status "off" and leaves the switch usable; fails_when=release() writes "failed" over "off" or
// stops owning its outcome, so the switch reads checked and further clicks do nothing;
// why_new=the existing recapture test only fails through overload with the switch on; seam=none;
// no_claim=real device loss (fake track)
test("switching off with a mic that cannot be given back stays off and keeps the switch usable", async (t) => {
  const { engine, micErrors } = setup(t);
  const track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  await flush();
  track.stopFails = true;
  track.restartFails = true;
  engine.setEnabled(false);
  await flush();
  assert.equal(micErrors.length, 1);
  assert.equal(engine.status, "off");
  track.stopFails = false;
  engine.setEnabled(true);
  await flush();
  assert.equal(engine.status, "on", "the switch still works");
});



// Value: protects=a click that cannot resume the AudioContext ends in "failed" (the "Reload the page"
// copy) with the raw mic kept, instead of a "Click anywhere" no click can answer; fails_when=the
// resume() rejection is swallowed again (a guard that was once weakened and restored); why_new=only the
// successful resume was tested; seam=none; no_claim=real autoplay policy (fake context)
test("a click that cannot start the audio context ends in 'failed', not a stuck 'waiting'", async (t) => {
  const { engine, windowListeners } = setup(t, { initialState: "suspended" });
  const track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  await flush();
  assert.equal(engine.status, "waiting");
  contexts[0].resume = async () => { throw new Error("NotAllowedError"); };
  windowListeners.pointerdown();
  await flush();
  assert.equal(engine.status, "failed");
  assert.equal(track.processor, null, "nothing attached; the raw mic is what goes out");
});

// Value: protects=a switch-on during a slow recapture is not overwritten by the old release's
// failure: the mic error is still reported, the new era stays "on" with its context open;
// fails_when=release() reads `enabled` at rejection time instead of when it started (found in
// review); why_new=a race introduced by an earlier owned-outcome fix; seam=none; no_claim=real timing
test("a release that fails after the switch came back on does not fail the new era", async (t) => {
  const { engine, micErrors } = setup(t);
  const track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  await flush();
  let failRestart;
  track.stopFails = true;
  track.restartTrack = () => new Promise((_resolve, reject) => { failRestart = () => reject(new Error("device gone")); });
  engine.setEnabled(false);
  await flush();
  engine.setEnabled(true);
  await flush();
  failRestart();
  await flush();
  assert.equal(micErrors.length, 1, "the dead mic is still reported");
  assert.equal(engine.status, "on");
  assert.equal(contexts.at(-1).closed, false, "the new era's context stays open");
});

// Value: protects=while LiveKit has unpublished the mic for a republish (same track, not stopped),
// a switch-off or a fallback still removes our processor, so the republished track never sends a
// closed context's silence; fails_when=a null track forgets the attached wiring (found in
// review); why_new=a regression from the one-node rewrite; seam=none; no_claim=LiveKit's
// real republish (fake track)
test("an unpublished-but-live mic is still released by a switch-off or a fallback", async (t) => {
  for (const turnAway of [(engine) => engine.setEnabled(false), (_engine, pkg) => pkg.made.at(-1).options.onOverload(0.9)]) {
    const { engine, pkg } = setup(t);
    const track = fakeTrack();
    engine.setTrack(track);
    engine.start();
    await flush();
    engine.setTrack(null);
    await flush();
    turnAway(engine, pkg);
    await flush();
    engine.setTrack(track);
    await flush();
    assert.equal(track.stopCalls, 1, "our processor is removed from the republished track");
    assert.equal(track.processor, null, `processor left after ${turnAway.toString().slice(0, 40)}; status ${engine.status}`);
  }
});

// Value: protects=a release skips a track LiveKit has stopped, so no microphone is recaptured
// for a track nobody uses; fails_when=the guard is dropped, or reads mediaStreamTrack (our
// processed track while attached, so never "ended"), and restartTrack runs on a dead track;
// why_new=new guard, moved to isStopped after review; seam=none; no_claim=LiveKit's real stop
test("a stopped track is not recaptured on release", async (t) => {
  const { engine } = setup(t);
  const track = fakeTrack();
  engine.setTrack(track);
  engine.start();
  await flush();
  track.isStopped = true;
  track.stopFails = true;
  engine.setEnabled(false);
  await flush();
  assert.equal(track.stopCalls, 0);
  assert.equal(track.restartCalls, 0);
});

// Value: protects=switching off while the processor attaches, with a mic that cannot be given back,
// reports the mic error (the track is still the live mic, not a replaced one); fails_when=attach()
// marks the release stale whenever the era changed (a guard that was once weakened and restored);
// why_new=state-matrix cell stale-era-same-track x recapture-fails; seam=none; no_claim=real timing
test("switching off while the processor attaches, with a mic that cannot be given back, reports the mic error", async (t) => {
  const { engine, micErrors } = setup(t);
  const track = fakeTrack();
  track.stopFails = true;
  track.restartFails = true;
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  const real = track.setProcessor;
  track.setProcessor = async (processor) => { await gate; return real(processor); };
  engine.setTrack(track);
  engine.start();
  await flush();
  engine.setEnabled(false);
  open();
  await flush();
  assert.equal(micErrors.length, 1, "the current mic is dead: say so");
  assert.equal(engine.status, "off");
});

// Value: protects=an attach that lands after the track was replaced releases the old track silently
// and attaches the new one; fails_when=the stale release reports the replaced track's failure or
// the new track is never attached; why_new=state-matrix cell stale-track-replaced x recapture-fails;
// seam=none; no_claim=real timing
test("an attach that lands after the track was replaced releases the old track silently and attaches the new one", async (t) => {
  const { engine, micErrors } = setup(t);
  const first = fakeTrack();
  first.stopFails = true;
  first.restartFails = true;
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  const real = first.setProcessor;
  first.setProcessor = async (processor) => { await gate; return real(processor); };
  engine.setTrack(first);
  engine.start();
  await flush();
  const second = fakeTrack();
  engine.setTrack(second);
  open();
  await flush();
  assert.equal(micErrors.length, 0);
  assert.equal(first.restartCalls, 1);
  assert.ok(second.processor);
  assert.equal(engine.status, "on");
});

// Value: protects=a setProcessor that rejects after LiveKit already put the processor on the track
// ends in "failed" with that processor removed, so the raw mic goes out, not a dead node's output;
// fails_when=the rejected attach is dropped without adopting the wiring, so fail() has nothing to
// release (found in review); why_new=only rejections before assignment were faked;
// seam=none; no_claim=LiveKit's real ordering inside setProcessor
test("a setProcessor that rejects after assigning the processor still removes it", async (t) => {
  const { engine } = setup(t);
  const track = fakeTrack();
  track.setProcessor = async (processor) => { track.processor = processor; throw new Error("replaceTrack failed"); };
  engine.setTrack(track);
  engine.start();
  await flush();
  assert.equal(engine.status, "failed");
  assert.equal(track.stopCalls, 1, "fail() released the adopted processor");
  assert.equal(track.processor, null);
});

// Value: protects=a rejected attach on a track that was replaced meanwhile is released quietly and
// the new track is attached, with no "failed"; fails_when=the rejection fails the engine even though
// a fresh track is waiting (found in review); why_new=only successful stale attaches were
// tested; seam=none; no_claim=real timing
test("a rejected attach on a replaced track is released quietly and the new track attaches", async (t) => {
  const { engine, micErrors } = setup(t);
  const first = fakeTrack();
  let reject;
  first.setProcessor = (processor) => new Promise((_resolve, no) => { first.processor = processor; reject = () => no(new Error("gone")); });
  engine.setTrack(first);
  engine.start();
  await flush();
  const second = fakeTrack();
  engine.setTrack(second);
  reject();
  await flush();
  assert.equal(engine.status, "on");
  assert.equal(micErrors.length, 0);
  assert.equal(first.processor, null, "the replaced track was given back");
  assert.ok(second.processor, "the new track is processed");
});

// Value: protects=an overload reported by a node of an earlier context (switched off and on again)
// does not pause the current one; fails_when=onOverload is not scoped to its own context (found
// in review); why_new=overload was only raised on the live node; seam=none;
// no_claim=the package's real overload timing
test("an overload from an earlier context's node does not pause the current one", async (t) => {
  const { engine, pkg } = setup(t);
  engine.setTrack(fakeTrack());
  engine.start();
  await flush();
  engine.setEnabled(false);
  await flush();
  engine.setEnabled(true);
  await flush();
  assert.equal(engine.status, "on");
  assert.equal(pkg.made.length, 2);
  pkg.made[0].options.onOverload(0.9);
  await flush();
  assert.equal(engine.status, "on", "a stale overload is ignored");
  pkg.made[1].options.onOverload(0.9);
  await flush();
  assert.equal(engine.status, "paused", "the live node's overload still pauses");
});

// Value: protects=an attach that lands while the mic is unpublished (track null, maybe a republish)
// keeps the processor, parked, and the republished track is processed with no extra stop;
// fails_when=a null track is treated as a replacement and the processor is torn off (found
// in review); why_new=null during attach was untested; seam=none; no_claim=LiveKit's real
// republish
test("an attach that lands while the mic is unpublished parks and resumes on republish", async (t) => {
  const { engine } = setup(t);
  const track = fakeTrack();
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  const real = track.setProcessor;
  track.setProcessor = async (processor) => { await gate; return real(processor); };
  engine.setTrack(track);
  engine.start();
  await flush();
  engine.setTrack(null);
  open();
  await flush();
  assert.ok(track.processor, "kept while unpublished");
  assert.equal(track.stopCalls, 0);
  engine.setTrack(track);
  await flush();
  assert.equal(engine.status, "on");
  assert.ok(track.processor);
  assert.equal(track.stopCalls, 0, "nothing torn off and put back");
});

// Value: protects=a mic track replaced while LiveKit has not stopped it gets our processor taken off,
// and a stopped one is left alone; fails_when=the replacement just forgets the old track (found
// in review) or recaptures a stopped one; why_new=the old track was assumed stopped;
// seam=none; no_claim=LiveKit's real setTrack ordering
test("a replaced track is released unless LiveKit already stopped it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  for (const stopped of [false, true]) {
    const { mod, engine } = setup(t);
    const first = fakeTrack();
    engine.setTrack(first);
    engine.start();
    await flush();
    first.isStopped = stopped;
    const second = fakeTrack();
    engine.setTrack(second);
    await flush();
    t.mock.timers.tick(mod.FLUSH_MS);
    await flush();
    assert.equal(first.stopCalls, stopped ? 0 : 1, `stopped=${stopped}`);
    assert.equal(first.restartCalls, 0);
    assert.ok(second.processor, `second attached, stopped=${stopped}`);
  }
});
