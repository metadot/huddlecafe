import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import ts from "typescript";

const root = process.cwd();
const settle = async () => { await new Promise(setImmediate); await new Promise(setImmediate); };

function loadSource(relativePath, dependencies = {}, globals = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
    sourceModule,
    sourceModule.exports,
    ...Object.values(globals)
  );
  return sourceModule.exports;
}

/**
 * Load a workspace-feed hook with the real factory and the real poll gate, both
 * built under the same injected globals. The factory lives in its own module
 * now, and a plain require of it would reach Node's absent `window`; stubbing it
 * instead would mean these tests no longer exercise the sharing they are about.
 */
function loadFeedHook(hookPath, dependencies, globals) {
  const pollGate = loadSource("src/lib/poll-gate.ts");
  const workspaceFeed = loadSource("src/components/office/workspace-feed.ts", { "@/lib/poll-gate": pollGate }, globals);
  return {
    module: loadSource(hookPath, { ...dependencies, "@/lib/poll-gate": pollGate, "./workspace-feed": workspaceFeed }, globals),
    pollGate,
  };
}

// Value: protects=every poll in the app shares this gate, so its stale
// takeover is the one place the "a lost request cannot wedge the poll"
// rule lives; fails_when=a request that never settles blocks later polls
// forever, or a lost request's late answer is treated as current;
// seam=none (pure function of injected time)
test("the poll gate lets a lost request be replaced, never obeyed", () => {
  const { createPollGate, REQUEST_STALE_MS } = loadSource("src/lib/poll-gate.ts");
  const gate = createPollGate();
  const t0 = 1_000_000;

  const first = gate.begin(t0);
  assert.ok(first !== null, "the first poll begins");
  assert.equal(gate.begin(t0 + 1_000), null, "a fresh in-flight poll blocks the next");
  assert.equal(gate.isCurrent(first), true);

  const second = gate.begin(t0 + REQUEST_STALE_MS + 1);
  assert.ok(second !== null && second !== first, "past the stale bound a new poll takes over");
  assert.equal(gate.isCurrent(first), false, "the lost request is no longer current");
  assert.equal(gate.isCurrent(second), true);
  assert.equal(gate.end(first), false, "the lost request cannot release the new one's slot");
  assert.equal(gate.begin(t0 + REQUEST_STALE_MS + 2_000), null, "the new poll is still in flight");
  assert.equal(gate.end(second), true, "the current request releases the slot");
  assert.ok(gate.begin(t0 + REQUEST_STALE_MS + 3_000) !== null, "and the next poll may begin");

  const quick = createPollGate(500);
  const a = quick.begin(0);
  assert.equal(quick.begin(499), null);
  assert.ok(quick.begin(500) !== null && quick.isCurrent(a) === false, "a custom stale bound is honoured");
});

// Value: protects=a multi-page refresh that is steadily returning pages is
// not declared lost mid-pagination (each takeover would restart it from the
// first page and it would never finish); fails_when=the gate only measures
// the whole unit's age, never its progress; seam=none (injected time)
test("the poll gate renews a request that is making progress", () => {
  const { createPollGate } = loadSource("src/lib/poll-gate.ts");
  const gate = createPollGate(1_000);
  const token = gate.begin(0);
  gate.touch(token, 900);
  assert.equal(gate.begin(1_500), null, "renewed at 900, still in flight at 1500");
  gate.touch(token + 99, 1_600);
  assert.equal(gate.begin(1_899), null, "renewing with a foreign token changes nothing");
  assert.ok(gate.begin(1_901) !== null, "stale is measured from the last progress, not the start");

  const ended = createPollGate(1_000);
  const done = ended.begin(0);
  ended.end(done);
  ended.touch(done, 100);
  assert.ok(ended.begin(200) !== null, "renewing an ended request does not resurrect its slot");
});

// Value: protects=in situ, the shared doors feed cannot freeze every
// room's door at its last known state after one lost read; fails_when=the
// feed's busy flag never clears; seam=stubbed hooks/clock, real feed code
test("the doors feed recovers from a read that never settles", async () => {
  const realNow = Date.now;
  let now = 2_000_000;
  Date.now = () => now;
  try {
    let calls = 0;
    const tuned = { o1: { doorState: "open", radioOn: true } };
    const off = { o1: { doorState: "closed" } };
    let impl = async () => tuned;
    let releaseHung = null;
    const timers = [];
    let snapshot = null;
    let unsubscribe = null;
    const react = {
      ...React,
      useCallback: (fn) => fn,
      useSyncExternalStore: (subscribe, getSnapshot) => {
        snapshot = getSnapshot;
        unsubscribe = subscribe(() => {});
        return getSnapshot();
      },
    };
    const windowStub = {
      setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearInterval: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const loaded = loadFeedHook("src/components/office/use-office-doors.ts", {
      react,
      "@/actions/offices": { getOfficeDoors: () => { calls++; return impl(); } },
    }, { window: windowStub, document: { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} } });
    const pollGate = loaded.pollGate;
    const { useOfficeDoors } = loaded.module;

    assert.deepEqual(useOfficeDoors("ws-gate-feed"), {}, "nothing until the first read");
    const tick = timers[0].fn;
    await tick(); await settle();
    assert.deepEqual(snapshot(), tuned, "the first read lands");
    assert.equal(calls, 1);

    impl = () => new Promise((resolve) => { releaseHung = resolve; });
    await tick(); await settle();
    assert.equal(calls, 2, "the second read started");
    await tick(); await settle();
    assert.equal(calls, 2, "a fresh in-flight read still blocks the next");

    impl = async () => off;
    now += pollGate.REQUEST_STALE_MS + 1_000;
    await tick(); await settle();
    assert.equal(calls, 3, "a later read ran despite the hung one");
    assert.deepEqual(snapshot(), off, "the recovery read is applied");

    releaseHung(tuned);
    await settle();
    assert.deepEqual(snapshot(), off, "the lost read's late answer cannot revive a radio or open a door");
    unsubscribe();
  } finally {
    Date.now = realNow;
  }
});

// Value: protects=one poll per workspace however many components ask for it, so a room
// view (header + room list, both mounted at once) does not ask the server for the same
// workspace-wide unread count twice every five seconds, and the last component to leave
// stops the timer; fails_when=the hook goes back to owning an interval per caller, or the
// feed is torn down while another subscriber is still reading it;
// why_new=the room header became a second caller of this hook; seam=React's store hooks,
// reduced to their contract (useCallback returns the function, useSyncExternalStore
// subscribes and reads); no_claim=React's own scheduling, or the 5s cadence itself
test("workspace unread is polled once for all its readers, and stops with the last one", async () => {
  let intervals = 0, cleared = 0, timerId = 0;
  const listeners = [];
  const calls = [];
  const globals = {
    window: {
      setInterval: () => { intervals++; return ++timerId; },
      clearInterval: () => { cleared++; },
      addEventListener: (type) => listeners.push(["win", type]),
      removeEventListener: (type) => listeners.splice(listeners.findIndex(([s, t]) => s === "win" && t === type), 1),
    },
    document: {
      visibilityState: "visible",
      addEventListener: (type) => listeners.push(["doc", type]),
      removeEventListener: (type) => listeners.splice(listeners.findIndex(([s, t]) => s === "doc" && t === type), 1),
    },
  };
  // React's store hooks reduced to their contract: subscribe, then read.
  const unsubscribes = [];
  const react = {
    useCallback: (fn) => fn,
    useSyncExternalStore: (subscribe, getSnapshot) => { unsubscribes.push(subscribe(() => {})); return getSnapshot(); },
  };
  const { useOfficeUnread } = loadFeedHook("src/components/office/use-office-unread.ts", {
    react,
    "@/actions/office-messages": {
      getWorkspaceOfficeUnread: async (id) => { calls.push(id); return { success: true, data: { o1: 2 } }; },
    },
  }, globals).module;

  // Two components in the same workspace: the room header and the room list.
  useOfficeUnread("w1");
  useOfficeUnread("w1");
  assert.equal(intervals, 1, "one timer for both readers");
  await settle();
  assert.deepEqual(calls, ["w1"], "and one request, not one each");

  // A third reader joins late and sees what the feed already knows.
  assert.deepEqual(useOfficeUnread("w1"), { o1: 2 }, "the latest counts, not {} until the next tick");
  assert.equal(intervals, 1, "still one timer");

  // A different workspace is its own feed.
  useOfficeUnread("w2");
  assert.equal(intervals, 2, "a second workspace polls separately");

  // The feed outlives any single reader, and dies with the last.
  unsubscribes[0]();
  assert.equal(cleared, 0, "two readers left, the timer stays");
  unsubscribes[1]();
  unsubscribes[2]();
  assert.equal(cleared, 1, "the last reader out stops the timer");
  assert.deepEqual(listeners.filter(([s]) => s === "win"), [["win", "focus"]], "w2's listeners remain, w1's are gone");
});

// Value: protects=a shared feed that gave up (an expired session answering
// UNAUTHENTICATED) starts again for the next reader, and a feed nobody is reading
// does not keep asking; fails_when=`stopped` stays set on the module-level feed, so
// one expired session kills this tab's unread badges for good and every room header
// mounted afterwards joins the dead feed; why_new=`stopped` was effect-local before
// the feed was shared, so every mount used to start clean; seam=the same reduced
// React store hooks as the test above; no_claim=what the server does with the session
test("a workspace unread feed that gave up starts again for the next reader", async () => {
  let intervals = 0, timerId = 0;
  const calls = [];
  let answer = { success: false, code: "UNAUTHENTICATED" };
  const onFocus = [];
  const globals = {
    window: {
      setInterval: () => { intervals++; return ++timerId; },
      clearInterval: () => {},
      addEventListener: (type, fn) => { if (type === "focus") onFocus.push(fn); },
      removeEventListener: () => {},
    },
    document: { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} },
  };
  const unsubscribes = [];
  const react = {
    useCallback: (fn) => fn,
    useSyncExternalStore: (subscribe, getSnapshot) => { unsubscribes.push(subscribe(() => {})); return getSnapshot(); },
  };
  const { useOfficeUnread } = loadFeedHook("src/components/office/use-office-unread.ts", {
    react,
    "@/actions/office-messages": {
      getWorkspaceOfficeUnread: async (id) => { calls.push(id); return answer; },
    },
  }, globals).module;

  useOfficeUnread("w1");
  await settle();
  assert.deepEqual(calls, ["w1"], "it asked once");

  // Refused: the feed gives up rather than hammering a session it cannot use.
  // The first reader stays subscribed throughout — the room list is mounted by
  // the floor layout for the whole session — so the feed is never evicted, and
  // a reset that waited for an empty subscriber set would never fire.
  answer = { success: true, data: { o1: 4 } };

  // A second reader: the room header mounting after the room list.
  assert.deepEqual(useOfficeUnread("w1"), {}, "nothing known yet");
  await settle();
  assert.equal(calls.length, 2, "the next reader makes it ask again, not inherit the refusal");
  assert.deepEqual(useOfficeUnread("w1"), { o1: 4 }, "and it has the counts");
  assert.equal(intervals, 1, "still the same shared feed, not a second one");

  // The other way back: coming to the tab, which is when a session has most
  // likely been renewed somewhere else. Refuse again, then focus.
  answer = { success: false, code: "UNAUTHENTICATED" };
  onFocus[0]();
  await settle();
  const refused = calls.length;
  answer = { success: true, data: { o1: 9 } };
  onFocus[0]();
  await settle();
  assert.equal(calls.length, refused + 1, "focus retries a feed that gave up");
  assert.deepEqual(useOfficeUnread("w1"), { o1: 9 }, "and it recovers without a remount");
});

// Value: protects=a hidden tab stops asking, so a day of open background tabs is not a
// day of polling; fails_when=the visibility check is dropped from the shared feed's load;
// why_new=the check moved from an effect into the module-level feed; seam=as above;
// no_claim=the browser's own throttling
test("a hidden tab's unread feed does not ask", async () => {
  const calls = [];
  const globals = {
    window: { setInterval: () => 1, clearInterval: () => {}, addEventListener: () => {}, removeEventListener: () => {} },
    document: { visibilityState: "hidden", addEventListener: () => {}, removeEventListener: () => {} },
  };
  const react = {
    useCallback: (fn) => fn,
    useSyncExternalStore: (subscribe, getSnapshot) => { subscribe(() => {}); return getSnapshot(); },
  };
  const { useOfficeUnread } = loadFeedHook("src/components/office/use-office-unread.ts", {
    react,
    "@/actions/office-messages": { getWorkspaceOfficeUnread: async (id) => { calls.push(id); return { success: true, data: {} }; } },
  }, globals).module;
  useOfficeUnread("w9");
  await settle();
  assert.deepEqual(calls, [], "hidden means quiet");
});

// Value: protects=the snapshot identity useSyncExternalStore reads — the same object
// back for an unchanged feed, and the one shared empty before any answer, on the client
// and on the server; fails_when=either snapshot builds a fresh object, which React sees
// as a change on every read: a fresh one per render loops the subscription, and a fresh
// one per feed forces an extra render on first mount when the snapshot moves between
// render and subscribe; why_new=the factory's own comment calls this load-bearing and
// three mutants of it survived the whole suite; seam=the factory alone, no React
// no_claim=React's own behaviour on a changed snapshot, which is React's to test
test("a workspace feed hands back the same snapshot until the value actually changes", async () => {
  let answer = { kind: "value", value: { o1: 1 } };
  const globals = {
    window: { setInterval: () => 1, clearInterval: () => {}, addEventListener: () => {}, removeEventListener: () => {} },
    document: { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} },
  };
  const pollGate = loadSource("src/lib/poll-gate.ts");
  const { createWorkspaceFeed } = loadSource("src/components/office/workspace-feed.ts",
    { "@/lib/poll-gate": pollGate }, globals);
  const empty = {};
  const feed = createWorkspaceFeed({ intervalMs: 5000, empty, read: () => Promise.resolve(answer) });

  // Before any subscriber there is no feed at all: the shared empty, every time.
  assert.equal(feed.snapshot("w1"), empty, "the shared empty, not a copy of it");
  assert.equal(feed.snapshot("w1"), feed.snapshot("w1"), "and the same one twice");
  assert.equal(feed.serverSnapshot(), empty, "the server reads the same object");
  assert.equal(feed.serverSnapshot(), feed.serverSnapshot(), "stably");

  // A fresh feed starts on that same empty, so the snapshot does not move between
  // the render that read it and the subscribe that followed. Read it while the
  // first answer is still in flight, which is the only moment that identity shows.
  let release = null;
  answer = new Promise((resolve) => { release = resolve; });
  const pending = feed.subscribe("w2", () => {});
  assert.equal(feed.snapshot("w2"), empty, "an opened feed still reads as the shared empty");
  release({ kind: "value", value: { o2: 7 } });
  await settle();
  assert.deepEqual(feed.snapshot("w2"), { o2: 7 }, "and moves off it only when an answer lands");
  pending();

  answer = { kind: "value", value: { o1: 1 } };
  let notified = 0;
  const unsubscribe = feed.subscribe("w1", () => { notified++; });
  await settle();
  const first = feed.snapshot("w1");
  assert.deepEqual(first, { o1: 1 }, "the first answer landed");
  assert.equal(feed.snapshot("w1"), first, "and reading it again is the same object");
  assert.equal(notified, 1, "subscribers were told once");

  // A later read of the same value is still a new object from the server, and the
  // feed is allowed to publish it; what must not happen is the snapshot changing
  // identity without a read.
  const beforeIdle = feed.snapshot("w1");
  assert.equal(feed.snapshot("w1"), beforeIdle, "no read, no new object");
  unsubscribe();
  assert.equal(feed.snapshot("w1"), empty, "and the feed is gone once the last reader leaves");
});
