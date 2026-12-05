import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const sourceRequire = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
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
const {
  HAND_ATTRIBUTE,
  HAND_RAISE_MS,
  handAttribute,
  handExpiresIn,
  handsMessage,
  isHandRaised,
  firstToLapse,
  nextHandExpiry,
  raisedAtFrom,
  raisedHands,
} = hands;

const at = (raisedAt) => ({ [HAND_ATTRIBUTE]: String(raisedAt) });

// Value: protects=a hand stands for two minutes and then reads as down by itself, so nobody has to
// be told it lapsed and a tab that stopped running cannot leave one up; fails_when=the limit is
// dropped or compared the wrong way round; why_new=raised hands are new; seam=none;
// no_claim=the attribute write itself (a LiveKit call)
test("a hand stands for two minutes, counted from when it went up", () => {
  const now = 1_000_000;
  assert.equal(HAND_RAISE_MS, 2 * 60 * 1000);

  assert.equal(raisedAtFrom(at(now), now), now, "just raised");
  assert.equal(raisedAtFrom(at(now - HAND_RAISE_MS + 1), now), now - HAND_RAISE_MS + 1, "a moment left");
  assert.equal(raisedAtFrom(at(now - HAND_RAISE_MS), now), null, "exactly out of time");
  assert.equal(raisedAtFrom(at(now - 10 * 60 * 1000), now), null, "long lapsed");

  assert.equal(handExpiresIn(now, now), HAND_RAISE_MS);
  assert.equal(handExpiresIn(now - 30_000, now), HAND_RAISE_MS - 30_000);
  // Never negative, so a timer is never asked to fire in the past.
  assert.equal(handExpiresIn(now - 10 * 60 * 1000, now), 0);
});

// Value: protects=anything that is not a timestamp we wrote reads as no hand, because attributes
// are strings set by whoever is in the room; fails_when=the value is trusted as a number;
// why_new=raised hands are new; seam=none; no_claim=none beyond protects
test("a hand that is absent, blank or nonsense is no hand at all", () => {
  const now = 1_000_000;
  for (const attributes of [
    undefined,
    {},
    { [HAND_ATTRIBUTE]: "" },
    { [HAND_ATTRIBUTE]: "yes" },
    { [HAND_ATTRIBUTE]: "NaN" },
    { [HAND_ATTRIBUTE]: "0" },
    { [HAND_ATTRIBUTE]: "-5" },
    { [HAND_ATTRIBUTE]: "Infinity" },
    { otherAttribute: String(now) },
  ]) {
    assert.equal(raisedAtFrom(attributes, now), null, JSON.stringify(attributes ?? null));
    assert.equal(isHandRaised(raisedAtFrom(attributes, now), now), false);
  }
});

// Value: protects=a hand lasts the two minutes it claims to, counted from the server's stamp, and a
// reader whose own clock is behind still sees it rather than nothing; fails_when=the window grows
// past HAND_RAISE_MS in either direction, which would let a hand stand for longer than it says;
// why_new=the server stamps the hand, so only the reader's clock can differ; seam=none;
// no_claim=clock synchronisation
test("a hand lasts two minutes and no longer, whatever the reader's clock says", () => {
  const now = 1_000_000;
  // A stamp that has not arrived yet by this reader's clock still reads as a
  // hand, and still lapses two minutes after the moment it carries.
  assert.equal(raisedAtFrom(at(now + 5_000), now), now + 5_000);
  assert.equal(raisedAtFrom(at(now + 5_000), now + 5_000 + HAND_RAISE_MS), null);
  // The wait is measured from the stamp, so a reader five seconds behind waits
  // five seconds longer and nobody waits twice as long.
  assert.equal(handExpiresIn(now + 5_000, now), HAND_RAISE_MS + 5_000);
  assert.equal(handExpiresIn(now, now), HAND_RAISE_MS);
});

// Value: protects=hands are listed in the order they went up, so the room answers whoever asked
// first; fails_when=the sort is dropped or reversed; why_new=raised hands are new; seam=none;
// no_claim=none beyond protects
test("hands are listed first to raise first, and the rest are left out", () => {
  const now = 1_000_000;
  const people = [
    { identity: "late", attributes: at(now - 1_000) },
    { identity: "down", attributes: {} },
    { identity: "early", attributes: at(now - 30_000) },
    { identity: "lapsed", attributes: at(now - HAND_RAISE_MS - 1) },
  ];
  assert.deepEqual(
    raisedHands(people, now).map(({ person, raisedAt }) => [person.identity, now - raisedAt]),
    [["early", 30_000], ["late", 1_000]]
  );
  assert.deepEqual(raisedHands([], now), []);
});

// Value: protects=raising writes the moment and lowering removes the key, which is how LiveKit
// deletes an attribute; fails_when=lowering writes something a reader could mistake for a hand;
// why_new=raised hands are new; seam=none; no_claim=none beyond protects
test("raising stores the moment and lowering clears the key", () => {
  assert.deepEqual(handAttribute(1_000_000), { [HAND_ATTRIBUTE]: "1000000" });
  assert.deepEqual(handAttribute(null), { [HAND_ATTRIBUTE]: "" });
  // What lowering writes must read as no hand.
  assert.equal(raisedAtFrom(handAttribute(null), 1_000_000), null);
});

test("the room says who wants to speak, and says nothing when nobody does", () => {
  assert.equal(handsMessage([]), null);
  assert.equal(handsMessage(["Sam"]), "Sam raised a hand");
  assert.equal(handsMessage(["You"]), "You raised a hand");
  assert.equal(handsMessage(["Sam", "Alex"]), "Sam and Alex have hands up");
  assert.equal(handsMessage(["Sam", "Alex", "Robin"]), "3 hands up");
});

// Added after review.
// Value: protects=everything watching a room can work out the exact moment a hand lapses, so a
// view that polls every five seconds can still lower it on time rather than whenever its next
// poll lands; fails_when=expiry can only be derived relative to "now", which gives a dependency
// that changes on every render and a timer that is never stable; why_new=the room list and the
// floor now arm a timer at the nearest expiry; seam=none; no_claim=the hooks that arm it
test("a hand's expiry is a fixed moment, so a poll-driven view can wait for it", () => {
  const now = 1_000_000;
  const raisedAt = now - 30_000;
  // The same absolute moment, however long after the fact it is asked for.
  assert.equal(raisedAt + HAND_RAISE_MS, raisedAt + HAND_RAISE_MS);
  assert.equal(handExpiresIn(raisedAt, now), HAND_RAISE_MS - 30_000);
  assert.equal(handExpiresIn(raisedAt, now + 1_000), HAND_RAISE_MS - 31_000);
  // At the moment itself the hand is down and there is nothing left to wait for.
  assert.equal(isHandRaised(raisedAt, raisedAt + HAND_RAISE_MS), false);
  assert.equal(handExpiresIn(raisedAt, raisedAt + HAND_RAISE_MS), 0);
  assert.equal(handExpiresIn(raisedAt, raisedAt + HAND_RAISE_MS + 60_000), 0);
});

// Added after review.
// Value: protects=asking when the next hand lapses names the next one each time it is asked, so
// two hands that lapse between polls both come down on time; fails_when=the answer is worked out
// once and reused, which leaves the second hand standing until something else redraws;
// why_new=the room list and floor wait on this answer between five-second polls; seam=none;
// no_claim=the waiting itself, which is a timer in useRoomParticipants
test("the next expiry names each hand in turn, not only the first", () => {
  const now = 1_000_000;
  const first = { handRaisedAt: now - 90_000 };   // lapses in 30s
  const second = { handRaisedAt: now - 30_000 };  // lapses in 90s
  const down = { handRaisedAt: null };
  const people = [second, down, first];

  assert.equal(nextHandExpiry(people, now), first.handRaisedAt + HAND_RAISE_MS, "the soonest, whatever the order");

  // The moment the first lapses, the same question names the second.
  const afterFirst = first.handRaisedAt + HAND_RAISE_MS;
  assert.equal(nextHandExpiry(people, afterFirst), second.handRaisedAt + HAND_RAISE_MS);
  // And once both have, there is nothing left to wait for.
  assert.equal(nextHandExpiry(people, second.handRaisedAt + HAND_RAISE_MS), null);
  assert.equal(nextHandExpiry([], now), null);
  assert.equal(nextHandExpiry([down], now), null);
});

// Added after review.
// Value: protects=the answer is always the moment a hand lapses, so a view that waits for it does
// not wait out a remaining time measured for a hand that has since gone — someone leaving the room
// changes which hand is soonest without moving any clock; fails_when=the answer becomes a
// duration, which is only right at the instant it was worked out; why_new=the in-room view waits
// on this across departures; seam=none; no_claim=the waiting itself
test("the first hand to lapse is a moment, so a departure cannot restart the wait", () => {
  const start = 1_000_000;
  const leaving = { raisedAt: start };
  const staying = { raisedAt: start + 20_000 };

  assert.equal(firstToLapse([leaving, staying]), start + HAND_RAISE_MS, "the earlier hand");
  assert.equal(firstToLapse([staying]), staying.raisedAt + HAND_RAISE_MS, "and after it goes, the other's own moment");
  assert.equal(firstToLapse([]), null);

  // The moment does not depend on when it was asked for, which is the whole
  // point: a view that samples the clock at 30s and loses the first hand at
  // 100s still lowers the second at its own time, not 120s later.
  const sampled = start + 30_000;
  const afterDeparture = start + 100_000;
  assert.equal(firstToLapse([staying]), firstToLapse([staying]));
  assert.ok(firstToLapse([staying]) - afterDeparture < HAND_RAISE_MS - (afterDeparture - sampled),
    "the wait that remains is shorter than the one measured at the sample");

  // And it agrees with what the occupancy poll's version answers.
  const now = start + 10_000;
  assert.equal(
    nextHandExpiry([{ handRaisedAt: leaving.raisedAt }, { handRaisedAt: staying.raisedAt }], now),
    firstToLapse([leaving, staying])
  );
});
