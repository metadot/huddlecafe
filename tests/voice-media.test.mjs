import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

// Exercise the source with Node's test runner, without adding a test framework.
function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const sourceModule = { exports: {} };
  const requireDependency = (name) =>
    Object.hasOwn(dependencies, name) ? dependencies[name] : require(name);
  new Function("require", "module", "exports", outputText)(
    requireDependency,
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

const mediaErrors = loadSource("src/lib/voice/media-errors.ts");
const { createMicrophoneSync, createMediaSync } = loadSource("src/lib/voice/media-sync.ts", {
  "./media-errors": mediaErrors,
});
const { describeMediaError } = mediaErrors;

/** A DOMException-like error, the shape getUserMedia rejects with. */
function mediaError(name, message = "") {
  return Object.assign(new Error(message), { name });
}

/**
 * A fake local participant whose setMicrophoneEnabled calls stay pending
 * until the test settles them, so we can click while a change is in flight.
 */
function fakeParticipant() {
  const calls = [];
  const participant = {
    isMicrophoneEnabled: false,
    calls,
    setMicrophoneEnabled(enabled) {
      return new Promise((resolve, reject) => {
        calls.push({
          enabled,
          resolve: () => {
            participant.isMicrophoneEnabled = enabled;
            resolve();
          },
          reject,
        });
      });
    },
  };
  return participant;
}

// Let promise callbacks (then/catch/finally) run.
const flush = () => new Promise((resolve) => setImmediate(resolve));

function micSync(participant, { active = () => true } = {}) {
  const errors = [];
  let successes = 0;
  const sync = createMicrophoneSync(participant, {
    isActive: active,
    onSuccess: () => {
      successes += 1;
    },
    onError: (message) => errors.push(message),
  });
  return { sync, errors, successes: () => successes };
}

test("closing the screen picker is not reported as an error", () => {
  assert.equal(describeMediaError("screen", mediaError("NotAllowedError", "Permission denied")), null);
  assert.equal(describeMediaError("screen", mediaError("AbortError")), null);
});

test("an OS or policy block on screen sharing is reported", () => {
  assert.match(
    describeMediaError("screen", mediaError("NotAllowedError", "Permission denied by system")),
    /blocked/
  );
  assert.match(
    describeMediaError("screen", mediaError("NotAllowedError", "Disallowed by permissions policy")),
    /blocked/
  );
});

test("microphone and camera failures explain what went wrong", () => {
  assert.match(describeMediaError("microphone", mediaError("NotAllowedError")), /blocked the microphone/);
  assert.match(describeMediaError("camera", mediaError("NotFoundError")), /No camera was found/);
  assert.match(describeMediaError("camera", mediaError("NotReadableError")), /in use by another app/);
  assert.match(describeMediaError("microphone", new Error("boom")), /Couldn't turn the microphone/);
  assert.match(describeMediaError("screen", "not an error"), /Couldn't share your screen/);
});

test("errors that only look like DOMExceptions are still recognised", () => {
  const domLike = { name: "NotFoundError", message: "Requested device not found" };
  assert.match(describeMediaError("microphone", domLike), /No microphone was found/);
});

test("toggling turns the microphone on and reports success", async () => {
  const participant = fakeParticipant();
  const { sync, successes } = micSync(participant);

  sync.toggle();
  assert.deepEqual(participant.calls.map((c) => c.enabled), [true]);
  assert.equal(sync.wantsOn, true);

  participant.calls[0].resolve();
  await flush();
  assert.equal(participant.isMicrophoneEnabled, true);
  assert.equal(successes(), 1);
});

test("a second click while turning on cancels it once the first change finishes", async () => {
  const participant = fakeParticipant();
  const { sync } = micSync(participant);

  sync.toggle(); // on, pending
  sync.toggle(); // off, queued
  assert.equal(participant.calls.length, 1, "changes run one at a time");
  assert.equal(sync.wantsOn, false);

  participant.calls[0].resolve();
  await flush();
  assert.deepEqual(participant.calls.map((c) => c.enabled), [true, false]);

  participant.calls[1].resolve();
  await flush();
  assert.equal(participant.isMicrophoneEnabled, false);
});

test("deafening while the mic is turning on leaves it off", async () => {
  const participant = fakeParticipant();
  const { sync } = micSync(participant);

  sync.toggle(); // on, waiting on the permission prompt
  sync.turnOff(); // deafen
  assert.equal(sync.wantsOn, false);

  participant.calls[0].resolve();
  await flush();
  participant.calls[1].resolve();
  await flush();
  assert.equal(participant.isMicrophoneEnabled, false);
});

test("a failed change resets the request when nothing newer arrived", async () => {
  const participant = fakeParticipant();
  const { sync, errors } = micSync(participant);

  sync.toggle();
  participant.calls[0].reject(mediaError("NotAllowedError"));
  await flush();

  assert.equal(sync.wantsOn, false, "the mic stays off, matching reality");
  assert.equal(participant.calls.length, 1, "no retry loop");
  assert.match(errors[0], /blocked the microphone/);
});

test("a failed change keeps newer requests and applies them", async () => {
  const participant = fakeParticipant();
  const { sync } = micSync(participant);

  sync.toggle(); // on, pending
  sync.toggle(); // off
  sync.toggle(); // on again: the latest intent
  participant.calls[0].reject(mediaError("NotReadableError"));
  await flush();

  assert.equal(sync.wantsOn, true);
  assert.deepEqual(participant.calls.map((c) => c.enabled), [true, true]);
});

test("failing to mute warns that others can still hear you", async () => {
  const participant = fakeParticipant();
  participant.isMicrophoneEnabled = true;
  const { sync, errors } = micSync(participant);

  sync.turnOff();
  participant.calls[0].reject(new Error("track gone"));
  await flush();
  assert.match(errors[0], /Others can still hear you/);
});

test("results that arrive after leaving the room are ignored", async () => {
  const participant = fakeParticipant();
  let active = true;
  const { sync, errors, successes } = micSync(participant, { active: () => active });

  sync.toggle(); // on, pending
  sync.toggle(); // off, queued
  active = false; // the user left the room
  participant.calls[0].reject(new Error("disconnected"));
  await flush();

  assert.deepEqual(errors, []);
  assert.equal(successes(), 0);
  assert.equal(participant.calls.length, 1, "no new change after leaving");
  sync.toggle();
  assert.equal(participant.calls.length, 1, "toggles after leaving do nothing");
});

// Extended by a coverage audit.
// Value: protects=reconcile turns off a mic that came on unasked (deafened user); fails_when=reconcile
// stops applying the latest request; why_new=only the no-op reconcile was tested; seam=none;
// no_claim=LiveKit event wiring in office-room.tsx (fake participant; unit only)
test("reconcile only acts when the mic disagrees with the latest request", async () => {
  const participant = fakeParticipant();
  const { sync } = micSync(participant);

  sync.reconcile();
  assert.equal(participant.calls.length, 0);

  // The mic came on although the latest request was off (e.g. after deafening).
  participant.isMicrophoneEnabled = true;
  sync.reconcile();
  assert.deepEqual(participant.calls.map((c) => c.enabled), [false]);
  participant.calls[0].resolve();
  await flush();
  assert.equal(participant.isMicrophoneEnabled, false);
});

// Added after a pre-landing review.
// Value: protects=a failed deafen mute keeps the "off" request, so a later unasked mic-on is turned off
// instead of lifting the deafen; fails_when=the catch resets wantsOn to the still-on mic state;
// why_new=the mute-failure test only checked the message; seam=none; no_claim=LiveKit event wiring
test("a failed mute keeps the off request and does not retry on its own", async () => {
  const participant = fakeParticipant();
  participant.isMicrophoneEnabled = true;
  const { sync } = micSync(participant);

  sync.turnOff();
  participant.calls[0].reject(new Error("track gone"));
  await flush();

  assert.equal(sync.wantsOn, false, "deafen still wants the mic off");
  assert.equal(participant.calls.length, 1, "no automatic retry loop");

  // A later reconcile (e.g. the mic republished) tries to turn it off again.
  sync.reconcile();
  assert.deepEqual(participant.calls.map((c) => c.enabled), [false, false]);
});

/** A fake camera or screen share whose changes stay pending until settled. */
function fakeDevice() {
  const calls = [];
  const device = {
    isEnabled: false,
    calls,
    setEnabled(enabled) {
      return new Promise((resolve, reject) => {
        calls.push({
          enabled,
          resolve: () => {
            device.isEnabled = enabled;
            resolve();
          },
          reject,
        });
      });
    },
  };
  return device;
}

// Added after a pre-landing review.
// Value: protects=a second camera click while the first is pending cancels it; fails_when=the camera
// toggle reads the published state instead of the latest request; why_new=only the mic was queued;
// seam=none; no_claim=LiveKit capture (fake device)
test("a second camera click while turning on leaves the camera off", async () => {
  const camera = fakeDevice();
  const errors = [];
  const sync = createMediaSync(camera, {
    label: "camera",
    isActive: () => true,
    onSuccess: () => {},
    onError: (message) => errors.push(message),
    describeFailure: (_next, error) => describeMediaError("camera", error),
  });

  sync.toggle();
  sync.toggle();
  assert.equal(camera.calls.length, 1);
  camera.calls[0].resolve();
  await flush();
  assert.deepEqual(camera.calls.map((c) => c.enabled), [true, false]);
  camera.calls[1].resolve();
  await flush();
  assert.equal(camera.isEnabled, false);
  assert.deepEqual(errors, []);
});

// Added after a pre-landing review.
// Value: protects=closing the screen picker resets the request silently; fails_when=a cancel shows an
// error or leaves the request stuck on; why_new=new screen-share queue; seam=none; no_claim=the browser
// picker (fake device)
test("closing the screen picker resets the request without an error", async () => {
  const screen = fakeDevice();
  const errors = [];
  const sync = createMediaSync(screen, {
    label: "screen share",
    isActive: () => true,
    onSuccess: () => {},
    onError: (message) => errors.push(message),
    describeFailure: (_next, error) => describeMediaError("screen", error),
  });

  sync.toggle();
  screen.calls[0].reject(mediaError("NotAllowedError", "Permission denied"));
  await flush();
  assert.equal(sync.wantsOn, false);
  assert.deepEqual(errors, []);

  sync.toggle();
  assert.deepEqual(screen.calls.map((c) => c.enabled), [true, true], "the next click tries again");
});

// Added after a pre-landing review.
// Value: protects=a queued screen-share start waits for a fresh click instead of replaying without a user
// gesture; fails_when=the queue replays getDisplayMedia after the picker closes; why_new=the generic
// queue replayed every request; seam=none; no_claim=browser activation rules (fake device)
test("a queued screen-share start waits for the next click", async () => {
  const screen = fakeDevice();
  const sync = createMediaSync(screen, {
    label: "screen share",
    isActive: () => true,
    onSuccess: () => {},
    onError: () => {},
    describeFailure: (_next, error) => describeMediaError("screen", error),
    replayQueuedStarts: false,
  });

  sync.toggle(); // start, picker open
  sync.toggle(); // stop
  sync.toggle(); // start again, still behind the same picker
  screen.calls[0].reject(mediaError("NotAllowedError", "Permission denied"));
  await flush();
  assert.equal(screen.calls.length, 1, "no start without a fresh click");
  assert.equal(sync.wantsOn, false);

  sync.toggle();
  assert.deepEqual(screen.calls.map((c) => c.enabled), [true, true]);

  // Queued stops still apply on their own.
  screen.calls[1].resolve();
  await flush();
  sync.toggle(); // stop
  sync.toggle(); // start (queued behind the stop)
  screen.calls[2].resolve();
  await flush();
  assert.deepEqual(screen.calls.map((c) => c.enabled), [true, true, false]);
  assert.equal(screen.isEnabled, false);
});

const { holdsMicrophoneForCall, publishMutedMicrophone } = loadSource("src/lib/voice/ios-microphone.ts", {
  "@/lib/install": loadSource("src/lib/install.ts"),
});

// Value: protects=only iPhones and iPads (an iPad in desktop mode included) hold the microphone for the whole call;
// fails_when=a computer or Android phone starts asking for the mic on join, or an iPad is missed; why_new=iOS asks
// for the mic on every launch of the Home Screen app, and mute waited behind it; seam=the navigator
test("only an iPhone or iPad holds the microphone for the call", () => {
  const ios = [
    { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1" },
    { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15", platform: "MacIntel", maxTouchPoints: 5 },
  ];
  const others = [
    { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15", platform: "MacIntel", maxTouchPoints: 0 },
    { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36" },
    { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36" },
    undefined,
  ];
  for (const nav of ios) assert.equal(holdsMicrophoneForCall(nav), true, nav.userAgent);
  for (const nav of others) assert.equal(holdsMicrophoneForCall(nav), false, nav?.userAgent ?? "no navigator");
});

/** A stand-in mic track and participant, recording what happened in order. */
function iosCall({ published = false, publishFails = false } = {}) {
  const events = [];
  const track = { muted: false, async mute() { this.muted = true; events.push("mute"); }, stop() { events.push("stop"); } };
  const participant = {
    getTrackPublication: (source) => (published && source === "microphone" ? {} : undefined),
    async publishTrack(published, options) {
      events.push(`publish ${options.source} muted=${published.muted}`);
      if (publishFails) throw new Error("not connected");
    },
  };
  const create = async () => { events.push("ask iOS"); return track; };
  return { events, participant, create };
}

// Value: protects=the microphone is asked for once and published muted, so nobody hears it before you unmute; nothing
// is asked for again when one is already published; a failed publish turns the mic back off; fails_when=it is
// published live, asked for twice, or left running after a failure; why_new=as above; seam=stand-in track and participant
test("the call's microphone is published muted, once, and released when publishing fails", async () => {
  const call = iosCall();
  await publishMutedMicrophone(call.participant, call.create);
  assert.deepEqual(call.events, ["ask iOS", "mute", "publish microphone muted=true"]);

  const already = iosCall({ published: true });
  await publishMutedMicrophone(already.participant, already.create);
  assert.deepEqual(already.events, [], "a published mic is not asked for again");

  // Found in review: a call that ends while iOS is still asking publishes nothing, and the mic is let go.
  for (const endsAfter of ["ask iOS", "mute"]) {
    const left = iosCall();
    let ended = false;
    const create = left.create;
    left.track = null;
    const track = { async mute() { left.events.push("mute"); if (endsAfter === "mute") ended = true; }, stop() { left.events.push("stop"); } };
    await publishMutedMicrophone(left.participant, async () => { await create(); if (endsAfter === "ask iOS") ended = true; return track; }, () => !ended);
    assert.deepEqual(left.events.filter((e) => e.startsWith("publish")), [], `ended after ${endsAfter}: nothing published`);
    assert.equal(left.events.at(-1), "stop", `ended after ${endsAfter}: the mic is released`);
    if (endsAfter === "ask iOS") assert.deepEqual(left.events, ["ask iOS", "stop"], "released at once, never muted or published");
  }
  const gone = iosCall();
  await publishMutedMicrophone(gone.participant, gone.create, () => false);
  assert.deepEqual(gone.events, [], "a call already over asks iOS for nothing");

  const failing = iosCall({ publishFails: true });
  await assert.rejects(publishMutedMicrophone(failing.participant, failing.create), /not connected/);
  assert.deepEqual(failing.events, ["ask iOS", "mute", "publish microphone muted=true", "stop"]);
});

// Value: protects=an unmute tapped while the microphone is still being set up waits for it and is applied once it is
// ready (never a second microphone), a setup that fails stays quiet, and a setup with no tap leaves the mic muted;
// fails_when=the tap runs alongside the setup, is lost, or a failed setup shows an error; why_new=as above;
// seam=a stand-in participant whose changes settle by hand
test("a tap during the microphone's setup is applied once the setup is done", async () => {
  const participant = fakeParticipant();
  const { sync, errors } = micSync(participant);
  let finish;
  const warn = console.warn;
  console.warn = () => {};
  try {
    sync.prepare(() => new Promise((resolve) => { finish = resolve; }));
    sync.toggle();
    await flush();
    assert.deepEqual(participant.calls, [], "the tap waits for the setup");
    finish();
    await flush();
    assert.deepEqual(participant.calls.map((c) => c.enabled), [true], "then applied, once");

    const quiet = fakeParticipant();
    const second = micSync(quiet);
    second.sync.prepare(async () => { throw new Error("NotAllowedError"); });
    await flush();
    assert.deepEqual([quiet.calls.length, second.errors], [0, []], "a failed setup is not shown and changes nothing");

    const idle = fakeParticipant();
    const third = micSync(idle);
    third.sync.prepare(async () => {});
    await flush();
    assert.deepEqual(idle.calls, [], "with no tap, the mic stays as the setup left it");
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(errors, []);
});

test("the call provider holds the microphone only on iOS, once connected", () => {
  const source = readFileSync(path.join(root, "src/components/office/call-provider.tsx"), "utf8");
  assert.match(source, /if \(!officeId \|\| !isConnected \|\| !holdsMicrophoneForCall\(globalThis\.navigator\)\) return;/);
  assert.match(source, /micSyncRef\.current\?\.prepare\(\(\) =>\s*publishMutedMicrophone\(/);
  // The setup belongs to its call: leaving or changing rooms ends it, a reconnect does not (found in review).
  assert.match(source, /useEffect\(\(\) => \{ callRef\.current \+= 1; \}, \[officeId, localParticipant, room\]\);/);
  assert.match(source, /const call = callRef\.current;[\s\S]*\(\) => callRef\.current === call,\s*\),\s*\);\s*\}, \[officeId, isConnected, localParticipant, room\]\);/);
});
