import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";

test("room extras exclude phone widths and mobile devices even in desktop mode", () => {
  const { supportsRoomExtras } = load("src/components/office/extensions/use-desktop.ts");
  assert.equal(supportsRoomExtras({userAgent:"Macintosh",maxTouchPoints:0},true),true);
  assert.equal(supportsRoomExtras({userAgent:"Windows NT",maxTouchPoints:10},true),true,"a touchscreen laptop is still a desktop");
  assert.equal(supportsRoomExtras({userAgent:"X11; Linux x86_64",maxTouchPoints:0},true),true);
  assert.equal(supportsRoomExtras({userAgent:"X11; CrOS x86_64",maxTouchPoints:10},true),true);
  assert.equal(supportsRoomExtras({userAgent:"Macintosh"},false),false,"narrow desktop windows hide extras too");
  for(const device of [
    {userAgent:"iPhone"},
    {userAgent:"iPad"},
    {userAgent:"Android",userAgentData:{mobile:false}},
    {userAgent:"Macintosh",maxTouchPoints:5},
    {userAgent:"X11; Linux x86_64",maxTouchPoints:5,userAgentData:{mobile:false}},
    {userAgent:"Mobile browser",userAgentData:{mobile:true}},
  ]) assert.equal(supportsRoomExtras(device,true),false,JSON.stringify(device));
});
function load(file, deps = {}) {
  const full = path.resolve(file),
    req = createRequire(full),
    m = { exports: {} };
  new Function(
    "require",
    "module",
    "exports",
    ts.transpileModule(readFileSync(full, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText,
  )((n) => (n in deps ? deps[n] : req(n)), m, m.exports);
  return m.exports;
}
test("one scene scheduler suspends every callback and releases resources after a throwing callback", () => {
  const { createSceneScheduler } = load("src/lib/room-extensions/scheduler.ts");
  const frames = new Map();
  let seq = 0,
    paints = 0,
    errors = 0;
  const s = createSceneScheduler({
    request: (fn) => {
      frames.set(++seq, fn);
      return seq;
    },
    cancel: (id) => frames.delete(id),
  });
  const off = s.add(
    () => paints++,
    () => errors++,
  );
  assert.equal(frames.size, 0);
  s.setActive(true);
  assert.equal(frames.size, 1);
  const tick = (now) => {
    const pending = [...frames];
    frames.clear();
    for (const [, f] of pending) f(now);
  };
  tick(0);
  tick(10);
  tick(40);
  assert.equal(paints, 2);
  s.setActive(false);
  assert.equal(frames.size, 0);
  off();
  s.add(
    () => {
      throw Error("private failure");
    },
    () => errors++,
  );
  s.setActive(true);
  tick(100);
  assert.equal(errors, 1);
  assert.equal(frames.size, 0);
  s.dispose();
  s.dispose();
  assert.equal(s.size(), 0);
});
test("stopwatch computes real elapsed time after suspended tabs, noops preserve revisions", () => {
  const { transitionStopwatch, elapsedMs, formatElapsed } = load(
    "src/lib/room-extensions/stopwatch.ts",
  );
  const idle = { accumulatedMs: 0, startedAtMs: null, revision: 0 };
  const running = transitionStopwatch(idle, "start", 1000);
  assert.equal(elapsedMs(running, 61000), 60000);
  assert.equal(elapsedMs(running, 0), 0);
  assert.equal(transitionStopwatch(running, "start", 2000), running);
  const paused = transitionStopwatch(running, "pause", 61000);
  assert.equal(elapsedMs(paused, 100000), 60000);
  assert.equal(formatElapsed(3661000), "01:01:01");
  assert.equal(transitionStopwatch(paused, "reset", 90000).accumulatedMs, 0);
});
test("new authority always applies while old data cannot rewind a retained stopwatch", () => {
  const { mergeSnapshot } = load("src/lib/room-extensions/snapshot.ts");
  const old = {
    officeId: "a",
    extensionsRevision: 4,
    selections: [{ extensionId: "stopwatch", instanceRevision: 1 }],
    stopwatch: { revision: 9 },
    canControl: true,
  };
  const demotion = { ...old, canControl: false };
  assert.equal(mergeSnapshot(old, demotion).canControl, false);
  assert.equal(
    mergeSnapshot(old, {
      ...demotion,
      extensionsRevision: 5,
      stopwatch: { revision: 8 },
    }).stopwatch.revision,
    9,
  );
  assert.equal(
    mergeSnapshot(old, {
      ...demotion,
      extensionsRevision: 6,
      selections: [{ extensionId: "stopwatch", instanceRevision: 6 }],
      stopwatch: { revision: 0 },
    }).stopwatch.revision,
    0,
  );
});

// Value: protects=a saved visibility choice survives a delayed settings read;
// fails_when=visibility is omitted from the per-field revision merge;
// why_new=existing snapshot tests cover stopwatch and selection revisions only;
// seam=none; no_claim=server authorization or rendering.
test("visibility follows its own revision while fresh authority and other room fields apply", () => {
  const { mergeSnapshot } = load("src/lib/room-extensions/snapshot.ts");
  const current = {
    officeId: "room", extensionsRevision: 4, selections: [], catalog: [],
    stopwatch: null, canControl: true,
    fields: { name: "Before", occupancyVisibility: "presence" },
    revisions: { name: 0, occupancyVisibility: 2 },
  };
  const delayed = mergeSnapshot(current, {
    ...current, canControl: false,
    fields: { name: "Renamed", occupancyVisibility: "people" },
    revisions: { name: 1, occupancyVisibility: 1 },
  });
  assert.equal(delayed.fields.occupancyVisibility, "presence");
  assert.equal(delayed.revisions.occupancyVisibility, 2);
  assert.equal(delayed.fields.name, "Renamed");
  assert.equal(delayed.canControl, false);
  const newer = mergeSnapshot(delayed, {
    ...delayed, fields: { ...delayed.fields, occupancyVisibility: "count" },
    revisions: { ...delayed.revisions, occupancyVisibility: 3 },
  });
  assert.equal(newer.fields.occupancyVisibility, "count");
  assert.equal(newer.revisions.occupancyVisibility, 3);
});

// Value: protects=an ambiguous save does not report success for the wrong visibility;
// fails_when=visibility is ignored when comparing a submitted draft with a read;
// why_new=no existing test exercises visibility-only draft reconciliation;
// seam=none; no_claim=the identity of the writer or network delivery.
test("visibility-only drafts require the requested value after an ambiguous save", () => {
  const { draftIsPresent } = load("src/lib/room-extensions/draft.ts", {
    "@/lib/office-name": load("src/lib/office-name.ts"),
    "@/lib/place-words": load("src/lib/place-words.ts"),
  });
  for (const requested of ["people", "count", "presence"]) {
    for (const saved of ["people", "count", "presence"]) {
      assert.equal(
        draftIsPresent({ occupancyVisibility: requested }, {
          fields: { occupancyVisibility: saved }, selections: [],
        }),
        requested === saved,
        `requested ${requested}, saved ${saved}`,
      );
    }
  }
  assert.equal(draftIsPresent({}, {
    fields: { occupancyVisibility: "presence" }, selections: [],
  }), true, "an untouched visibility field does not block other settings");
});

test("StrictMode resubscribe immediately releases a cancelled read and rejects its late result", async (t) => {
  const oldDocument = globalThis.document,
    oldWindow = globalThis.window;
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const cleanup = [];
  t.after(() => {
    for (const stop of cleanup) stop();
    globalThis.document = oldDocument;
    globalThis.window = oldWindow;
  });
  const poll = load("src/lib/poll-gate.ts"),
    snapshot = load("src/lib/room-extensions/snapshot.ts");
  const { createRoomFeed } = load("src/lib/room-extensions/feed.ts", {
    "@/lib/poll-gate": poll,
    "./catalog": { CATALOG_BUILD: "test" },
    "./snapshot": snapshot,
  });
  const requests = [];
  const feed = createRoomFeed(
    "room",
    () => new Promise((resolve) => requests.push(resolve)),
  );
  const stop = feed.subscribe(() => {});
  stop();
  const second = feed.subscribe(() => {});
  cleanup.push(second);
  assert.equal(
    requests.length,
    2,
    "a cancelled read must not hold the gate for ten seconds",
  );
  const data = {
    officeId: "room",
    build: "test",
    availability: "empty",
    extensionsRevision: 0,
    revisions: { name: 0, description: 0, placeWord: 0 },
    fields: { name: "Room", description: null, placeWord: null },
    selections: [],
    stopwatch: null,
    catalog: [],
    canControl: true,
  };
  requests[1]({ json: async () => ({ success: true, data }) });
  await new Promise((resolve) => setImmediate(resolve));
  const authority = feed.getSnapshot().authority;
  requests[0]({
    json: async () => ({
      success: true,
      data: { ...data, availability: "disabled" },
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(feed.getSnapshot().data.availability, "empty");
  assert.equal(feed.getSnapshot().authority, authority);
  second();
  const third = feed.subscribe(() => {});
  cleanup.push(third);
  assert.ok(feed.getSnapshot().authority > authority);
  requests[2]({ json: async () => ({ success: true, data }) });
  await new Promise((resolve) => setImmediate(resolve));
});

test("authority changes fence late commands, read timeout is bounded and refresh coalesces", async (t) => {
  const oldDocument = globalThis.document,
    oldWindow = globalThis.window;
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  let stop;
  t.after(() => {
    stop?.();
    globalThis.document = oldDocument;
    globalThis.window = oldWindow;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { createRoomFeed } = load("src/lib/room-extensions/feed.ts", {
    "@/lib/poll-gate": load("src/lib/poll-gate.ts"),
    "./catalog": { CATALOG_BUILD: "test" },
    "./snapshot": load("src/lib/room-extensions/snapshot.ts"),
  });
  const requests = [];
  const feed = createRoomFeed(
    "room",
    () => new Promise((resolve) => requests.push(resolve)),
  );
  stop = feed.subscribe(() => {});
  assert.equal(feed.refresh(), feed.refresh());
  assert.equal(requests.length, 1);
  const data = {
    officeId: "room",
    build: "test",
    availability: "ready",
    extensionsRevision: 1,
    selections: [],
    stopwatch: null,
    fields: {},
    revisions: {},
    catalog: [],
    canControl: true,
  };
  requests[0]({ json: async () => ({ success: true, data }) });
  await feed.refresh();
  const authority = feed.getSnapshot().authority;
  const reading = feed.refresh();
  requests[1]({
    json: async () => ({
      success: true,
      data: { ...data, canControl: false, availability: "disabled" },
    }),
  });
  await reading;
  feed.adopt({ ...data, extensionsRevision: 20 }, authority);
  assert.equal(feed.getSnapshot().data.availability, "disabled");
  assert.equal(feed.getSnapshot().data.extensionsRevision, 1);
  const timeout = feed.refresh();
  t.mock.timers.tick(10_000);
  await timeout;
  assert.equal(feed.getSnapshot().status, "stale");
});

test("host always removes callbacks and listeners when activate or dispose throws", () => {
  const { activateExtension } = load(
    "src/components/office/extensions/host.ts",
  );
  let removed = 0,
    cancelled = 0,
    errors = 0;
  const target = {
    addEventListener() {},
    removeEventListener() {
      removed++;
    },
  };
  const mount = { replaceChildren() {} };
  const scheduler = {
    add() {
      return () => cancelled++;
    },
  };
  const stop = activateExtension(
    {
      activate(host) {
        host.listen(target, "click", () => {});
        host.schedule(() => {});
        return () => {
          throw Error("dispose");
        };
      },
    },
    mount,
    "id",
    false,
    scheduler,
    () => errors++,
    () => {},
  );
  stop();
  stop();
  assert.equal(removed, 1);
  assert.equal(cancelled, 1);
  activateExtension(
    {
      activate(host) {
        host.listen(target, "click", () => {});
        host.schedule(() => {});
        throw Error("activate");
      },
    },
    mount,
    "id",
    false,
    scheduler,
    () => errors++,
    () => {},
  );
  assert.equal(removed, 2);
  assert.equal(cancelled, 2);
  assert.equal(errors, 1);
});

test("closed room dialogs allocate no feeds and live consumers share one coordinator after resubscribe", () => {
  const deps = {
    "@/lib/poll-gate": load("src/lib/poll-gate.ts"),
    "./catalog": { CATALOG_BUILD: "test" },
    "./snapshot": load("src/lib/room-extensions/snapshot.ts"),
  };
  const { createRoomFeedRegistry } = load(
    "src/lib/room-extensions/feed.ts",
    deps,
  );
  let made = 0;
  const registry = createRoomFeedRegistry(() => {
    made++;
    let count = 0;
    return {
      subscribe() {
        count++;
        return () => count--;
      },
      isActive: () => count > 0,
      getSnapshot: () => ({ made }),
      refresh() {},
      reconcile() {},
      adopt() {},
    };
  });
  const handles = Array.from({ length: 100 }, (_, i) =>
    registry.handle(String(i)),
  );
  assert.equal(made, 0);
  assert.equal(registry.size(), 0);
  const stop = handles[0].subscribe(() => {}),
    other = registry.handle("0").subscribe(() => {});
  assert.equal(made, 1);
  stop();
  assert.equal(registry.size(), 1);
  other();
  assert.equal(registry.size(), 0);
  const reopened = handles[0].subscribe(() => {}),
    joined = registry.handle("0").subscribe(() => {});
  assert.equal(made, 2);
  assert.equal(registry.size(), 1);
  reopened();
  joined();
  assert.equal(registry.size(), 0);
});

test("unknown-outcome reconciliation starts a read after any pre-write poll settles", async (t) => {
  const oldDocument = globalThis.document,
    oldWindow = globalThis.window;
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  let stop;
  t.after(() => {
    stop?.();
    globalThis.document = oldDocument;
    globalThis.window = oldWindow;
  });
  const { createRoomFeed } = load("src/lib/room-extensions/feed.ts", {
    "@/lib/poll-gate": load("src/lib/poll-gate.ts"),
    "./catalog": { CATALOG_BUILD: "test" },
    "./snapshot": load("src/lib/room-extensions/snapshot.ts"),
  });
  const requests = [];
  const feed = createRoomFeed(
    "room",
    () => new Promise((resolve) => requests.push(resolve)),
  );
  stop = feed.subscribe(() => {});
  const checking = feed.reconcile();
  const data = {
    officeId: "room",
    build: "test",
    availability: "empty",
    extensionsRevision: 0,
    fields: {},
    revisions: {},
    catalog: [],
    selections: [],
    stopwatch: null,
  };
  requests[0]({ json: async () => ({ success: true, data }) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    requests.length,
    2,
    "the pre-write response cannot settle reconciliation",
  );
  requests[1]({
    json: async () => ({
      success: true,
      data: { ...data, extensionsRevision: 1 },
    }),
  });
  assert.equal((await checking).data.extensionsRevision, 1);
});

test("retirement authority applies even when a read has older selection data", () => {
  const { mergeSnapshot } = load("src/lib/room-extensions/snapshot.ts");
  const old = {
    officeId: "a",
    extensionsRevision: 2,
    selections: [{ extensionId: "romeo", configVersion: 1, available: true }],
    catalog: [{ id: "romeo", configVersion: 1 }],
    fields: {},
    revisions: {},
    stopwatch: null,
    serverNowMs: 2,
  };
  const current = mergeSnapshot(old, {
    ...old,
    extensionsRevision: 1,
    catalog: [],
    selections: [],
    serverNowMs: 1,
  });
  assert.equal(current.extensionsRevision, 2);
  assert.equal(current.selections[0].available, false);
});

test("running stopwatch display never rewinds on delayed polls but accepts a real reset", () => {
  const { anchorStopwatchClock, elapsedMs }=load("src/lib/room-extensions/stopwatch.ts");
  const running={revision:2,startedAtMs:1000,accumulatedMs:0};
  let clock=anchorStopwatchClock(null,running,5000,100);
  clock=anchorStopwatchClock(clock,{...running},3000,2100);
  assert.equal(elapsedMs(running,clock.serverNowMs),6000,"stale server time cannot undo two seconds already elapsed locally");
  clock=anchorStopwatchClock(clock,{...running},6500,2600);
  assert.equal(elapsedMs(running,clock.serverNowMs),6500,"equal-revision polling stays monotonic");
  const reset={revision:3,startedAtMs:null,accumulatedMs:0};
  clock=anchorStopwatchClock(clock,reset,8000,3000);
  assert.equal(elapsedMs(reset,clock.serverNowMs),0,"authoritative reset may lower the display");
});

// Value: protects=Romeo on his back shows his own face, never the watermelon hat hidden in the
// sitting head; fails_when=the belly pose clones another pose's head (a <use> copy escapes the page
// CSS that hides the hats in some browsers) or a hat comes back into the artwork; why_new=the belly
// pose showed a watermelon on his face; seam=the literal artwork and the three preview files read as
// text; no_claim=how each browser paints it
test("Romeo's artwork has no cloned parts or hats, and the belly pose draws its own head", () => {
  const { ROMEO_SVG } = load("src/components/office/extensions/modules/romeo-art.ts");
  const previews = ["belly", "sit", "sleep"].map((n) => readFileSync(`public/room-extensions/romeo-${n}.svg`, "utf8"));
  for (const svg of [ROMEO_SVG, ...previews]) {
    assert.doesNotMatch(svg, /<use\b/, "no <use> clones");
    assert.doesNotMatch(svg, /romeo-hat|melon/, "no hats");
  }
  const belly = ROMEO_SVG.slice(ROMEO_SVG.indexOf('class="romeo-bellyup"'));
  assert.match(belly, /class="romeo-belly-head"/);
  assert.match(belly, /class="romeo-eye"/);
});

// Value: protects=room extras animate at an even pace; fails_when=frame timestamps that wobble by a
// fraction of a millisecond make a 30 fps callback skip every other frame (a 20/30 fps stutter), or a
// callback cannot ask for 60 fps while it moves; why_new=Romeo's walk looked jerky; seam=a fake frame
// clock; no_claim=a real display's refresh rate
test("scene scheduler keeps an even cadence under frame jitter and allows 60 fps on request", () => {
  const { createSceneScheduler } = load("src/lib/room-extensions/scheduler.ts");
  // Two seconds of frames from a display at `hz`, each timestamp wobbling by 0.3 ms.
  const run = (ask, hz = 60) => {
    let pending = null, calls = 0;
    const s = createSceneScheduler({ request: (fn) => { pending = fn; return 1; }, cancel: () => { pending = null; } });
    s.add(() => { calls++; return ask; }, () => {});
    s.setActive(true);
    for (let i = 0; i < hz * 2; i++) {
      const fn = pending; pending = null;
      fn?.(i * (1000 / hz) + (i % 2 ? -0.3 : 0.3));
    }
    s.dispose();
    return calls;
  };
  assert.ok(run(undefined) >= 59, `30 fps by default, got ${run(undefined)} calls in 2 s`);
  assert.ok(run(0) >= 119, `60 fps on request, got ${run(0)} calls in 2 s`);
  for (const hz of [120, 144, 165, 240]) {
    assert.ok(run(0, hz) <= 121, `never above 60 fps at ${hz} Hz, got ${run(0, hz)} calls in 2 s`);
    assert.ok(run(undefined, hz) <= 61, `never above 30 fps at ${hz} Hz, got ${run(undefined, hz)} calls in 2 s`);
    assert.ok(run(0, hz) >= 100, `close to 60 fps at ${hz} Hz, got ${run(0, hz)} calls in 2 s`);
  }
});
