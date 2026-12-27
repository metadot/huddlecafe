import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ParticipantEvent, Track } from "livekit-client";
import { loader } from "./support/source-loader.mjs";

const setup = () => {
  const who = { user: { id: "member" }, sessionId: "login" };
  const live = { identity: "member", sid: "PA_member", state: 2 };
  const access = { access: { can: { call: true } }, office: { ownerId: null }, tenantName: "Alex" };
  const hints = [];
  const service = {
    listParticipants: async () => [live],
    sendData: async (...args) => { hints.push(args); },
  };
  const load = loader({
    "@/lib/auth": { getCurrentSession: async () => who },
    "@/lib/access": { officeAccess: () => access },
    "@/lib/db": { db: {} },
    "@/lib/livekit/server": { getLiveKitServerConfig: () => ({}) },
    "@/lib/livekit/eviction": { createRoomService: () => service },
  });
  const { roomRadio } = load("src/lib/room-radio/server.ts");
  const caller = { officeId: "room", participantSid: live.sid };
  const read = () => roomRadio(who, caller);
  const change = (snapshot, station) => roomRadio(who, caller, {
    generation: snapshot.generation, expectedRevision: snapshot.revision,
    ...(station ? { type: "tune", stationId: station } : { type: "off" }),
  });
  const { radioOnAir } = load("src/lib/room-radio/store.ts");
  return { read, change, access, service, who, live, hints, radioOnAir };
};

test.beforeEach(() => { delete globalThis[Symbol.for("huddlecafe.live-radio")]; });

// Value: protects=one shared station and intentional Off; fails_when=two stale drafts overwrite each other or Off goes unnoticed;
// why_new=independent room revision and live proof; seam=controlled participant and clock; no_claim=real browser playback.
test("concurrent first tunes, Off marker, cooldown boundaries and no-op changes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 40000 });
  const { read, change, hints, radioOnAir } = setup();
  const off = await read();
  assert.equal(off.stationId, null);
  assert.equal(radioOnAir("room"), false);
  const results = await Promise.all([change(off,"jazz-fm"), change(off,"9128")]);
  assert.equal(results.filter(r => r.success).length, 1);
  assert.equal(results.find(r => !r.success).code, "RADIO_CONFLICT");
  const tuned = await read();
  assert.equal(radioOnAir("room"), true);
  assert.equal(radioOnAir("other"), false);
  assert.equal(tuned.revision, 1);
  assert.equal((await change(tuned, tuned.stationId)).revision, 1);
  const stopped = await change(tuned, null);
  assert.equal(radioOnAir("room"), false);
  assert.equal(stopped.lastOffRevision, 2);
  assert.equal((await change(stopped, null)).revision, 2);
  t.mock.timers.tick(4999);
  assert.equal((await change(stopped,"radio-fish")).retryAfterMs, 1);
  t.mock.timers.tick(1);
  const next = await change(stopped,"radio-fish");
  assert.equal(next.lastOffRevision, 2);
  assert.equal(next.revision, 3);
  assert.equal((await change(next,null)).retryAfterMs, 25000);
  t.mock.timers.tick(25000);
  assert.equal((await change(next,null)).lastOffRevision, 4);
  assert.equal(hints.length, 4);
});

test("only a current caller can read, only the tenant can change their office, access is rechecked after waits", async () => {
  const { read, change, access, live, service, hints } = setup();
  const off = await read();
  assert.equal((await change(off,"https://example.com")).code, "RADIO_INVALID_COMMAND");
  assert.equal((await change({...off,generation:"old"}, "radio-fish")).code,"RADIO_GENERATION_CHANGED");
  access.office.ownerId = "tenant";
  assert.equal((await read()).canTune,false);
  assert.equal((await change(off,"radio-fish")).code,"RADIO_TENANT_ONLY");
  access.office.ownerId = live.identity;
  live.state = 1;
  assert.equal((await read()).code, "RADIO_NOT_JOINED");
  live.state = 2;
  live.sid = "PA_different";
  assert.equal((await change(off,"radio-fish")).code,"RADIO_NOT_JOINED");
  live.sid = "PA_member";
  service.listParticipants = async () => { access.access.can.call = false; return [live]; };
  assert.equal((await change(off,"radio-fish")).code, "RADIO_FORBIDDEN");
  assert.equal(hints.length,0);
});

test("failed notice leaves the commit intact, and repeated changes are bounded", async () => {
  const { read, change, service } = setup();
  service.sendData = async () => { throw Error("offline"); };
  const after = await change(await read(),"9128");
  assert.equal(after.warning,"RADIO_HINT_FAILED");
  assert.equal((await read()).stationId,"9128");
  for(let i=0;i<9;i++) assert.equal((await change(after,"9128")).success,true);
  assert.equal((await change(after,"9128")).code,"RADIO_RATE_LIMIT");
});

test("production callers can tune and see the station without a feature flag", async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, NODE_ENV: "production" };
  delete process.env.ROOM_RADIO_LIVE;
  const { read, change, radioOnAir } = setup();
  const off = await read();
  assert.equal(off.success, true);
  assert.equal((await change(off, "gold")).success, true);
  assert.equal((await read()).stationId, "gold");
  assert.equal(radioOnAir("room"), true);
});

test("the dial has five unique broadcasts and no URL provided by a caller is playable", (t) => {
  const { stations } = loader({})("src/lib/room-radio/catalog.ts");
  assert.equal(stations.length, 5);
  assert.equal(new Set(stations.map(s => s.id)).size, 5);
  assert.equal(new Set(stations.map(s => s.stream)).size, 5);
  const { radio, players, accept } = playback(null);
  t.after(() => radio.dispose());
  radio.stop();
  for (const [i, station] of stations.entries()) {
    assert.equal(new URL(station.stream).protocol, "https:");
    accept({ revision: i + 2, stationId: station.id, stream: "https://example.org/ignored" });
    assert.equal(players.length, i);
    radio.listen();
    const player = players.at(-1);
    assert.equal(player.src, station.stream);
    assert.ok(!player.loop && !player.onloadedmetadata, "live audio never loops or seeks");
    player.onended();
    assert.equal(radio.get().enabled, false);
    assert.equal(player.src, "");
  }
  accept({ revision: 100, stationId: "https://example.org/not-a-station" });
  radio.listen();
  assert.equal(players.length, 5);
});

function playback(initialStation = "9128", stubs = {}) {
  const { RadioSession } = loader(stubs)("src/lib/room-radio/session.ts");
  const players = [];
  const radio = new RadioSession({ officeId: "office", participantSid: "PA_1" }, () => {
    const player = { muted: false, pause() { this.paused=true; }, load() {}, removeAttribute() { this.src = ""; },
      play() { return new Promise((resolve,reject)=>Object.assign(this,{resolve,reject})); } };
    players.push(player);
    return player;
  });
  const snapshot = { success: true, generation: "one", revision: 1, stationId: "9128", lastOffRevision: 0, canTune: true, tenant: null };
  const accept = (patch={}) => radio.accept({ ...snapshot, ...patch }, { wall: Date.now(), monotonic: performance.now() });
  accept({ stationId: initialStation });
  return { radio, players, accept };
}

test("a suspended graph keeps native sound, then uses one filtered output until Stop", (t) => {
  const connections = [];
  const disconnected = [];
  const node = name => ({ name, connect(next) { connections.push([this, next]); }, disconnect() { disconnected.push(this); } });
  const param = () => ({ value: 0, setTargetAtTime(value) { this.value = value; } });
  const source = node("radio"), preamp = { ...node("preamp"), gain: param() };
  const analyser = { ...node("meter"), frequencyBinCount: 2048, getByteFrequencyData() {} };
  const filters = [];
  const resumeContext = t.mock.fn(() => new Promise(() => {}));
  const context = Object.assign(new EventTarget(), {
    state: "suspended", sampleRate: 48000, currentTime: 1, destination: node("speakers"),
    resume: resumeContext,
    createGain: () => preamp,
    createBiquadFilter() {
      const filter = { ...node("band"), frequency: param(), Q: param(), gain: param() };
      filters.push(filter);
      return filter;
    },
    createAnalyser: () => analyser,
    createMediaElementSource(element) {
      assert.equal(element, players[0]);
      return source;
    },
  });
  const { radio, players } = playback("gold", {
    "@/lib/audio/chat-sounds": { sharedAudioContext: () => context, primeChatSounds() {} },
  });
  t.after(() => radio.dispose());
  players[0].onplaying();
  assert.equal(radio.readSpectrum(), null);
  assert.ok(!connections.some(([from]) => from === source));
  assert.equal(radio.get().playing, true);
  context.state = "running";
  context.dispatchEvent(new Event("statechange"));
  const bandGains = () => filters.map(f => f.gain.value);
  assert.deepEqual(bandGains(), [5, 4, 3, 1, 0, 0, 0, 1, 2, 2], "the ten displayed gains reach the speakers at 25% volume");
  assert.deepEqual(filters.map(f => f.frequency.value), [31, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]);
  assert.deepEqual([filters[0].type, filters.at(-1).type], ["lowshelf", "highshelf"]);
  radio.volume(100);
  assert.deepEqual(bandGains(), Array(10).fill(0));
  radio.volume(50);
  assert.deepEqual(bandGains(), [3, 3, 2, 1, 0, 0, 0, 1, 1, 2]);
  const path = [preamp, ...filters, analyser, context.destination];
  assert.deepEqual(connections, [...path.slice(0, -1).map((from, i) => [from, path[i + 1]]), [source, preamp]]);
  const eq = { enabled: true, preset: "Custom", custom: { preamp: -6, bands: [0, 0, 0, 0, 0, 0, -12, 0, 0, 0] } };
  radio.setEqualizer(eq);
  radio.volume(25);
  assert.deepEqual(bandGains(), eq.custom.bands);
  assert.equal(preamp.gain.value, 10 ** (-6 / 20));
  radio.setEqualizer({ ...eq, enabled: false, preset: "Loudness" });
  assert.equal(preamp.gain.value, 1);
  assert.ok(filters.every(f => f.gain.value === 0));
  assert.equal(radio.readSpectrum().length, 24);
  radio.readSpectrum();
  assert.equal(connections.filter(([, to]) => to === context.destination).length, 1);
  context.state = "interrupted";
  context.dispatchEvent(new Event("statechange"));
  assert.equal(radio.get().interrupted, true);
  t.mock.method(radio, "refresh", async () => {});
  radio.resume();
  assert.equal(resumeContext.mock.callCount(), 1, "returning to the tab tries to wake the routed output");
  assert.equal(radio.get().interrupted, true, "a pending resume still offers a manual retry");
  context.state = "running";
  context.dispatchEvent(new Event("statechange"));
  assert.equal(radio.get().interrupted, false);
  assert.equal(players.length, 1, "automatic recovery keeps the same stream");
  context.state = "suspended";
  context.dispatchEvent(new Event("statechange"));
  radio.listen();
  assert.equal(players[0].src, "");
  assert.equal(players.length, 2, "Listen reconnects inside the gesture if output is still blocked");
  radio.stop();
  assert.equal(radio.get().interrupted, false);
  context.state = "running";
  context.dispatchEvent(new Event("statechange"));
  assert.equal(radio.get().enabled, false, "an old context event cannot undo Stop listening");
  assert.deepEqual(disconnected, [source, ...path.slice(0, -1)]);
  assert.equal(radio.readSpectrum(), null);
});

test("Loudness is the default EQ preset and every named preset defines its full sound", () => {
  const { curves, activeCurve, isEqualizer, readPlayerSettings } = loader({})("src/lib/room-radio/player-settings.ts");
  const initial = readPlayerSettings().equalizer;
  assert.deepEqual(initial, { preset: "Loudness", enabled: true });
  assert.deepEqual(activeCurve(initial, 0.25), { preamp: 0, bands: [5, 4, 3, 1, 0, 0, 0, 1, 2, 2] });
  assert.deepEqual(activeCurve(initial, 1), curves.Flat);
  assert.deepEqual(activeCurve(initial, null), { preamp: -4, bands: [3, 3, 2, 1, 0, 0, 0, 1, 1, 2] });
  for (const [name, curve] of Object.entries(curves)) {
    const eq = { preset: name, enabled: false };
    assert.ok(isEqualizer(eq));
    assert.deepEqual(activeCurve(eq, 0), curve);
    if (name !== "Loudness") assert.deepEqual(activeCurve(eq, 1), curve);
  }
  for (const patch of [{ enabled: 1 }, { preset: "Custom" }, { preset: "unknown" }, { preset: "constructor" }]) {
    assert.equal(isEqualizer({ ...initial, ...patch }), false);
  }
  for (const patch of [{ bands: [1] }, { bands: Array(10) }, { bands: Array(10).fill(NaN) }, { preamp: 13 }]) {
    assert.equal(isEqualizer({ ...initial, custom: { ...curves.Flat, ...patch } }), false);
  }
});

test("the VU tap reads rectified stereo levels against the printed scale and releases only its branch", () => {
  const { createVuMeter } = loader({})("src/lib/room-radio/vu-meter.ts");
  const wires = [], removed = [];
  const node = name => ({
    name,
    connect(to, output = 0) { wires.push([name, output, to.name]); },
    disconnect(to) { removed.push([name, to?.name]); },
  });
  const stereo = node("stereo"), splitter = node("split"), analysers = [];
  const amplitudes = [10 ** (-18 / 20), 0]; // a -18 dBFS sine is the 0 VU scale mark
  const output = { ...node("output"), context: {
    createGain: () => stereo,
    createChannelSplitter(channels) { assert.equal(channels, 2); return splitter; },
    createAnalyser() {
      const channel = analysers.length;
      const analyser = { ...node("channel" + channel), getFloatTimeDomainData(samples) {
        for (let i = 0; i < samples.length; i++) samples[i] = amplitudes[channel] * Math.sin(2 * Math.PI * i / 64);
      } };
      analysers.push(analyser);
      return analyser;
    },
  } };
  const meter = createVuMeter(output);
  assert.deepEqual([stereo.channelCount, stereo.channelCountMode, stereo.channelInterpretation], [2, "explicit", "speakers"]);
  assert.deepEqual(wires, [["output", 0, "stereo"], ["stereo", 0, "split"],
    ["split", 0, "channel0"], ["split", 1, "channel1"]]);
  const [left, right] = meter.read();
  assert.ok(Math.abs(left - 10 ** (-3 / 20)) < .002, "0 VU is below the +3 VU end stop");
  assert.equal(right, 0);
  amplitudes.splice(0, 2, 0, 1);
  assert.deepEqual(Array.from(meter.read()), [0, 1], "right channel clamps at the end stop");
  meter.dispose();
  assert.deepEqual(removed, [["output", "stereo"], ["stereo", undefined], ["split", undefined],
    ["channel0", undefined], ["channel1", undefined]]);
});

test("old Loudness selections restore Loudness, and only hand-edited gains create a personal preset", t => {
  const { curves, readPlayerSettings, savePlayerSetting } = loader({})("src/lib/room-radio/player-settings.ts");
  const storage = new Map();
  globalThis.window = { localStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  } };
  t.after(() => { delete globalThis.window; });
  const restore = old => {
    storage.set("huddlecafe.radio.eq", JSON.stringify(old));
    return readPlayerSettings().equalizer;
  };
  const custom = { bands: curves.Warm.bands, preamp: -5 };
  assert.deepEqual(restore({ ...curves.Warm, enabled: false, loudness: true }), { enabled: false, preset: "Loudness" });
  assert.deepEqual(restore({ ...custom, enabled: true, loudness: true }), { enabled: true, preset: "Loudness", custom });
  assert.deepEqual(restore({ ...curves.Flat, enabled: true, loudness: false }), { enabled: true, preset: "Flat" });
  assert.deepEqual(restore({ ...curves.Flat, enabled: true }), { enabled: true, preset: "Loudness" });
  assert.deepEqual(restore({ ...curves.Warm, enabled: true }), { enabled: true, preset: "Warm" });
  assert.deepEqual(restore({ ...custom, enabled: false }), { enabled: false, preset: "Custom", custom });
  for (const preset of [...Object.keys(curves), "Custom"]) {
    const saved = { enabled: false, preset, custom };
    savePlayerSetting("equalizer", saved);
    assert.deepEqual(readPlayerSettings().equalizer, saved);
  }
});

test("room transport starts, retunes and stops playback, while a local stop survives later broadcasts", async (t) => {
  const { radio, players, accept } = playback(null);
  const { radioAudible } = loader({})("src/lib/room-radio/session.ts");
  t.after(() => radio.dispose());
  assert.equal(players.length, 0);
  accept({ revision: 2, stationId: "gold" });
  assert.equal(players.length, 1, "a room tune starts audio without a local Listen");
  const audible = () => radioAudible(radio.get());
  assert.equal(audible(), false, "still buffering");
  players[0].onplaying();
  assert.equal(audible(), true);
  players[0].onwaiting();
  assert.equal(audible(), false);
  players[0].onplaying();
  radio.volume(0);
  assert.equal(audible(), false);
  radio.volume(25);
  assert.equal(audible(), true);
  radio.deafen(true);
  assert.equal(audible(), false);
  radio.deafen(false);
  radio.mute();
  accept({ revision: 3, stationId: "radio-fish" });
  assert.equal(players[0].src, "");
  assert.equal(players[1].muted, true);
  players[1].onplaying();
  assert.equal(audible(), false);
  players[0].reject(Error("obsolete"));
  await Promise.resolve();
  assert.equal(radio.get().enabled, true);
  radio.mute();
  assert.equal(audible(), true);
  // Off and a subsequent Play of the same preset can arrive in one read.
  accept({ revision: 5, lastOffRevision: 4, stationId: "radio-fish" });
  assert.equal(players[1].src, "");
  assert.equal(players.length, 3);
  assert.equal(audible(), false);
  accept({ revision: 6, lastOffRevision: 6, stationId: null });
  assert.equal(players[2].src, "");
  accept({ revision: 7, lastOffRevision: 6, stationId: "gold" });
  assert.equal(players.length, 4);
  radio.stop();
  players[3].resolve();
  await Promise.resolve();
  accept({ revision: 9, lastOffRevision: 8, stationId: "jazz-fm" });
  assert.equal(players.length, 4);
  assert.equal(radio.get().enabled, false);
  assert.equal(audible(), false);
});

test("joining a broadcast attempts playback once, and a blocked browser can start it with Listen", async (t) => {
  const { radio, players, accept } = playback();
  t.after(() => radio.dispose());
  assert.equal(players.length, 1);
  players[0].reject(new DOMException("User gesture required", "NotAllowedError"));
  await Promise.resolve();
  assert.equal(players[0].src, "");
  assert.equal(radio.get().playing, false);
  assert.match(radio.get().notice, /Choose Listen/);
  accept();
  assert.equal(players.length, 1);
  radio.listen();
  players[1].onplaying();
  assert.equal(radio.get().playing, true);
  assert.equal(radio.get().notice, "");
});

test("a capture releases the source before the picker, cancellation never resumes it, old reads cannot revive a session", (t) => {
  const { radio, players, accept } = playback();
  t.after(() => radio.dispose());
  radio.listen();
  radio.capture(true);
  assert.equal(players[0].src,"");
  radio.listen();
  assert.equal(players.length,1);
  radio.capture(false);
  assert.equal(players.length,1);
  radio.listen();
  accept({generation:"two",revision:0,stationId:null});
  assert.equal(players[1].src,"");
  assert.equal(radio.get().enabled,false);
  radio.accept({success:true,generation:"two",revision:5,stationId:"radio-fish",lastOffRevision:0}, {wall:Date.now()-50000, monotonic:performance.now()});
  radio.listen();
  assert.equal(players.length,2);
});

test("the optional radio budget cannot queue or displace call work", async (t) => {
  const key = Symbol.for("huddlecafe.livekit-room-operations");
  delete globalThis[key];
  t.after(() => delete globalThis[key]);
  const { roomOperation } = loader({})("src/lib/livekit/room-operations.ts");
  const pending = Promise.withResolvers();
  const slow = Array.from({length:2},()=>roomOperation(()=>pending.promise,"radio"));
  await assert.rejects(roomOperation(async()=>{}, "radio"), /LIVEKIT_RADIO_BUSY/);
  assert.equal(await roomOperation(async()=>"join"),"join");
  pending.resolve();
  await Promise.all(slow);
});

test("a shared audio track still blocks listening after the picture ends", (t) => {
  const { radio, players, accept } = playback(null);
  const cleanup = [];
  globalThis.window = new EventTarget();
  globalThis.document = new EventTarget();
  t.after(() => {
    for (const fn of cleanup) fn();
    delete globalThis.window;
    delete globalThis.document;
  });
  t.mock.method(radio, "resume", () => {});
  const { useRadioRuntime } = loader({
    react: {
      createContext: () => null, useCallback: fn => fn, useMemo: () => radio,
      useRef: current => ({ current }),
      useLayoutEffect(fn) { const dispose = fn(); if (dispose) cleanup.push(dispose); },
    },
  })("src/components/office/radio-runtime.tsx");
  let sound = {};
  const localParticipant = Object.assign(new EventEmitter(), {
    isScreenShareEnabled: false,
    getTrackPublication: source => source === Track.Source.ScreenShareAudio ? sound : undefined,
  });
  const room = Object.assign(new EventEmitter(), { localParticipant });
  const { beginPicker } = useRadioRuntime(room, "office", "PA_1", false);
  accept({ revision: 2 });
  radio.listen();
  assert.equal(players.length, 0);
  const finish = beginPicker();
  finish();
  radio.listen();
  assert.equal(players.length, 0);
  sound = undefined;
  localParticipant.emit(ParticipantEvent.LocalTrackUnpublished);
  assert.equal(players.length, 0);
  radio.listen();
  assert.equal(players.length, 1);
  localParticipant.isScreenShareEnabled = true;
  localParticipant.emit(ParticipantEvent.LocalTrackPublished);
  assert.equal(players[0].src, "");
});

test("a browser pause stops following, including across a retune", (t) => {
  const { radio, players, accept } = playback();
  t.after(() => radio.dispose());
  radio.listen();
  players[0].onplaying();
  players[0].onpause?.();
  assert.equal(radio.get().enabled, false);
  accept({ revision: 2, stationId: "gold" });
  assert.equal(players.length, 1);
});

test("a refusal with an empty response body still revokes listening consent", async (t) => {
  const { radio, players } = playback();
  t.after(() => radio.dispose());
  const before = radio.get().room;
  radio.listen();
  const requests = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  await radio.refresh();
  requests.mock.mockImplementation(async () => Response.json(before));
  await radio.refresh();
  assert.equal(radio.get().enabled, false);
  assert.equal(players.length, 1);
});

test("a denied tune disconnects before the next read and a later recovery stays silent", async (t) => {
  const { radio, players } = playback();
  t.after(() => radio.dispose());
  const before = radio.get().room;
  const pending = Promise.withResolvers();
  const requests = t.mock.method(globalThis, "fetch", () => pending.promise);
  radio.listen();
  players[0].onplaying();
  const read = radio.refreshAfterChange({ success: false, code: "RADIO_FORBIDDEN" });
  assert.equal(players[0].src, "");
  assert.equal(radio.get().enabled, false);
  assert.equal(radio.get().room, null);
  pending.resolve(new Response(null, { status: 503 }));
  await read;
  requests.mock.mockImplementation(async () => Response.json(before));
  await radio.refresh();
  assert.equal(radio.get().ready, true);
  assert.equal(players.length, 1);
});

test("only server hints for this office trigger fresh reads, and expiry is measured from request start", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const { radio, players } = playback();
  t.after(() => radio.dispose());
  const { RADIO_TOPIC } = loader({})("src/lib/room-radio/catalog.ts");
  const payload = new TextEncoder().encode(JSON.stringify({ officeId: "office", revision: 2 }));
  const read = t.mock.method(radio, "refresh", async () => {});
  radio.hint(payload, { identity: "participant" }, 0, RADIO_TOPIC);
  radio.hint(payload, undefined, 0, RADIO_TOPIC, 0, "departed-participant");
  radio.hint(payload, undefined, 0, "other");
  radio.hint(new Uint8Array([255]), undefined, 0, RADIO_TOPIC);
  assert.equal(read.mock.callCount(), 0);
  radio.hint(payload, undefined, 0, RADIO_TOPIC);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(radio.get().room.revision, 1);
  radio.accept({ ...radio.get().room, revision: 2 }, { wall: Date.now() - 7000, monotonic: performance.now() });
  radio.listen();
  players[0].onplaying();
  t.mock.timers.tick(37999);
  assert.equal(radio.get().playing, true);
  t.mock.timers.tick(1);
  assert.equal(radio.get().enabled, false);
  assert.equal(players[0].src, "");
});

// A server hint often wins the race against the caller's own action response.
// Playback must use the read that started after the change was confirmed.
test("a pending hint read cannot undo playback after a room tune", async (t) => {
  const { radio, players } = playback();
  t.after(() => radio.dispose());
  const old = Promise.withResolvers();
  const before = radio.get().room;
  const requests = t.mock.method(globalThis, "fetch", async () => old.promise);
  const hint = radio.refresh();
  requests.mock.mockImplementation(async () => Response.json({ ...before, revision: 2, stationId: "gold" }));
  await radio.refreshAfterChange();
  assert.equal(radio.get().room.stationId, "gold");
  assert.equal(players[0].src, "");
  old.resolve(Response.json(before));
  await hint;
  assert.equal(players.length, 2);
  assert.equal(players[1].src, "https://cdn.onlyhitsradio.net/gold");
  assert.equal(players[1].crossOrigin, "anonymous");
});

test("track lookups use each preset’s public title, share requests and recover from missing metadata", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const { nowPlaying } = loader({})("src/lib/room-radio/now-playing.ts");
  const payloads = {
    "gold.json": { text: "Gold artist - Gold song" },
    "onlyhits.json": { text: "Pop artist - Pop song" },
    "live.php": { now: { title: "Jazz artist - Jazz song" } },
    "status.json": { song: "Fish artist - Fish song" },
    status: { current_track: { title: "Ambient artist - Ambient song" } },
  };
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "error");
    return Response.json(payloads[new URL(url).pathname.split("/").at(-1)]);
  });
  const presets = ["gold", "only-hits", "jazz-fm", "radio-fish", "9128"];
  const titles = await Promise.all([...presets, "gold"].map(nowPlaying));
  assert.deepEqual(titles, ["Gold", "Pop", "Jazz", "Fish", "Ambient", "Gold"].map(name => name + " artist - " + name + " song"));
  assert.equal(fetch.mock.callCount(), 5);
  t.mock.timers.tick(20_000);
  fetch.mock.mockImplementation(async () => Response.json({ text: null }));
  assert.equal(await nowPlaying("gold"), null, "a missing title clears the previous song");
  t.mock.timers.tick(20_000);
  fetch.mock.mockImplementation(async () => Response.json({ text: "New song" }));
  assert.equal(await nowPlaying("gold"), "New song");
});

test("a confirmed room Stop releases the player even while the next authorized read is pending", async (t) => {
  const { radio, players } = playback();
  t.after(() => radio.dispose());
  players[0].onplaying();
  const off = { ...radio.get().room, revision: 2, lastOffRevision: 2, stationId: null };
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", () => pending.promise);
  const refresh = radio.refreshAfterChange(off);
  assert.equal(players[0].src, "");
  assert.equal(radio.get().playing, false);
  assert.equal(radio.get().room.stationId, null);
  pending.resolve(Response.json(off));
  await refresh;
  assert.equal(radio.get().enabled, true, "still follows the next room Play");
});

test("replacing a participant SID keeps a caller’s personal audio choices", (t) => {
  const { RadioSession, listeningPreferences } = loader({})("src/lib/room-radio/session.ts");
  const preferences = listeningPreferences();
  const caller = { officeId: "office", participantSid: "PA_1" };
  const first = new RadioSession(caller, undefined, preferences);
  first.mute();
  first.volume(65);
  first.stop();
  first.dispose();
  const next = new RadioSession({ ...caller, participantSid: "PA_2" },
    () => assert.fail("a reconnect must respect Stop listening"), preferences);
  t.after(() => next.dispose());
  next.accept({ success: true, generation: "one", revision: 1, lastOffRevision: 0, stationId: "gold" },
    { wall: Date.now(), monotonic: performance.now() });
  assert.equal(next.get().enabled, false);
  assert.equal(next.get().muted, true);
  assert.equal(next.get().volume, 65);
});

// Value: protects=walking into a quiet room is not met by a large stereo, while a room with music
// on still shows what is playing and how to stop it; fails_when=the full player opens for someone
// who never asked, or a saved choice is ignored; seam=stubbed localStorage; no_claim=the player's look
test("the radio waits to be opened, unless the room has it on or you chose otherwise", t => {
  const { readRadioLayout, radioMode } = loader({})("src/lib/room-radio/player-settings.ts");
  const storage = new Map();
  globalThis.window = { localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) } };
  t.after(() => { delete globalThis.window; });
  const fresh = readRadioLayout();
  assert.equal(radioMode(fresh, false), "closed");
  assert.equal(radioMode(fresh, true), "full");
  for (const mode of ["full", "mini", "closed"]) {
    storage.set("huddlecafe.radio.layout", JSON.stringify({ mode, position: null }));
    assert.equal(radioMode(readRadioLayout(), false), mode);
    assert.equal(radioMode(readRadioLayout(), true), mode);
  }
});

// Value: protects=each size of the radio comes back where you left it, and a layout saved before the big one could move
// still opens; fails_when=moving one size moves the other, or an older or broken saved layout loses your choice;
// seam=stubbed localStorage; no_claim=the drag itself (e2e/room-radio.spec.ts)
test("the big radio and the small one each remember their own place", t => {
  const { readRadioLayout } = loader({})("src/lib/room-radio/player-settings.ts");
  let saved = null;
  globalThis.window = { localStorage: { getItem: () => saved } };
  t.after(() => { delete globalThis.window; });
  assert.deepEqual(readRadioLayout(), { mode: null, position: null, fullPosition: null });
  const read = layout => { saved = JSON.stringify(layout); return readRadioLayout(); };
  const both = { mode: "full", position: { x: 1, y: 2 }, fullPosition: { x: 30, y: 40 } };
  assert.deepEqual(read(both), both);
  assert.deepEqual(read({ mode: "mini", position: { x: 1, y: 2 } }), { mode: "mini", position: { x: 1, y: 2 }, fullPosition: null });
  assert.deepEqual(read({ mode: "full", position: null, fullPosition: { x: "left", y: 2 } }), { mode: "full", position: null, fullPosition: null });
});
