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

/** A clock the test moves by hand. */
function clock() {
  let now = 0;
  let next = 1;
  const timers = new Map();
  return {
    setTimeout: (fn, ms) => { const id = next++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
    },
  };
}

// Value: protects=the meeting buttons fade when the person stops moving and come back the moment
// they move, and never while something holds them; fails_when=the buttons hide during use, stay
// hidden after a move, or flicker on every event; why_new=the buttons were distracting in a call
// (helpdesk-1959); seam=a hand-driven clock; no_claim=the CSS fade or which events the page sends
test("an idle tracker goes idle after a quiet spell and wakes on activity", () => {
  const { createIdleTracker } = loadSource("src/lib/idle.ts");
  const time = clock();
  const changes = [];
  const idle = createIdleTracker({ delay: 3000, onChange: (value) => changes.push(value), timers: time });

  idle.start();
  time.advance(2999);
  assert.deepEqual(changes, [], "not idle before the delay");
  time.advance(1);
  assert.deepEqual(changes, [true], "idle after three quiet seconds");

  idle.activity();
  assert.deepEqual(changes, [true, false], "any activity wakes it at once");
  idle.activity();
  time.advance(2000);
  idle.activity();
  time.advance(2999);
  assert.deepEqual(changes, [true, false], "each activity restarts the wait, with no repeat notifications");
  time.advance(1);
  assert.deepEqual(changes, [true, false, true]);

  // Something holding the buttons (keyboard focus, the pointer on them) keeps them up.
  idle.hold(true);
  assert.deepEqual(changes, [true, false, true, false], "a hold wakes it");
  time.advance(60_000);
  assert.deepEqual(changes, [true, false, true, false], "and nothing goes idle while held");
  idle.hold(false);
  time.advance(3000);
  assert.deepEqual(changes, [true, false, true, false, true], "the wait starts again once released");

  idle.stop();
  idle.activity();
  time.advance(10_000);
  assert.deepEqual(changes.at(-1), true, "a stopped tracker reports nothing more");
});

// Added after review. Value: protects=the bar does not fade while one of its menus (which open
// outside it, in a portal) is still in use; fails_when=the bar fades with its microphone or camera
// menu open because the hold only sees the bar's own element; why_new=review; seam=a hand-driven
// clock and an in-use check; no_claim=which DOM counts as "in use" (checked in the browser)
test("an idle tracker waits again while something says it is still in use", () => {
  const { createIdleTracker } = loadSource("src/lib/idle.ts");
  const time = clock();
  const changes = [];
  let inUse = true;
  const idle = createIdleTracker({ delay: 3000, onChange: (value) => changes.push(value), timers: time, inUse: () => inUse });
  idle.start();
  time.advance(3000);
  time.advance(3000);
  assert.deepEqual(changes, [], "a menu still open keeps it awake, wait after wait");
  inUse = false;
  time.advance(3000);
  assert.deepEqual(changes, [true], "once closed, the next quiet spell fades it");
});
