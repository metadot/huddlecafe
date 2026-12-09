import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import ts from "typescript";

const root = process.cwd();

function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const sourceRequire = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : sourceRequire(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

const hands = loadSource("src/lib/livekit/hands.ts");
const member = { id: "member", name: "Sam" };

function handAction({
  user = member,
  canAccessRoom = () => true,
  config = { host: "http://localhost:7880", apiKey: "key", apiSecret: "secret" },
  updateParticipant = async () => {},
} = {}) {
  const updates = [];
  const actions = loadSource("src/actions/hands.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": { canAccessRoom },
    "@/lib/livekit/server": { getLiveKitServerConfig: () => config },
    "@/lib/livekit": loadSource("src/lib/livekit/index.ts"),
    "@/lib/livekit/hands": hands,
    "@/lib/livekit/eviction": {
      createRoomService: () => ({
        updateParticipant: async (...args) => {
          updates.push(args);
          return updateParticipant(...args);
        },
      }),
    },
  });
  return { ...actions, updates };
}

// Added with raised hands, after review.
// Value: protects=the server stamps the hand against its own clock and writes it for the caller's
// own identity in the caller's own room, so the two-minute limit means the same thing to everyone
// and no token needs permission to rewrite its own name; fails_when=the identity or the timestamp
// comes from the caller; why_new=the write moved to the server; seam=updateParticipant;
// no_claim=LiveKit's own delivery of the change
test("the server stamps a raised hand for the caller's own identity", async () => {
  const action = handAction();
  const before = Date.now();
  const raised = await action.setRaisedHand("office", true);
  const after = Date.now();

  assert.equal(raised.success, true, raised.error);
  assert.ok(raised.data.handRaisedAt >= before && raised.data.handRaisedAt <= after,
    "the moment comes from this clock, not the browser's");
  assert.deepEqual(action.updates, [[
    "office-office",
    member.id,
    { attributes: { handRaisedAt: String(raised.data.handRaisedAt) } },
  ]]);
  // What it wrote reads back as a hand that is up.
  assert.equal(hands.raisedAtFrom({ handRaisedAt: String(raised.data.handRaisedAt) }), raised.data.handRaisedAt);

  const lowered = await action.setRaisedHand("office", false);
  assert.equal(lowered.success, true);
  assert.equal(lowered.data.handRaisedAt, null);
  assert.deepEqual(action.updates[1][2], { attributes: { handRaisedAt: "" } },
    "an empty value is how LiveKit removes the key");
});

// Value: protects=only a member of the office's workspace can raise a hand in it, and nobody can
// while signed out; fails_when=the membership check is dropped, which would let any signed-in user
// write an attribute into any room; why_new=the action is new; seam=canAccessRoom;
// no_claim=the membership lookup itself (tests/workspace-roles.test.mjs)
test("raising a hand needs a signed-in member of that office's workspace", async () => {
  const signedOut = handAction({ user: null });
  assert.deepEqual(await signedOut.setRaisedHand("office", true), { success: false, error: "Not authenticated" });
  assert.deepEqual(signedOut.updates, []);

  const outsider = handAction({ canAccessRoom: () => false });
  const refused = await outsider.setRaisedHand("office", true);
  assert.equal(refused.success, false);
  assert.match(refused.error, /not a member/);
  assert.deepEqual(outsider.updates, [], "nothing is written for a room you are not in");

  // A malformed room is refused before anything else looks at it.
  const bad = handAction();
  for (const officeId of ["", "x".repeat(65)]) {
    assert.deepEqual(await bad.setRaisedHand(officeId, true), { success: false, error: "Invalid room" });
  }
  assert.deepEqual(await bad.setRaisedHand("office", "yes"), { success: false, error: "Invalid room" });
  assert.deepEqual(bad.updates, []);
});

// Value: protects=a hand that cannot be written says so instead of appearing to go up, including
// when LiveKit refuses because the person is not in the room; fails_when=the failure is swallowed
// and the button lies; why_new=the action is new; seam=updateParticipant; no_claim=the UI's own
// handling of the message
test("a hand that could not be written reports it", async (t) => {
  t.mock.method(console, "error", () => {});
  const absent = handAction({
    updateParticipant: async () => { throw new Error("participant does not exist"); },
  });
  const failed = await absent.setRaisedHand("office", true);
  assert.equal(failed.success, false);
  assert.match(failed.error, /could not be changed/);

  const unconfigured = handAction({ config: null });
  const unavailable = await unconfigured.setRaisedHand("office", true);
  assert.equal(unavailable.success, false);
  assert.deepEqual(unconfigured.updates, []);
});

/**
 * The hook on a clock this test owns: `Date` and `window` are handed in, so a
 * hand can lapse, or its owner leave, without waiting for either to happen.
 */
function roomWithHands({ clock, participants, office = { current: "office" }, setRaisedHand = async () => ({ success: true, data: { handRaisedAt: null } }) }) {
  const filename = path.join(root, "src/components/office/use-raised-hand.ts");
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const slots = [];
  const effects = [];
  const cleanups = [];
  let cursor = 0;
  const react = {
    ...React,
    useState(initial) {
      const index = cursor++;
      if (!Object.hasOwn(slots, index)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; return (slots[index] ??= { current: initial }); },
    useCallback: (fn) => fn,
    useEffect: (fn) => { effects.push(fn); },
  };
  const timers = [];
  const window = {
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: () => {},
  };
  const room = { on() {}, off() {} };
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", "window", "Date", outputText)(
    (name) => {
      if (name === "react") return react;
      if (name === "livekit-client") return { RoomEvent: { ParticipantAttributesChanged: "attrs" } };
      if (name === "@livekit/components-react") {
        return {
          useRoomContext: () => room,
          useLocalParticipant: () => ({ localParticipant: { identity: "me", attributes: {} } }),
          useParticipants: () => participants.current,
        };
      }
      if (name === "@/actions/hands") return { setRaisedHand };
      if (name === "@/lib/livekit/hands") return hands;
      return createRequire(filename)(name);
    },
    sourceModule, sourceModule.exports, window, { now: () => clock.now }
  );
  return {
    timers,
    render() {
      cursor = 0;
      const value = sourceModule.exports.useRaisedHand(office.current);
      for (const effect of effects.splice(0)) { const undo = effect(); if (typeof undo === "function") cleanups.push(undo); }
      return value;
    },
  };
}

// Added after review.
// Value: protects=the hook schedules its next look at the hands for the moment the soonest one
// lapses, so when the earliest hand's owner leaves the hand left behind still comes down at its
// own time; fails_when=the wait is a remaining time measured against the clock sample the hook
// last took, which a departure does not move — the remaining hand then waits that whole duration
// again; why_new=the helper test alone passed with the bug still in the hook; seam=window.setTimeout
// and Date, both supplied here; no_claim=React's own scheduling
test("a hand whose neighbour leaves still comes down at its own time", () => {
  const start = 1_000_000;
  const clock = { now: start };
  const leaving = { identity: "leaving", name: "Early", attributes: { handRaisedAt: String(start - 90_000) } };
  const staying = { identity: "staying", name: "Late", attributes: { handRaisedAt: String(start - 30_000) } };
  const participants = { current: [leaving, staying] };
  const view = roomWithHands({ clock, participants });

  const first = view.render();
  assert.deepEqual(first.hands.map((hand) => hand.identity), ["leaving", "staying"], "first to raise first");
  // The earliest hand lapses 30s from now.
  assert.equal(view.timers.at(-1).delay, 30_000 + 50);

  // Seventy seconds pass and its owner leaves. Nothing has told the hook to
  // read the clock again: no attribute changed, and no timer has fired.
  clock.now = start + 70_000;
  participants.current = [staying];
  const second = view.render();
  assert.deepEqual(second.hands.map((hand) => hand.identity), ["staying"]);

  // The hand left behind lapses at its own moment, 20s from now — not the
  // 90s it had left when this hook last looked at a clock.
  assert.equal(view.timers.at(-1).delay, 20_000 + 50);
});

// Value: protects=unmuting is taking the floor, so a raised hand comes down when its owner
// unmutes, and only then; fails_when=the hand stays up after you start talking, or a reconnect
// or a mute takes a hand down that nobody lowered; why_new=lowering the hand by hand was a
// chore (helpdesk-1953); seam=none; no_claim=LiveKit delivering the lowered hand
test("unmuting yourself lowers your raised hand, and nothing else does", () => {
  const now = 1_000_000;
  const raised = now - 5_000;
  const lowers = (change) => hands.lowersHandOnUnmute(change, now);
  assert.equal(lowers({ askedToUnmute: true, micOn: true, handRaisedAt: raised }), true, "your unmute takes the hand down");
  assert.equal(lowers({ askedToUnmute: true, micOn: true, handRaisedAt: null }), false, "no hand up, nothing to lower");
  assert.equal(lowers({ askedToUnmute: true, micOn: true, handRaisedAt: now - hands.HAND_RAISE_MS - 1 }), false, "a hand that already lapsed is not lowered again");
  assert.equal(lowers({ askedToUnmute: false, micOn: true, handRaisedAt: raised }), false, "the mic coming back after a reconnect is not you speaking up");
  assert.equal(lowers({ askedToUnmute: true, micOn: false, handRaisedAt: raised }), false, "an unmute that did not take leaves the hand up");
});

// Added after review. Value: protects=only an unmute the person still wants, and that worked,
// takes their hand down; fails_when=a click that cancels a pending unmute, or an unmute that
// failed, leaves an intent behind that lowers the hand at some later, unrelated mic-on;
// why_new=review found the intent was recorded from the mic's state, not the request;
// seam=none; no_claim=the media sync's own queueing (covered with media-sync)
test("an unmute that was cancelled or failed never lowers the hand later", () => {
  const now = 1_000_000;
  const raised = now - 5_000;

  const fresh = hands.createUnmuteIntent();
  fresh.requested(true);
  assert.equal(fresh.micTurnedOn(raised, now), true, "asked to unmute, the mic came on: the hand goes down");
  assert.equal(fresh.micTurnedOn(raised, now), false, "the intent is spent once");

  const cancelled = hands.createUnmuteIntent();
  cancelled.requested(true);
  cancelled.requested(false); // a second click before the first landed: stay muted
  assert.equal(cancelled.micTurnedOn(raised, now), false, "a cancelled unmute does not count");

  const failed = hands.createUnmuteIntent();
  failed.requested(true);
  failed.failed(false); // the failure was the latest request: the sync no longer wants the mic on
  assert.equal(failed.micTurnedOn(raised, now), false, "a failed unmute does not count, even when the mic comes on later by itself");

  // unmute, mute, unmute while the first is still pending; the first then fails, but the
  // sync still wants the mic on and applies the last click.
  const superseded = hands.createUnmuteIntent();
  superseded.requested(true);
  superseded.requested(false);
  superseded.requested(true);
  superseded.failed(true);
  assert.equal(superseded.micTurnedOn(raised, now), true, "an older failure does not wipe the newer unmute");

  const reconnect = hands.createUnmuteIntent();
  assert.equal(reconnect.micTurnedOn(raised, now), false, "nobody asked: a reconnect bringing the mic back");
});

// Added after review. Value: protects=the automatic lower on unmute is not lost when it lands
// while the raise is still on its way to the server; fails_when=lower() is dropped by the
// one-change-at-a-time guard and the person speaks with their hand still up; why_new=review;
// seam=the hook's harness with a server answer the test releases; no_claim=LiveKit's broadcast
test("a lower asked for while the raise is still in flight follows it", async () => {
  const clock = { now: 1_000_000 };
  const calls = [];
  let answerRaise;
  const setRaisedHand = (officeId, raise) => {
    calls.push(raise);
    if (raise) return new Promise((resolve) => { answerRaise = resolve; });
    return Promise.resolve({ success: true, data: { handRaisedAt: null } });
  };
  const view = roomWithHands({ clock, participants: { current: [] }, setRaisedHand });
  view.render().toggle();
  assert.deepEqual(calls, [true], "the raise is on its way");
  view.render().lower();
  assert.deepEqual(calls, [true], "one change at a time: the lower waits");
  answerRaise({ success: true, data: { handRaisedAt: clock.now } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, [true, false], "then the hand comes down");
});

// Added after review. Value: protects=raising and then unmuting before the raise is confirmed
// still ends with the hand down; fails_when=the hook reports no raise on its way, so the unmute
// finds no hand and the raise lands afterwards; why_new=review; seam=the hook's harness with a
// server answer the test releases; no_claim=LiveKit's broadcast
test("the hook says when a raise is on its way", async () => {
  const clock = { now: 1_000_000 };
  let answerRaise;
  const setRaisedHand = (officeId, raise) => raise
    ? new Promise((resolve) => { answerRaise = resolve; })
    : Promise.resolve({ success: true, data: { handRaisedAt: null } });
  const view = roomWithHands({ clock, participants: { current: [] }, setRaisedHand });
  const before = view.render();
  assert.equal(before.raising(), false);
  before.toggle();
  assert.equal(view.render().raising(), true, "between the click and the server's answer");
  answerRaise({ success: true, data: { handRaisedAt: clock.now } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(view.render().raising(), false);
});

// Added after review. Value: protects=a hand change still on its way when you switch rooms
// neither swallows your first click in the new room nor sends its queued lower there; and a lower
// queued behind a raise that failed is dropped, so the failure stays on screen;
// fails_when=one bare in-flight flag is shared across rooms, or the queued lower runs
// unconditionally; why_new=review; seam=the hook's harness, server answers the test releases;
// no_claim=LiveKit's broadcast
test("a hand change on its way stays with its own room, and a lower follows only a raise that worked", async () => {
  const clock = { now: 1_000_000 };
  const office = { current: "a" };
  const calls = [];
  const answers = [];
  const setRaisedHand = (officeId, raise) => {
    calls.push(`${officeId}:${raise ? "raise" : "lower"}`);
    return new Promise((resolve) => answers.push(resolve));
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const view = roomWithHands({ clock, participants: { current: [] }, office, setRaisedHand });

  view.render().toggle();
  view.render().lower(); // unmuted in room a just after raising
  office.current = "b";
  const inB = view.render();
  assert.equal(inB.raising(), false, "room b has no raise on its way");
  inB.toggle();
  assert.deepEqual(calls, ["a:raise", "b:raise"], "the click in room b is not swallowed");
  answers[0]({ success: true, data: { handRaisedAt: clock.now } });
  await flush();
  assert.deepEqual(calls, ["a:raise", "b:raise", "a:lower"], "room a's queued lower goes to room a");

  // A raise that fails: the lower queued behind it is dropped.
  office.current = "c";
  view.render().toggle();
  view.render().lower();
  answers[3]({ success: false, error: "No." });
  await flush();
  assert.deepEqual(calls.slice(3), ["c:raise"], "nothing to lower after a failed raise");
  assert.equal(view.render().error, "No.", "the failure stays shown");
});

// Added after review. Value: protects=hand changes on their way in two rooms at once keep their
// own tracking; fails_when=one record is shared and the second room's raise overwrites the first
// (or the first room's queued lower overwrites the second's raise); why_new=review;
// seam=the hook's harness, server answers the test releases; no_claim=LiveKit's broadcast
test("hand changes on their way in two rooms keep apart", async () => {
  const clock = { now: 1_000_000 };
  const office = { current: "a" };
  const calls = [];
  const answers = [];
  const setRaisedHand = (officeId, raise) => {
    calls.push(`${officeId}:${raise ? "raise" : "lower"}`);
    return new Promise((resolve) => answers.push(resolve));
  };
  const view = roomWithHands({ clock, participants: { current: [] }, office, setRaisedHand });
  view.render().toggle();
  view.render().lower();
  office.current = "b";
  view.render().toggle();
  answers[0]({ success: true, data: { handRaisedAt: clock.now } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["a:raise", "b:raise", "a:lower"]);
  const inB = view.render();
  assert.equal(inB.raising(), true, "room b's raise is still on its way");
  inB.toggle();
  assert.equal(calls.length, 3, "a second press in room b waits for its raise");
});
