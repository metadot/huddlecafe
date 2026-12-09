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
  await assert.rejects(switchScreen(() => sharing, async () => { throw cancel; }), /Permission denied/,
    "the picker's answer goes to the caller, which says nothing for a Cancel and explains a system block");
  assert.deepEqual(log, [], "Cancel in the picker leaves the share alone");

  // The share ended (stopped from the browser bar) while the picker was open.
  const late = capture("video", "late");
  const lateSound = capture("audio", "late-sound");
  let picking = true;
  assert.equal(await switchScreen(() => (picking ? sharing : null), async () => { picking = false; return stream(late, lateSound); }), "not-sharing");
  assert.ok(late.stopped && lateSound.stopped, "the new capture is released, not left running");

  // A switch that fails part-way releases what it picked and reports the failure.
  const broken = { ...sharing, screen: { async replaceTrack() { throw new Error("boom"); } } };
  const lost = capture("video", "lost");
  assert.equal(await switchScreen(() => broken, async () => stream(lost)), "unchanged");
  assert.ok(lost.stopped);
});

// Added after review. Value: protects=once the new picture is in the share it stays, even if its
// sound fails; a stop during the switch leaves no sound published without a picture;
// fails_when=a sound failure stops the adopted picture (the share ends), or the new sound is
// published after the share stopped; why_new=review of helpdesk-1970; seam=publications supplied
// here; no_claim=LiveKit's own unpublish
test("a switch keeps the new picture when its sound fails, and leaves nothing behind after a stop", async () => {
  const log = [];
  const video = capture("video", "v");
  const sound = capture("audio", "s");
  const failingSound = {
    screen: published(log, "screen"),
    screenAudio: { async replaceTrack() { throw new Error("signalling"); } },
    async publishAudio() {},
    async unpublishAudio() {},
  };
  let oldSoundGone = false;
  failingSound.unpublishAudio = async () => { oldSoundGone = true; };
  assert.equal(await switchScreen(() => failingSound, async () => stream(video, sound)), "switched-without-sound",
    "the caller hears the sound did not follow, so it can say so");
  assert.equal(video.stopped, false, "the picture LiveKit took is left running");
  assert.equal(sound.stopped, true, "the sound nobody took is released");
  assert.equal(oldSoundGone, true, "the old screen's sound does not play on under the new picture");

  // Stop Sharing lands while the new sound is being published.
  let sharing = true;
  const screen = published(log, "screen");
  const unpublished = [];
  const share = {
    screen,
    screenAudio: null,
    async publishAudio(track) { sharing = false; log.push(["audio", "publish", track.name]); },
    async unpublishAudio() {},
    async withdrawAudio(track) { unpublished.push(track.name); },
  };
  const late = capture("audio", "late");
  assert.equal(await switchScreen(() => (sharing ? share : null), async () => stream(capture("video", "v2"), late)), "not-sharing");
  assert.deepEqual(unpublished, ["late"], "the sound published after the stop is taken back");
  assert.equal(late.stopped, true);
});

// Added after review. Value: protects=a stop that lands while the new picture is being swapped in
// leaves no capture running; fails_when=the picked track counts as LiveKit's although the share it
// went into is gone, so nobody stops it; why_new=review of helpdesk-1970; seam=a replaceTrack that
// lets the share stop during the swap; no_claim=LiveKit's internals
test("a stop during the swap releases the new capture", async () => {
  let sharing = true;
  const share = {
    screen: { async replaceTrack() { sharing = false; } },
    screenAudio: { async replaceTrack() {} },
    async publishAudio() {}, async unpublishAudio() {}, async withdrawAudio() {},
  };
  const video = capture("video", "v");
  const sound = capture("audio", "s");
  assert.equal(await switchScreen(() => (sharing ? share : null), async () => stream(video, sound)), "not-sharing");
  assert.ok(video.stopped && sound.stopped, "nothing keeps capturing after the share is gone");

  sharing = true;
  share.screen = { async replaceTrack() {} };
  share.screenAudio = { async replaceTrack() { sharing = false; } };
  const v2 = capture("video", "v2");
  const s2 = capture("audio", "s2");
  // The stop lands while the sound is being swapped: the picture was already in the share, so
  // LiveKit's stop ends it; the sound still on its way is the switch's to release.
  assert.equal(await switchScreen(() => (sharing ? share : null), async () => stream(v2, s2)), "not-sharing");
  assert.ok(s2.stopped, "the sound swapped into a share that is gone is released");
});

// Added after review. Value: protects=no picker opens when there is no share to switch, a share
// stopped during a failing sound step reads as stopped, and an old sound that could not be
// withdrawn is said; fails_when=the picker opens for nothing, a deliberate stop is reported as a
// switch, or the result claims the old sound is gone when it is not; why_new=review of
// helpdesk-1970; seam=publications and picker supplied here; no_claim=the browser picker
test("no share, no picker; a failed sound step tells the truth", async () => {
  let opened = 0;
  assert.equal(await switchScreen(() => null, async () => { opened++; return stream(); }), "not-sharing");
  assert.equal(opened, 0, "the picker is not opened when nothing is being shared");

  let sharing = true;
  const stopping = {
    screen: { async replaceTrack() {} },
    screenAudio: { async replaceTrack() { sharing = false; throw new Error("gone"); } },
    async publishAudio() {}, async unpublishAudio() {}, async withdrawAudio() {},
  };
  assert.equal(await switchScreen(() => (sharing ? stopping : null), async () => stream(capture("video", "v"), capture("audio", "s"))),
    "not-sharing", "a share stopped during the sound step is not reported as switched");

  const stuck = {
    screen: { async replaceTrack() {} },
    screenAudio: { async replaceTrack() { throw new Error("signalling"); } },
    async publishAudio() {}, async unpublishAudio() { throw new Error("still signalling"); }, async withdrawAudio() {},
  };
  assert.equal(await switchScreen(() => stuck, async () => stream(capture("video", "v"), capture("audio", "s"))),
    "switched-old-sound-kept", "the old sound could not be withdrawn: said, not hidden");
});

// Added after review. Value: protects=a failed picture swap reads as "nothing changed" while the
// share goes on, and as stopped when the share stopped; fails_when=it surfaces as a failed share;
// why_new=review of helpdesk-1970; seam=publications supplied here; no_claim=LiveKit's errors
test("a failed picture swap keeps the current share, and says so", async () => {
  const failing = {
    screen: { async replaceTrack() { throw new Error("negotiation"); } },
    screenAudio: null,
    async publishAudio() {}, async unpublishAudio() {}, async withdrawAudio() {},
  };
  const video = capture("video", "v");
  assert.equal(await switchScreen(() => failing, async () => stream(video)), "unchanged");
  assert.ok(video.stopped, "the capture nobody took is released");

  let sharing = true;
  const stopped = { ...failing, screen: { async replaceTrack() { sharing = false; throw new Error("TrackInvalidError"); } } };
  assert.equal(await switchScreen(() => (sharing ? stopped : null), async () => stream(capture("video", "v2"))), "not-sharing");
});

// Added after review. Value: protects=switching to a silent screen whose old sound takes a retry
// to withdraw reads as a clean switch; fails_when=it is reported as a sound that could not be
// shared, though the new screen had none; why_new=review of helpdesk-1970; seam=publications here
test("a silent new screen whose old sound needed a retry is a clean switch", async () => {
  let tries = 0;
  const share = {
    screen: { async replaceTrack() {} },
    screenAudio: { async replaceTrack() {} },
    async publishAudio() {}, async withdrawAudio() {},
    async unpublishAudio() { tries++; if (tries === 1) throw new Error("reconnecting"); },
  };
  assert.equal(await switchScreen(() => share, async () => stream(capture("video", "v"))), "switched");
  assert.equal(tries, 2);
});
