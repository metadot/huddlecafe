import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import ts from "typescript";

/**
 * useTalkingWhileMuted on hand-driven React, LiveKit and Web Audio stand-ins:
 * effects run when their deps change, and cleanups run before the next one.
 */
function hook() {
  const filename = path.resolve("src/components/office/use-talking-while-muted.ts");
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const slots = [];
  let cursor = 0;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!Object.hasOwn(slots, index)) slots[index] = { value: initial };
      return [slots[index].value, (value) => { slots[index].value = value; }];
    },
    useEffect(fn, deps) {
      const index = cursor++;
      const slot = slots[index];
      if (slot && deps.every((dep, i) => Object.is(dep, slot.deps[i]))) return;
      slot?.undo?.();
      slots[index] = { deps, undo: fn() ?? null };
    },
  };
  const participant = { current: { isMicrophoneEnabled: false, microphoneTrack: undefined } };
  const sources = [];
  const context = {
    createAnalyser: () => ({ fftSize: 0, getFloatTimeDomainData() {} }),
    createMediaStreamSource(stream) {
      const node = { stream, connected: true, connect() {}, disconnect() { node.connected = false; } };
      sources.push(node);
      return node;
    },
  };
  const window = { setInterval: () => 1, clearInterval() {} };
  class MediaStream { constructor(tracks) { this.tracks = tracks; } getAudioTracks() { return this.tracks; } }
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", "window", "MediaStream", "performance", outputText)(
    (name) => {
      if (name === "react") return react;
      if (name === "@livekit/components-react") return { useLocalParticipant: () => participant.current };
      if (name === "@/lib/audio/chat-sounds") return { sharedAudioContext: () => context };
      if (name === "@/lib/voice/muted-speech") return createRequire(filename)("../../lib/voice/muted-speech.ts");
      return createRequire(filename)(name);
    },
    sourceModule, sourceModule.exports, window, MediaStream, { now: () => 0 },
  );
  return {
    participant,
    sources,
    render(deafened = false) { cursor = 0; return sourceModule.exports.useTalkingWhileMuted(deafened); },
  };
}

/** A microphone capture; its copies are recorded so the test can see them stopped. */
function capture(name) {
  const track = {
    name, readyState: "live", enabled: false, copies: [],
    clone() { const copy = { of: name, enabled: false, stopped: false, stop() { copy.stopped = true; } }; track.copies.push(copy); return copy; },
  };
  return track;
}
/** LiveKit's track: `mediaStream` holds the raw capture, `mediaStreamTrack` the noise-suppressed output. */
const liveKitTrack = (raw, processed) => ({ mediaStream: { getAudioTracks: () => [raw] }, mediaStreamTrack: processed });

// Value: protects=the muted check listens to the raw microphone (the processed one is silent while
// muted), and lets go of its copy when you unmute, deafen, or the microphone changes or goes;
// fails_when=it measures the silent processed track, or a copy of the microphone stays open;
// why_new=review of helpdesk-1960 asked for the hook itself under test; seam=React, LiveKit and
// Web Audio stand-ins; no_claim=the level maths (muted-speech tests)
test("the muted check listens to the raw capture and lets go of it", () => {
  const view = hook();
  view.render();
  assert.equal(view.sources.length, 0, "no microphone yet: it does not listen");

  const raw = capture("raw");
  const processed = capture("processed");
  view.participant.current = { isMicrophoneEnabled: false, microphoneTrack: { track: liveKitTrack(raw, processed) } };
  view.render();
  assert.equal(raw.copies.length, 1, "it copies the raw capture");
  assert.equal(processed.copies.length, 0, "not the noise-suppressed output");
  assert.equal(raw.copies[0].enabled, true, "the copy is switched on, though the call's track is muted");

  view.participant.current = { isMicrophoneEnabled: true, microphoneTrack: { track: liveKitTrack(raw, processed) } };
  view.render();
  assert.equal(raw.copies[0].stopped, true, "unmuting stops the copy");
  assert.equal(view.sources[0].connected, false);

  view.participant.current = { isMicrophoneEnabled: false, microphoneTrack: { track: liveKitTrack(raw, processed) } };
  view.render();
  assert.equal(raw.copies.length, 2, "muted again: a fresh copy");
  view.render(true);
  assert.equal(raw.copies[1].stopped, true, "deafening stops it");

  view.render(false);
  const other = capture("other mic");
  view.participant.current = { isMicrophoneEnabled: false, microphoneTrack: { track: liveKitTrack(other, null) } };
  view.render();
  assert.equal(raw.copies[2].stopped, true, "a new microphone: the old copy goes");
  assert.equal(other.copies.length, 1, "and the new one is listened to");

  view.participant.current = { isMicrophoneEnabled: false, microphoneTrack: undefined };
  view.render();
  assert.equal(other.copies[0].stopped, true, "the microphone gone: nothing left open");
});
