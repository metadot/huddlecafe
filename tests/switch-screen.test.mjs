import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

function loadSource(relativePath) {
  const filename = path.resolve(relativePath);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(() => ({}), sourceModule, sourceModule.exports);
  return sourceModule.exports;
}
const { switchScreen } = loadSource("src/lib/voice/switch-screen.ts");

const capture = (kind, name) => ({ kind, name, stopped: false, stop() { this.stopped = true; } });
const published = (log, label) => ({
  async replaceTrack(track, options) { log.push([label, "replace", track.name, options.userProvidedTrack]); },
});
const stream = (...tracks) => ({ getTracks: () => tracks, getVideoTracks: () => tracks.filter((t) => t.kind === "video"), getAudioTracks: () => tracks.filter((t) => t.kind === "audio") });

// Value: protects=switching what you share swaps the picture (and its sound) inside the same
// share, so the people watching never see it stop; the browser picker's Cancel changes nothing;
// fails_when=switching unpublishes and republishes, a cancel shows an error or ends the share,
// or the new capture is left running when the share ended meanwhile; why_new=no way to switch
// existing (helpdesk-1970); seam=the publications and the picker, supplied here;
// no_claim=LiveKit's own replaceTrack, the browser picker
test("switching the shared screen swaps it in place, and Cancel keeps the current one", async () => {
  const log = [];
  const video = capture("video", "screen-2");
  const sound = capture("audio", "tab-sound");
  const sharing = {
    screen: published(log, "screen"),
    screenAudio: null,
    async publishAudio(track) { log.push(["audio", "publish", track.name]); },
    async unpublishAudio() { log.push(["audio", "unpublish"]); },
  };
  assert.equal(await switchScreen(() => sharing, async () => stream(video, sound)), "switched");
  assert.deepEqual(log, [["screen", "replace", "screen-2", false], ["audio", "publish", "tab-sound"]],
    "the picture is replaced in the same publication (LiveKit stops the old capture), its sound published");

  // Now sharing with sound; the next pick has none.
  log.length = 0;
  const silent = capture("video", "screen-3");
  const withSound = { ...sharing, screenAudio: published(log, "audio") };
  assert.equal(await switchScreen(() => withSound, async () => stream(silent)), "switched");
  assert.deepEqual(log, [["screen", "replace", "screen-3", false], ["audio", "unpublish"]], "the old sound goes");

  log.length = 0;
  const kept = capture("video", "screen-4");
  const keptSound = capture("audio", "sound-4");
  assert.equal(await switchScreen(() => withSound, async () => stream(kept, keptSound)), "switched");
  assert.deepEqual(log, [["screen", "replace", "screen-4", false], ["audio", "replace", "sound-4", false]]);

  log.length = 0;
  const cancel = Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
  assert.equal(await switchScreen(() => sharing, async () => { throw cancel; }), "cancelled");
  assert.deepEqual(log, [], "Cancel in the picker leaves the share alone");

  // The share ended (stopped from the browser bar) while the picker was open.
  const late = capture("video", "late");
  const lateSound = capture("audio", "late-sound");
  assert.equal(await switchScreen(() => null, async () => stream(late, lateSound)), "not-sharing");
  assert.ok(late.stopped && lateSound.stopped, "the new capture is released, not left running");

  // A switch that fails part-way releases what it picked and reports the failure.
  const broken = { ...sharing, screen: { async replaceTrack() { throw new Error("boom"); } } };
  const lost = capture("video", "lost");
  await assert.rejects(switchScreen(() => broken, async () => stream(lost)), /boom/);
  assert.ok(lost.stopped);
});
