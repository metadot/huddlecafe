import assert from "node:assert/strict";
import { test } from "node:test";
import { loader } from "./support/source-loader.mjs";

test("an invalidation just before the poll boundary gets a trailing read and unsubscription cancels it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0, calls = 0, changed;
  const initial = { readerId: "owner", workspaceId: "ws", observedAt: 0, notices: [], workspace: null };
  const { createOnboardingReader } = loader({})("src/components/workspace/onboarding-reader.ts");
  const reader = createOnboardingReader(initial, {
    now: () => now, visible: () => true, every: () => () => {},
    listen(fn) { changed = fn; return () => {}; },
    async read() { calls++; return { ...initial, observedAt: now }; },
  });
  const stop = reader.subscribe(() => {}); await new Promise(setImmediate);
  now = 4999; changed(); assert.equal(calls, 1);
  now = 5000; t.mock.timers.tick(1); await new Promise(setImmediate);
  assert.equal(calls, 2, "the near-boundary invalidation is not dropped until the next five-second poll");
  now = 5001; changed(); stop();
  now = 10000; t.mock.timers.tick(4999); await new Promise(setImmediate);
  assert.equal(calls, 2, "a detached reader performs no trailing request");
});

test("onboarding reads coalesce, poll without a visible notice, pause hidden and abort on last unsubscribe", async () => {
  const intervals = new Set(), listeners = new Map(); let visible = true, now = 0, calls = 0;
  const pending = [];
  const env = { now: () => now, visible: () => visible,
    every(fn) { intervals.add(fn); return () => intervals.delete(fn); },
    listen(fn) { listeners.set(fn, fn); return () => listeners.delete(fn); },
    read(_scope, signal) { calls++; return new Promise((resolve) => { pending.push({ resolve, signal }); }); },
  };
  const { createOnboardingReader } = loader({})("src/components/workspace/onboarding-reader.ts");
  const initial = { readerId: "owner", workspaceId: "ws", notices: [], workspace: null };
  const reader = createOnboardingReader(initial, env);
  const stop1 = reader.subscribe(() => {}), stop2 = reader.subscribe(() => {});
  assert.equal(calls, 1);
  reader.refresh(); assert.equal(calls, 1);
  pending[0].resolve({ ...initial, notices: [{ key: "instance-setup:1" }] }); await new Promise(setImmediate);
  assert.equal(reader.snapshot().notices.length, 1);
  now = 5000; visible = false; intervals.forEach((fn) => fn()); assert.equal(calls, 1);
  visible = true; listeners.forEach((fn) => fn()); assert.equal(calls, 2);
  stop1(); assert.equal(pending[1].signal.aborted, false);
  stop2(); assert.equal(pending[1].signal.aborted, true); assert.equal(intervals.size, 0);
  // Strict Mode can resubscribe synchronously; an aborted request holds no poll gate.
  const stop3 = reader.subscribe(() => {}); assert.equal(calls, 3);
  pending[2].resolve(initial); await new Promise(setImmediate);
  pending[1].resolve({ ...initial, notices: [{ key: "stale" }] }); await new Promise(setImmediate);
  assert.equal(reader.snapshot().notices.length, 0);
  stop3(); assert.equal(listeners.size, 0);
});

test("a confirmed dismissal removes its row immediately and fences an older read without exceeding the poll bound", async () => {
  let resolve, calls = 0, now = 0;
  const initial = { readerId: "owner", workspaceId: "ws", workspace: null, notices: [{ key: "instance-setup:1" }] };
  const env = { now: () => now, visible: () => true, every: () => () => {}, listen: () => () => {},
    read: () => { calls++; return new Promise((done) => { resolve = done; }); } };
  const { createOnboardingReader } = loader({})("src/components/workspace/onboarding-reader.ts");
  const reader = createOnboardingReader(initial, env), stop = reader.subscribe(() => {});
  reader.confirmDismissal("instance-setup:1");
  assert.equal(reader.snapshot().notices.length, 0);
  resolve(initial); await new Promise(setImmediate);
  assert.equal(reader.snapshot().notices.length, 0, "a pre-commit read cannot resurrect the row");
  await reader.refresh(); assert.equal(calls, 1, "confirmation does not add a second read in the same five-second window");
  now = 5000; reader.refresh(); assert.equal(calls, 2); stop();
});

test("newer server authority replaces a cached view without reviving confirmed notices or accepting late reads", async () => {
  let resolve;
  const initial = { readerId: "owner", workspaceId: "ws", observedAt: 10, workspace: { firstTeamPending: true, invitePath: "/join/private" }, notices: [{ key: "instance-setup:1" }] };
  const { createOnboardingReader } = loader({})("src/components/workspace/onboarding-reader.ts");
  const reader = createOnboardingReader(initial, { now: () => 0, visible: () => true, every: () => () => {}, listen: () => () => {}, read: () => new Promise((done) => { resolve = done; }) });
  const stop = reader.subscribe(() => {});
  reader.confirmDismissal("instance-setup:1");
  reader.adoptServer({ ...initial, observedAt: 20, workspace: null });
  assert.equal(reader.snapshot().workspace, null); assert.equal(reader.snapshot().notices.length, 0);
  reader.adoptServer(initial); resolve(initial); await new Promise(setImmediate);
  assert.equal(reader.snapshot().workspace, null); assert.equal(reader.snapshot().notices.length, 0);
  stop();
});


test("a stalled visible read times out, releases the gate and cannot overwrite its replacement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0; const reads = [];
  const initial = { readerId: "owner", workspaceId: "ws", observedAt: 1, notices: [], workspace: null };
  const { createOnboardingReader } = loader({})("src/components/workspace/onboarding-reader.ts");
  const reader = createOnboardingReader(initial, { now: () => now, visible: () => true,
    every: () => () => {}, listen: () => () => {},
    read(_scope, signal) { return new Promise((resolve) => reads.push({ resolve, signal })); },
  });
  const stop = reader.subscribe(() => {});
  now = 10000; t.mock.timers.tick(10000);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(reads.length, 2, "a hung read cannot occupy the visible poll forever");
  reads[1].resolve({ ...initial, observedAt: 3, notices: [{ key: "fresh" }] }); await new Promise(setImmediate);
  reads[0].resolve({ ...initial, observedAt: 4, notices: [{ key: "late" }] }); await new Promise(setImmediate);
  assert.equal(reader.snapshot().notices[0].key, "fresh");
  stop(); t.mock.timers.tick(10000); assert.equal(reads.length, 2);
});
