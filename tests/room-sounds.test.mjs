import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

// The cues for other people in the room you are in.
// The module is loaded with a fake LiveKit and a recording speaker, so the test hears
// exactly which cue each room event makes.
const livekit = {
  ConnectionState: { Connected: "connected", Reconnecting: "reconnecting", Disconnected: "disconnected" },
  RoomEvent: { DataReceived: "dataReceived", ParticipantConnected: "participantConnected", ParticipantDisconnected: "participantDisconnected", TrackPublished: "trackPublished",
    ConnectionStateChanged: "connectionStateChanged", Reconnected: "reconnected" },
  Track: { Source: { ScreenShare: "screen_share", Camera: "camera", Microphone: "microphone" } },
};

function loadRoomSounds() {
  const filename = path.resolve("src/lib/audio/room-sounds.ts");
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const sourceModule = { exports: {} };
  const dependencies = { "livekit-client": livekit, "./sounds": { playSound: () => { throw new Error("tests pass their own speaker"); } } };
  new Function("require", "module", "exports", outputText)((name) => dependencies[name], sourceModule, sourceModule.exports);
  return sourceModule.exports;
}

function setup() {
  const room = Object.assign(new EventEmitter(), { state: "connected" });
  const played = [];
  let deafened = false;
  const detach = loadRoomSounds().attachRoomSounds(room, { deafened: () => deafened, play: (sound) => played.push(sound) });
  return { room, played, detach, deafen: (value) => { deafened = value; } };
}

const peer = { identity: "peer", name: "Peer" };
// A leave is judged a moment later (see room-sounds.ts), so let that moment pass.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("someone entering the room you are in plays the join chime", () => {
  const { room, played, detach, deafen } = setup();
  room.emit("participantConnected", peer);
  assert.deepEqual(played, ["join"]);
  // Deafened means you asked not to hear the room.
  deafen(true);
  room.emit("participantConnected", peer);
  deafen(false);
  // A reconnect re-syncs everyone already inside; that is not anyone arriving.
  room.state = "reconnecting";
  room.emit("participantConnected", peer);
  room.state = "connected";
  assert.deepEqual(played, ["join"]);
  detach();
  room.emit("participantConnected", peer);
  assert.deepEqual(played, ["join"], "nothing plays once the call has let go of the room");
});

test("someone leaving or dropping out of the room you are in plays the leave chime", async () => {
  const { room, played, detach, deafen } = setup();
  room.emit("participantDisconnected", peer);
  await settle();
  assert.deepEqual(played, ["leave"]);
  deafen(true);
  room.emit("participantDisconnected", peer);
  await settle();
  deafen(false);
  room.state = "reconnecting";
  room.emit("participantDisconnected", peer);
  await settle();
  room.state = "connected";
  room.emit("participantDisconnected", peer);
  detach();
  await settle();
  assert.deepEqual(played, ["leave"], "a leave still pending when the call lets go of the room stays silent");
});

// The order livekit-client 2.23 really uses (Room.handleRestarting, handleSignalRestarted,
// emitBufferedEvents), so a reconnect cannot pass for people coming and going.
test("a full reconnect does not sound like everyone leaving and coming back", async () => {
  const { room, played } = setup();
  // Restarting: every remote participant is unwound while the room still says Connected...
  room.emit("participantDisconnected", peer);
  room.emit("participantDisconnected", { identity: "other", name: "Other" });
  // ...and only then does the state change.
  room.state = "reconnecting";
  room.emit("connectionStateChanged", "reconnecting");
  await settle();
  // Restarted: Connected and Reconnected, then the buffered arrivals and tracks, all in one go.
  room.state = "connected";
  room.emit("connectionStateChanged", "connected");
  room.emit("reconnected");
  room.emit("participantConnected", peer);
  room.emit("trackPublished", { source: "screen_share" }, peer);
  await settle();
  assert.deepEqual(played, []);
  // Once it has settled, a real arrival is heard again.
  room.emit("participantConnected", { identity: "late", name: "Late" });
  assert.deepEqual(played, ["join"]);
});

test("someone else starting a screen share plays the screen share chime, and nothing else they publish does", () => {
  const { room, played, detach, deafen } = setup();
  room.emit("trackPublished", { source: "screen_share" }, peer);
  assert.deepEqual(played, ["screenShareOn"]);
  // Their camera and mic are not news: mute pops are for your own mic.
  room.emit("trackPublished", { source: "camera" }, peer);
  room.emit("trackPublished", { source: "microphone" }, peer);
  deafen(true);
  room.emit("trackPublished", { source: "screen_share" }, peer);
  deafen(false);
  detach();
  room.emit("trackPublished", { source: "screen_share" }, peer);
  assert.deepEqual(played, ["screenShareOn"]);
});

test("watching a share sends only its SID to its presenter, whose room plays a single cue for a burst", () => {
  const { announceScreenView } = loadRoomSounds();
  const { room, played } = setup();
  room.localParticipant = {
    identity: "presenter",
    getTrackPublication: (source) => source === "screen_share" ? { trackSid: "current" } : undefined,
  };
  const packets = [];
  const viewer = { identity: "viewer", publishData: async (...args) => { packets.push(args); } };
  announceScreenView(viewer, "viewer", "self");
  announceScreenView(viewer, "presenter", "current");
  assert.equal(packets.length, 1);
  const [[payload, options]] = packets;
  assert.deepEqual(options.destinationIdentities, ["presenter"]);
  assert.equal(new TextDecoder().decode(payload), "current");

  room.emit("dataReceived", payload, viewer, 0, "unrelated");
  room.emit("dataReceived", payload, undefined, 0, options.topic);
  room.emit("dataReceived", new TextEncoder().encode("old"), viewer, 0, options.topic);
  assert.deepEqual(played, []);
  room.emit("dataReceived", payload, viewer, 0, options.topic);
  room.emit("dataReceived", payload, peer, 0, options.topic);
  assert.deepEqual(played, ["screenViewed"]);
  room.localParticipant.getTrackPublication = () => ({ trackSid: "next" });
  room.emit("dataReceived", new TextEncoder().encode("next"), viewer, 0, options.topic);
  assert.deepEqual(played, ["screenViewed", "screenViewed"], "a new share has its own burst window");
});

test("a screen view is silent when deafened, reconnecting or no longer sharing", () => {
  const { room, played, deafen } = setup();
  const payload = new TextEncoder().encode("current");
  const watch = () => room.emit("dataReceived", payload, peer, 0, "huddlecafe.screen-viewed");
  room.localParticipant = { identity: "me", getTrackPublication: () => undefined };
  watch();
  room.localParticipant.getTrackPublication = () => ({ trackSid: "current" });
  deafen(true);
  watch();
  deafen(false);
  room.state = "reconnecting";
  watch();
  assert.deepEqual(played, []);
  room.state = "connected";
  watch();
  assert.deepEqual(played, ["screenViewed"], "silent events cannot suppress the next audible cue");
});
