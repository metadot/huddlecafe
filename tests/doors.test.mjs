import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

function loadSource(relativePath) {
  const filename = path.join(root, relativePath);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(createRequire(filename), sourceModule, sourceModule.exports);
  return sourceModule.exports;
}

const doors = loadSource("src/lib/doors.ts");
const { decideEntry } = doors;
const ALLOWED = { allowed: true };

// Value: protects=the whole entry policy in one table, every combination of whose office,
// which door and whether the visitor was let in; fails_when=a closed door admits someone, an
// ask door admits without an accepted knock, a tenant is kept out of their own office, or a
// shared room gains a door; why_new=doors are new; seam=none; no_claim=how admissions are
// stored or expire, covered by the knock actions
test("the entry policy, every case", () => {
  const cases = [
    // [ownerId, doorState, userId, hasAdmission, expected]
    // Your own office, whatever its door says.
    ["me", "open", "me", false, ALLOWED],
    ["me", "ask", "me", false, ALLOWED],
    ["me", "closed", "me", false, ALLOWED],
    // A shared room has no door; its stored state is ignored.
    [null, "open", "me", false, ALLOWED],
    [null, "closed", "me", false, ALLOWED],
    // Someone else's open door.
    ["them", "open", "me", false, ALLOWED],
    // Ask first: only with an accepted knock.
    ["them", "ask", "me", false, { allowed: false, reason: "knock" }],
    ["them", "ask", "me", true, ALLOWED],
    // Closed turns everyone away, including someone let in before it closed.
    ["them", "closed", "me", false, { allowed: false, reason: "closed" }],
    ["them", "closed", "me", true, { allowed: false, reason: "closed" }],
  ];
  for (const [ownerId, doorState, userId, hasAdmission, expected] of cases) {
    assert.deepEqual(
      decideEntry({ ownerId, doorState }, userId, hasAdmission),
      expected,
      `owner=${ownerId} door=${doorState} user=${userId} admitted=${hasAdmission}`
    );
  }
});

// Value: protects=a knock-first room does not reveal who is inside to someone
// who has not been let in, whether it stands empty or occupied;
// fails_when=an ask-first door shows occupants (or emptiness) to a stranger,
// or someone already let in / inside / the tenant cannot see their own room;
// why_new=occupancy was polled for every member room regardless of its door
test("a knock-first room hides its occupants until you are let in", () => {
  const { canSeeOccupants } = doors;
  const ask = { ownerId: "them", doorState: "ask", occupancyVisibility: "count" };
  assert.equal(canSeeOccupants(ask, "me", {}), false, "a stranger cannot see inside an ask-first room");
  assert.equal(canSeeOccupants(ask, "me", { hasAdmission: false, isInside: false }), false);
  assert.equal(canSeeOccupants(ask, "me", { hasAdmission: true }), true, "let in means you may see");
  assert.equal(canSeeOccupants(ask, "me", { isInside: true }), true, "already inside means you may see");
  assert.equal(canSeeOccupants(ask, "them", {}), true, "the tenant sees their own room");
  assert.equal(canSeeOccupants({ ownerId: "them", doorState: "open" }, "me", {}), true);
  assert.equal(canSeeOccupants({ ownerId: "them", doorState: "closed" }, "me", {}), true);
  assert.equal(canSeeOccupants({ ownerId: null, doorState: "ask" }, "me", {}), true, "a shared room has no door");
});

test("a knock lapses quietly after its time", () => {
  const start = new Date("2026-11-01T12:00:00Z");
  const at = (ms) => new Date(start.getTime() + ms);

  assert.equal(doors.isKnockLive(start, at(0)), true);
  assert.equal(doors.isKnockLive(start, at(doors.KNOCK_TTL_MS - 1)), true);
  assert.equal(doors.isKnockLive(start, at(doors.KNOCK_TTL_MS)), false, "lapses exactly at its TTL");

});

// Value: protects=a knock makes a sound once, when it arrives, and never for knocks already
// waiting when the page loads, matching chat's "history is not news"; and the inbox and the chat
// badge share one count; fails_when=every poll re-chimes the same knock, a page load chimes for
// old knocks, or the badge misses a knock; why_new=the knock inbox is new; seam=none;
// no_claim=whether audio actually plays (chat-sounds owns mute and Do not disturb)
test("a knock is news once, and the waiting count is shared", () => {
  const counts = loadSource("src/lib/knock-count.ts");
  const { newArrivals } = counts;

  assert.deepEqual(newArrivals(null, ["a", "b"]), [], "the first look is never news");
  assert.deepEqual(newArrivals(new Set(["a"]), ["a", "b"]), ["b"], "only the knock that arrived");
  assert.deepEqual(newArrivals(new Set(["a", "b"]), ["a", "b"]), [], "the same knocks again are not news");
  assert.deepEqual(newArrivals(new Set(["a", "b"]), ["b"]), [], "an answered knock leaving is not news");
  assert.deepEqual(newArrivals(new Set(), ["c"]), ["c"], "the first knock after an empty door is news");

  const heard = [];
  const stop = counts.subscribeToWaitingKnocks(() => heard.push(counts.waitingKnocks()));
  counts.setWaitingKnocks(2);
  counts.setWaitingKnocks(2);
  counts.setWaitingKnocks(0);
  stop();
  counts.setWaitingKnocks(5);
  assert.deepEqual(heard, [2, 0], "listeners hear changes only, and stop hearing once unsubscribed");
  assert.equal(counts.waitingKnocks(), 5);
});


test("room visibility is independent of door state and defaults to names", () => {
  for (const doorState of ["open", "ask", "closed"]) {
    const office = { ownerId: "them", doorState };
    assert.equal(doors.canSeeOccupants(office, "me"), true);
    for (const occupancyVisibility of ["count", "presence"]) {
      assert.equal(doors.canSeeOccupants({ ...office, occupancyVisibility }, "me"), false);
      assert.equal(doors.canSeeOccupants({ ...office, occupancyVisibility }, "them"), true);
    }
  }
});
