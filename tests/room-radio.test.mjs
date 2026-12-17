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
    "@/lib/room-radio/config": { radioPilotEnabled: () => true },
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
  const disabled = loader({ "@/lib/room-radio/config": { radioPilotEnabled: () => false } });
  assert.equal(disabled("src/lib/room-radio/store.ts").radioOnAir("room"), false);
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

test("the pilot stays off in production even with an explicit live flag", () => {
  const { radioPilotEnabled } = loader({})("src/lib/room-radio/config.ts");
  assert.equal(radioPilotEnabled("development","true"),true);
  assert.equal(radioPilotEnabled("production","true"),false);
  assert.equal(radioPilotEnabled("test","1"),false);
});

test("the dial has five unique broadcasts and no URL provided by a caller is playable", (t) => {
  const { stations } = loader({})("src/lib/room-radio/catalog.ts");
  assert.equal(stations.length, 5);
  assert.equal(new Set(stations.map(s => s.id)).size, 5);
  assert.equal(new Set(stations.map(s => s.stream)).size, 5);
  const { radio, players, accept } = playback();
  t.after(() => radio.dispose());
  for (const [i, station] of stations.entries()) {
    assert.equal(new URL(station.stream).protocol, "https:");
    accept({ revision: i + 2, stationId: station.id, stream: "https://example.org/ignored" });
    assert.equal(players.length, i);
    radio.listen();
    const player = players.at(-1);
    assert.equal(player.src, station.stream);
    assert.ok(!player.loop && !player.onloadedmetadata, "live audio never loops or seeks");
    player.onended();
    assert.equal(radio.get().following, false);
    assert.equal(player.src, "");
  }
  accept({ revision: 100, stationId: "https://example.org/not-a-station" });
  radio.listen();
  assert.equal(players.length, 5);
});

function playback() {
  const { RadioSession } = loader({})("src/lib/room-radio/session.ts");
  const players = [];
  const radio = new RadioSession({ officeId: "office", participantSid: "PA_1" }, () => {
    const player = { muted: false, pause() { this.paused=true; }, load() {}, removeAttribute() { this.src = ""; },
      play() { return new Promise((resolve,reject)=>Object.assign(this,{resolve,reject})); } };
    players.push(player);
    return player;
  });
  const snapshot = { success: true, generation: "one", revision: 1, stationId: "9128", lastOffRevision: 0, canTune: true, tenant: null };
  const accept = (patch={}) => radio.accept({ ...snapshot, ...patch }, { wall: Date.now(), monotonic: performance.now() });
  accept();
  return { radio, players, accept };
}

test("no preview, mute follows retunes, Stop wins late playback and missed Off revokes consent", async (t) => {
  const { radio, players, accept } = playback();
  t.after(() => radio.dispose());
  assert.equal(players.length,0);
  radio.listen();
  radio.mute();
  accept({ revision: 2, stationId: "radio-fish" });
  assert.equal(players[0].src,"");
  assert.equal(players[1].muted,true);
  players[0].reject(Error("obsolete"));
  await Promise.resolve();
  assert.equal(radio.get().following,true);
  radio.deafen(true);
  radio.deafen(false);
  assert.equal(players[1].muted,true);
  accept({ revision:4, lastOffRevision:3, stationId:"jazz-fm" });
  assert.equal(players.length,2);
  assert.equal(radio.get().following,false);
  radio.listen();
  radio.stop();
  players[2].resolve();
  await Promise.resolve();
  assert.equal(players[2].src,"");
  assert.equal(radio.get().following,false);
  accept({revision:5,lastOffRevision:3});
  assert.equal(players.length,3);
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
  assert.equal(radio.get().following,false);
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
  const { radio, players } = playback();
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
  assert.equal(radio.get().following, false);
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
  assert.equal(radio.get().following, false);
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
  assert.equal(radio.get().following, false);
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
  assert.equal(radio.get().following, false);
  assert.equal(players[0].src, "");
});

// A server hint often wins the race against the caller's own action response.
// Tune & listen must await a read that started after the change was confirmed.
test("a pending hint read cannot lose a tune-and-listen click", async (t) => {
  const { radio, players } = playback();
  t.after(() => radio.dispose());
  const old = Promise.withResolvers();
  const before = radio.get().room;
  const requests = t.mock.method(globalThis, "fetch", async () => old.promise);
  const hint = radio.refresh();
  requests.mock.mockImplementation(async () => Response.json({ ...before, revision: 2, stationId: "gold" }));
  await radio.refreshAfterChange();
  assert.equal(radio.get().room.stationId, "gold");
  assert.equal(players.length, 0);
  radio.listen();
  old.resolve(Response.json(before));
  await hint;
  assert.equal(players.length, 1);
  assert.equal(players[0].src, "https://cdn.onlyhitsradio.net/gold");
  assert.equal(players[0].crossOrigin, "anonymous");
});
