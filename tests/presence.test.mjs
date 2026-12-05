import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import ts from "typescript";

const root = process.cwd();
const ok = (data) => ({ success: true, data });
const settle = async () => { await new Promise(setImmediate); await new Promise(setImmediate); };

function loadSource(relativePath, dependencies, globals = {}) {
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
 * Render PresenceProvider with stubbed hooks and a fake clock. Returns the
 * context value from the latest render plus the captured interval timers, so
 * a test can tick polls/heartbeats and move time without waiting.
 */
function makeProvider({ getVisiblePresence, reportPresence, setStatusLine = async () => ok(null), storage = null }) {
  const slots = [];
  const effects = [];
  const timers = [];
  let cursor = 0;
  const react = {
    ...React,
    useState(initial) {
      const i = cursor++;
      if (!Object.hasOwn(slots, i)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], (value) => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
    },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useCallback: (fn) => fn,
    useEffect: (fn) => { effects.push(fn); },
    useContext: () => null,
    createContext: () => ({ Provider: function Provider() {} }),
  };
  const listeners = {};
  const timeouts = new Map();
  let nextTimeout = 1;
  const windowStub = {
    localStorage: storage
      ? { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, String(value)); }, removeItem: (key) => { storage.delete(key); } }
      : { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: (fn, ms) => { const id = nextTimeout++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timeouts.delete(id); },
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
    removeEventListener: () => {},
    setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearInterval: () => {},
  };
  const documentStub = {
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const pollGate = loadSource("src/lib/poll-gate.ts");
  const presence = loadSource("src/lib/presence.ts", { "./poll-gate": pollGate });
  const { PresenceProvider } = loadSource("src/components/presence/presence-provider.tsx", {
    react,
    "@/actions/presence": { getVisiblePresence, reportPresence, setStatusLine },
    "@/lib/audio/chat-sounds": { setChatSoundsDoNotDisturb: () => {} },
    "@/lib/presence": presence,
    "@/lib/poll-gate": pollGate,
  }, { window: windowStub, document: documentStub, BroadcastChannel: undefined });

  const render = () => { cursor = 0; return PresenceProvider({ userId: "me", children: null }).props.value; };
  render();
  for (const fn of effects.splice(0)) fn();
  const fire = (type, event) => { for (const fn of listeners[type] ?? []) fn(event); };
  /** Run every pending timeout once (they may schedule new ones). */
  const runTimeouts = () => { const due = [...timeouts.values()]; timeouts.clear(); for (const t of due) t.fn(); };
  return { render, timers, presence, fire, timeouts, runTimeouts };
}

function withClock(start) {
  const real = Date.now;
  const clock = { now: start };
  Date.now = () => clock.now;
  return { clock, restore: () => { Date.now = real; } };
}

// Value: protects=a hung presence request cannot freeze the chat list's dots
// at their last known values until reload; fails_when=the in-flight guard
// never expires, so one lost request (sleep, restart, hung connection) wedges
// every later poll; why_new=the poll had no test; seam=stubbed hooks/clock;
// no_claim=real browser timer throttling (checked in the live app)
test("a presence poll that never settles does not wedge later polls", async () => {
  const { clock, restore } = withClock(1_000_000);
  try {
    let calls = 0;
    let impl = async () => ok({ statuses: { alex: "online" }, lines: {} });
    let releaseHung = null;
    const { render, timers, presence } = makeProvider({
      getVisiblePresence: () => { calls++; return impl(); },
      reportPresence: async () => ok(null),
    });
    await settle();
    assert.equal(render().statusOf("alex"), "online", "the first poll lands");

    // The next poll's request is lost: it never settles.
    impl = () => new Promise((resolve) => { releaseHung = resolve; });
    const poll = timers.find((t) => t.ms === presence.PRESENCE_POLL_MS);
    clock.now += presence.PRESENCE_POLL_MS;
    poll.fn();
    await settle();
    assert.equal(calls, 2, "the second poll started");

    // Alex closes Huddle Cafe. Later polls must still run once the lost request
    // is older than the stale bound, even though it never came back.
    impl = async () => ok({ statuses: {}, lines: {} });
    clock.now += presence.PRESENCE_POLL_MS;
    poll.fn();
    clock.now += (presence.PRESENCE_REQUEST_STALE_MS ?? 30_000) + 1_000;
    poll.fn();
    await settle();
    assert.ok(calls >= 3, `a later poll ran despite the hung one (got ${calls} calls)`);
    assert.equal(render().statusOf("alex"), "offline", "Alex's departure is shown");

    // And the lost request finally answering must not resurrect him.
    releaseHung(ok({ statuses: { alex: "online" }, lines: {} }));
    await settle();
    assert.equal(render().statusOf("alex"), "offline", "a late answer from the lost request is ignored");
  } finally {
    restore();
  }
});

// Value: protects=a heartbeat write that lands after its takeover cannot
// leave the older status standing on the server (the user chose Invisible
// but shows online); fails_when=the superseded beat, once it settles, does
// not re-assert the current preference; seam=as above
test("a lost heartbeat that lands late re-asserts the current status", async () => {
  const { clock, restore } = withClock(7_000_000);
  try {
    let calls = 0;
    const sent = [];
    let releaseFirst = null;
    const { render, timers, presence } = makeProvider({
      getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
      reportPresence: (status) => {
        calls++;
        sent.push(status);
        if (calls === 1) return new Promise((resolve) => { releaseFirst = () => resolve(ok(null)); });
        return Promise.resolve(ok(null));
      },
    });
    await settle();
    assert.deepEqual(sent, ["online"], "the mount heartbeat is in flight");

    render().setPreference("invisible");
    await settle();
    assert.equal(calls, 1, "the new choice queues behind the in-flight beat");

    const beatTimer = timers.find((t) => t.ms === presence.PRESENCE_HEARTBEAT_MS);
    clock.now += presence.PRESENCE_REQUEST_STALE_MS + 1_000;
    beatTimer.fn();
    await settle();
    assert.equal(sent[1], "invisible", "past the stale bound a takeover beat writes the new choice");
    const beforeStraggler = sent.length;

    // The lost first beat finally lands at the server, after the takeover.
    // The provider must say the current status again, not leave "online"
    // standing until the next scheduled heartbeat.
    releaseFirst();
    await settle();
    assert.equal(sent.length, beforeStraggler + 1, "the superseded beat triggers one more beat when it lands");
    assert.equal(sent[sent.length - 1], "invisible", "and it re-asserts the current status");
  } finally {
    restore();
  }
});

// Value: protects=the same wedge in the heartbeat cannot silence a person
// forever (they would look offline while present); fails_when=a heartbeat
// that never settles blocks every queued and later beat; seam=as above
test("a heartbeat that never settles does not wedge later heartbeats", async () => {
  const { clock, restore } = withClock(5_000_000);
  try {
    let calls = 0;
    let impl = async () => ok(null);
    const { timers, presence } = makeProvider({
      getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
      reportPresence: () => { calls++; return impl(); },
    });
    await settle();
    assert.equal(calls, 1, "the mount heartbeat landed");

    impl = () => new Promise(() => {});
    const beatTimer = timers.find((t) => t.ms === presence.PRESENCE_HEARTBEAT_MS);
    clock.now += presence.PRESENCE_HEARTBEAT_MS;
    beatTimer.fn();
    await settle();
    assert.equal(calls, 2, "the second heartbeat started");

    clock.now += presence.PRESENCE_HEARTBEAT_MS + (presence.PRESENCE_REQUEST_STALE_MS ?? 30_000) + 1_000;
    beatTimer.fn();
    await settle();
    assert.ok(calls >= 3, `a later heartbeat ran despite the hung one (got ${calls} calls)`);
  } finally {
    restore();
  }
});

// Value: protects=someone talking in a meeting is not shown as Away beside
// their own face, yet the server still learns nobody is at the keyboard, so
// DM pushes keep reaching them; fails_when=being connected does not count
// for the shown status (five quiet minutes report "idle" mid-call), or the
// call is written into the keyboard clock so the push signal never fires
// while it lasts; why_new=presence only knew about pointer and keyboard
// input; seam=stubbed hooks/clock and a recording localStorage;
// no_claim=the CallPresence bridge that reports the call (a one-line effect)
test("being in a call keeps an Online person from drifting to Away", async () => {
  const { clock, restore } = withClock(9_000_000);
  try {
    const sent = [];
    const storage = new Map();
    const { render, timers, presence } = makeProvider({
      getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
      reportPresence: async (status, autoAway) => { sent.push([status, autoAway]); return ok(null); },
      storage,
    });
    await settle();
    render().reportConnected?.(true);
    const beat = timers.find((t) => t.ms === presence.PRESENCE_HEARTBEAT_MS);

    // Ten minutes of talking and listening without touching the keyboard.
    for (let elapsed = 0; elapsed < 2 * presence.PRESENCE_IDLE_MS; elapsed += presence.PRESENCE_HEARTBEAT_MS) {
      clock.now += presence.PRESENCE_HEARTBEAT_MS;
      beat.fn();
      await settle();
    }
    assert.deepEqual(sent.at(-1), ["online", true],
      "shown Online because of the call, while telling the server nobody is at the keyboard");

    // A key press brings the keyboard back.
    render(); // keep the hook order
    clock.now += 1_000;
    storage.set(presence.ACTIVITY_KEY, String(clock.now));
    beat.fn();
    await settle();
    assert.deepEqual(sent.at(-1), ["online", false], "at the keyboard again");

    // After the call, quiet means Away again.
    render().reportConnected?.(false);
    clock.now += presence.PRESENCE_IDLE_MS + presence.PRESENCE_HEARTBEAT_MS;
    beat.fn();
    await settle();
    assert.deepEqual(sent.at(-1), ["idle", true], "leaving the call ends the exemption");
  } finally {
    restore();
  }
});

// Value: protects=a second tab of the same browser, not in the call, does not
// report Away while the call tab is connected (both write one presence row);
// fails_when=the call only exempts its own tab's answer, or the other tab
// stops reading the shared clock, so the dot flaps between Online and Away
// on alternate heartbeats; why_new=the call test checks the clock is
// written, never that another tab reads it; seam=a Map standing in for the
// browser's shared localStorage; no_claim=BroadcastChannel delivery
test("another tab of the browser stays Online while this one is in a call", async () => {
  const { clock, restore } = withClock(13_000_000);
  try {
    const storage = new Map();
    const sentByCallTab = [];
    const sentByOtherTab = [];
    const callTab = makeProvider({
      getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
      reportPresence: async (status) => { sentByCallTab.push(status); return ok(null); },
      storage,
    });
    const otherTab = makeProvider({
      getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
      reportPresence: async (status) => { sentByOtherTab.push(status); return ok(null); },
      storage,
    });
    await settle();
    callTab.render().reportConnected?.(true);
    const beat = (tab) => tab.timers.find((t) => t.ms === tab.presence.PRESENCE_HEARTBEAT_MS).fn();

    for (let elapsed = 0; elapsed < 2 * callTab.presence.PRESENCE_IDLE_MS; elapsed += callTab.presence.PRESENCE_HEARTBEAT_MS) {
      clock.now += callTab.presence.PRESENCE_HEARTBEAT_MS;
      beat(callTab);
      beat(otherTab);
      await settle();
    }
    assert.equal(sentByCallTab.at(-1), "online");
    assert.equal(sentByOtherTab.at(-1), "online", "the other tab reads the call from the shared clock");
  } finally {
    restore();
  }
});

// Value: protects=a timed status ends on its own: the tab reverts to Online,
// tells the server, and forgets the end in this browser, and while it lasts
// the server hears when it ends; fails_when=a 15-minute Do not disturb lasts
// until someone changes it by hand, or the end never reaches the server (push
// keeps reading Do not disturb after the tab closes); why_new=timed statuses
// are new; seam=stubbed hooks/clock and a Map for localStorage;
// no_claim=the setTimeout that ends it between heartbeats
test("a timed status ends on its own", async () => {
  const { clock, restore } = withClock(21_000_000);
  try {
    const storage = new Map();
    const sent = [];
    const { render, timers, presence } = makeProvider({
      getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
      reportPresence: async (status, autoAway, until) => { sent.push([status, until ?? null]); return ok(null); },
      storage,
    });
    await settle();
    render().setPreference("dnd", 15 * 60_000);
    await settle();
    const until = clock.now + 15 * 60_000;
    assert.deepEqual(sent.at(-1), ["dnd", until], "the server hears when it ends");
    assert.equal(render().preferenceUntil, until);
    assert.equal(storage.get(presence.PREFERENCE_UNTIL_KEY), String(until), "the end is kept for the next load");

    const beat = timers.find((t) => t.ms === presence.PRESENCE_HEARTBEAT_MS);
    clock.now = until + 1;
    beat.fn();
    await settle();
    assert.equal(render().preference, "online", "back to Online once it ends");
    assert.equal(render().preferenceUntil, null);
    // Quiet for the whole quarter hour, so Online now reads as the automatic
    // Away it would have been: the choice ended, not the idle clock.
    assert.deepEqual(sent.at(-1), ["idle", null], "no end goes with an automatic Away");
    assert.equal(storage.get(presence.PREFERENCE_KEY), "online");
    assert.equal(storage.has(presence.PREFERENCE_UNTIL_KEY), false, "and the browser forgets the end");
  } finally {
    restore();
  }
});

// Value: protects=a tab opened as a timed status ends never pairs the status
// with no end (Do not disturb Forever, pushed to the server every heartbeat);
// fails_when=the status and its end come from two reads of storage, one
// either side of the end; why_new=found by review;
// seam=a clock that moves on every read
test("a tab opened just as a timed status ends reads the status and its end together", () => {
  const { clock, restore } = withClock(24_000_000 - 1);
  const ticking = Date.now;
  Date.now = () => { const now = ticking(); clock.now += 1; return now; };
  try {
    const storage = new Map([["huddlecafe.presence", "dnd"], ["huddlecafe.presence.until", String(24_000_000)]]);
    const { render } = makeProvider({ getVisiblePresence: async () => ok({ statuses: {}, lines: {} }), reportPresence: async () => ok(null), storage });
    const { preference, preferenceUntil } = render();
    assert.ok(
      (preference === "dnd" && preferenceUntil === 24_000_000) || (preference === "online" && preferenceUntil === null),
      `read ${preference} until ${preferenceUntil}`
    );
  } finally {
    restore();
  }
});

// Value: protects=a status line that has reached its end stops showing on
// its own, even while presence cannot be read; fails_when=badges keep an
// expired line until a read succeeds (found in review);
// why_new=status lines expire; seam=stubbed hooks and clock, a poll that
// starts failing
test("a status line past its end stops showing even when presence cannot be read", async () => {
  const { clock, restore } = withClock(31_000_000);
  try {
    let failing = false;
    const line = { text: "At lunch", emoji: null, expiresAt: 31_000_000 + 60_000 };
    const { render, timers, presence } = makeProvider({
      getVisiblePresence: async () => (failing ? { success: false, error: "down" } : ok({ statuses: {}, lines: { u2: line } })),
      reportPresence: async () => ok(null),
    });
    await settle();
    assert.deepEqual(render().lineOf("u2"), line, "shown while it lasts");
    failing = true;
    clock.now += 61_000;
    timers.find((t) => t.ms === presence.PRESENCE_POLL_MS).fn();
    await settle();
    assert.equal(render().lineOf("u2"), null, "gone at its end, server or no server");
  } finally {
    restore();
  }
});

// Value: protects=a timed status ends on time even when a heartbeat is hung
// just before its end: the status (and Do not disturb's chat sounds) change
// then, and only the server write waits its turn; fails_when=the end's timer
// finds a heartbeat in flight and does nothing until a later one takes over
// (found in review); why_new=timed statuses; seam=a heartbeat that
// never answers
test("a timed status ends on time even while a heartbeat hangs", async () => {
  const { clock, restore } = withClock(32_000_000);
  try {
    const storage = new Map();
    let hang = false;
    const { render, timers, presence, runTimeouts } = makeProvider({
      getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
      reportPresence: async () => (hang ? new Promise(() => {}) : ok(null)),
      storage,
    });
    await settle();
    render().setPreference("dnd", 15 * 60_000);
    await settle();
    const ends = clock.now + 15 * 60_000;
    clock.now = ends - 5_000;
    hang = true;
    timers.find((t) => t.ms === presence.PRESENCE_HEARTBEAT_MS).fn();
    await settle();
    clock.now = ends + 1_000;
    runTimeouts();
    await settle();
    assert.equal(render().preference, "online", "back to Online at its end");
    assert.equal(storage.get(presence.PREFERENCE_KEY), "online");
  } finally {
    restore();
  }
});

// Value: protects=a tab whose own timed status ends never cancels a newer
// choice another tab already stored: it takes the newer one instead of
// writing Online over it; fails_when=a background tab's expiry or heartbeat
// runs before it hears of the new choice and broadcasts Online to every tab
// (found in review); why_new=timed statuses; seam=a shared storage
// Map changed under the tab without its storage event
test("an ending status in one tab does not cancel a newer choice from another", async () => {
  const { clock, restore } = withClock(33_000_000);
  try {
    const storage = new Map();
    const { render, timers, presence } = makeProvider({
      getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
      reportPresence: async () => ok(null),
      storage,
    });
    await settle();
    render().setPreference("dnd", 15 * 60_000);
    await settle();
    // Another tab chose Invisible for an hour; this tab has not heard yet.
    const later = clock.now + 60 * 60_000;
    storage.set(presence.PREFERENCE_UNTIL_KEY, String(later));
    storage.set(presence.PREFERENCE_KEY, "invisible");
    clock.now += 15 * 60_000 + 1;
    timers.find((t) => t.ms === presence.PRESENCE_HEARTBEAT_MS).fn();
    await settle();
    assert.equal(storage.get(presence.PREFERENCE_KEY), "invisible", "the newer choice is not overwritten");
    assert.equal(render().preference, "invisible", "and this tab takes it");
    assert.equal(render().preferenceUntil, later);
  } finally {
    restore();
  }
});

// Value: protects=a timed status survives a reload until it ends, and one
// that ended while no tab was open does not come back; fails_when=a reload
// forgets the end (a 1-hour DnD becomes Forever) or revives an expired one;
// why_new=timed statuses are new; seam=a pre-filled Map for localStorage
test("a timed status survives a reload only until it ends", async () => {
  const { clock, restore } = withClock(23_000_000);
  try {
    const live = new Map([["huddlecafe.presence", "dnd"], ["huddlecafe.presence.until", String(23_000_000 + 60_000)]]);
    const first = makeProvider({ getVisiblePresence: async () => ok({ statuses: {}, lines: {} }), reportPresence: async () => ok(null), storage: live });
    assert.equal(first.render().preference, "dnd");
    assert.equal(first.render().preferenceUntil, 23_000_000 + 60_000);

    const over = new Map([["huddlecafe.presence", "dnd"], ["huddlecafe.presence.until", String(clock.now - 1)]]);
    const second = makeProvider({ getVisiblePresence: async () => ok({ statuses: {}, lines: {} }), reportPresence: async () => ok(null), storage: over });
    assert.equal(second.render().preference, "online", "it ended while the browser was closed");
    assert.equal(second.render().preferenceUntil, null);
  } finally {
    restore();
  }
});

// Value: protects=a status chosen before the storage keys were renamed survives the upgrade;
// fails_when=the provider reads only the new names, so Do not disturb silently becomes Online;
// why_new=the dropin. to huddlecafe. key rename; seam=a pre-filled Map for localStorage
test("a timed status saved under the old key names survives the rename", async () => {
  const { restore } = withClock(23_000_000);
  try {
    const storage = new Map([["dropin.presence", "dnd"], ["dropin.presence.until", String(23_000_000 + 60_000)]]);
    const provider = makeProvider({ getVisiblePresence: async () => ok({ statuses: {}, lines: {} }), reportPresence: async () => ok(null), storage });
    assert.equal(provider.render().preference, "dnd");
    assert.equal(provider.render().preferenceUntil, 23_000_000 + 60_000);
    assert.equal(storage.get("huddlecafe.presence"), "dnd", "moved to the new name");
    assert.equal(storage.has("dropin.presence"), false, "and the old one is gone");
  } finally {
    restore();
  }
});

// Value: protects=status lines from the poll reach every face in the app, and
// the person's own new line shows at once rather than on the next poll;
// fails_when=lines are dropped from the poll's answer, or setting one waits
// up to fifteen seconds to appear in your own bar; why_new=status lines are
// new; seam=stubbed actions; no_claim=the dialog that collects the line
test("status lines from the poll, and your own new one, reach lineOf", async () => {
  const sentLines = [];
  const { render } = makeProvider({
    getVisiblePresence: async () => ok({ statuses: { alex: "online" }, lines: { alex: { text: "At lunch", emoji: "🍔" } } }),
    reportPresence: async () => ok(null),
    setStatusLine: async (line) => { sentLines.push(line); return ok(line && { text: line.text.trim(), emoji: line.emoji, expiresAt: line.expiresAt }); },
  });
  await settle();
  assert.deepEqual(render().lineOf("alex"), { text: "At lunch", emoji: "🍔" });
  assert.equal(render().lineOf("sam"), null);

  const result = await render().setStatusLine({ text: " Heads down ", emoji: null, expiresAt: null });
  assert.equal(result.success, true);
  assert.deepEqual(render().lineOf("me"), { text: "Heads down", emoji: null, expiresAt: null }, "your own line shows at once");
  await render().setStatusLine(null);
  assert.equal(render().lineOf("me"), null, "and a clear does too");
  assert.equal(sentLines.length, 2);
});

// Value: protects=a chosen status is a decision the call does not override;
// fails_when=being in a call rewrites an explicit Away or Do not disturb to
// online; seam=as above
test("being in a call does not override a status the person chose", async () => {
  const { clock, restore } = withClock(11_000_000);
  try {
    const sent = [];
    const { render, timers, presence } = makeProvider({
      getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
      reportPresence: async (status) => { sent.push(status); return ok(null); },
    });
    await settle();
    render().setPreference("dnd");
    render().reportConnected?.(true);
    await settle();
    const beat = timers.find((t) => t.ms === presence.PRESENCE_HEARTBEAT_MS);
    clock.now += presence.PRESENCE_HEARTBEAT_MS;
    beat.fn();
    await settle();
    assert.equal(sent.at(-1), "dnd");
  } finally {
    restore();
  }
});

// Value: protects=the provider actually hears about the call; fails_when=the
// bridge reports the wrong value, or never says the call ended (an unmount
// would leave the person exempt from Away for good); seam=stubbed hooks
test("CallPresence reports whether this tab has joined a room", () => {
  const reports = [];
  const cleanups = [];
  const render = (joined) => {
    const { CallPresence } = loadSource("src/components/presence/call-presence.tsx", {
      react: { ...React, useEffect: (fn) => { const cleanup = fn(); if (cleanup) cleanups.push(cleanup); } },
      "@/components/office/call-provider": { useCall: () => ({ joined }) },
      "./presence-provider": { usePresence: () => ({ reportConnected: (value) => reports.push(value) }) },
    });
    return CallPresence();
  };
  assert.equal(render({ id: "office-1", name: "Common Room" }), null);
  assert.deepEqual(reports, [true]);
  // The shell goes away mid-call (signing out leaves the layout).
  for (const cleanup of cleanups.splice(0)) cleanup();
  assert.deepEqual(reports, [true, false], "unmounting says the call is over");
  reports.length = 0;
  render(null);
  assert.deepEqual(reports, [false], "not in a room is reported as such");
});

// Added by a coverage audit.
// Value: protects=the app shell actually runs the call-presence bridge, inside both providers it reads;
// fails_when=CallPresence is dropped from the (main) layout, or moved outside CallProvider (useCall throws)
// or PresenceProvider (reports go to a no-op); why_new=the bridge and provider are tested only when called
// directly; seam=none; no_claim=React rendering of the server layout
test("the app shell mounts CallPresence inside the call and presence providers", () => {
  // JSX and line comments stripped first: a source read once certified a
  // header that had been commented out (AGENTS.md, UI section).
  const layout = readFileSync(path.join(root, "src/app/(main)/layout.tsx"), "utf8")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const at = (marker) => layout.indexOf(marker);
  const bridge = at("<CallPresence />");
  assert.ok(bridge >= 0, "the layout mounts the bridge");
  assert.ok(at("<CallProvider>") < bridge && bridge < at("</CallProvider>"), "inside CallProvider, whose call it reports");
  assert.ok(at("<PresenceProvider") < bridge && bridge < at("</PresenceProvider>"), "inside PresenceProvider, which it reports to");
});

// Value: protects=an offline person does not read as a dimmed online lamp;
// fails_when=the offline dot is a solid ink-3 fill, whose 5:1+ text-grade
// contrast and filled shape make it compete with the green online dot at
// 10px; seam=the PRESENCE_DOT map and the rendered PresenceDot classes;
// no_claim=pixel rendering in a browser
test("the offline dot is hollow, not a solid muted fill", () => {
  const pollGate = loadSource("src/lib/poll-gate.ts");
  const presence = loadSource("src/lib/presence.ts", { "./poll-gate": pollGate });

  // The status menu paints straight from the map: offline carries only the
  // outline, never a fill the menu ground has to show through.
  assert.match(presence.PRESENCE_DOT.offline, /border-ink-3/);
  assert.doesNotMatch(presence.PRESENCE_DOT.offline, /bg-ink-3/);
  // The other statuses stay filled lamps.
  assert.equal(presence.PRESENCE_DOT.online, "bg-open");
  assert.equal(presence.PRESENCE_DOT.idle, "bg-ask");
  assert.equal(presence.PRESENCE_DOT.dnd, "bg-shut");

  const element = (tag) =>
    function TestElement({ children, ...props }) {
      return React.createElement(tag, props, children);
    };
  const { PresenceDot } = loadSource("src/components/presence/presence-avatar.tsx", {
    react: React,
    "@/components/ui/avatar": {
      Avatar: element("span"),
      AvatarFallback: element("span"),
      AvatarImage: () => null,
    },
    "@/lib/presence": presence,
    "@/lib/avatar": { avatarTint: () => ({}), initials: (name) => name.slice(0, 2) },
    "@/lib/utils": { cn: (...parts) => parts.flat().filter(Boolean).join(" ") },
  });

  // On an avatar the hollow centre must be the ground the dot is cut out of
  // (here a raised row), not the photo showing through and not a solid fill.
  const offline = PresenceDot({ status: "offline", ring: "ring-raised" });
  assert.match(offline.props.className, /border-ink-3/);
  assert.match(offline.props.className, /bg-raised/);
  assert.doesNotMatch(offline.props.className, /bg-ink-3/);

  const online = PresenceDot({ status: "online", ring: "ring-raised" });
  assert.match(online.props.className, /bg-open/);
  assert.doesNotMatch(online.props.className, /border-ink-3/);
});

// Value: protects=the heartbeat's "nobody at the keyboard" flag reaches the
// presence row push reads, and a malformed one is refused; fails_when=the
// action drops autoAway from the insert or the update (DMs go unpushed for a
// whole call again), or accepts a non-boolean; why_new=auto_away is new;
// seam=a recording fake db; no_claim=SQLite itself (migrate tests cover the column)
test("reportPresence stores whether anyone is at the keyboard", async () => {
  const writes = [];
  const fakeDb = {
    insert: () => ({
      values: (values) => ({
        onConflictDoUpdate: async ({ set }) => { writes.push({ values, set }); },
      }),
    }),
  };
  const pollGate = loadSource("src/lib/poll-gate.ts");
  const presence = loadSource("src/lib/presence.ts", { "./poll-gate": pollGate });
  const actions = loadSource("src/actions/presence.ts", {
    "@/lib/db": { db: fakeDb },
    "@/lib/auth": { getCurrentUser: async () => ({ id: "me" }) },
    "@/lib/db/schema": { userPresence: { userId: "user_id" }, workspaceMembers: {} },
    "drizzle-orm": { eq: () => null, inArray: () => null },
    "@/lib/presence": presence,
  });

  assert.equal((await actions.reportPresence("online", true)).success, true);
  assert.equal(writes[0].values.autoAway, true, "a new row records it");
  assert.equal(writes[0].set.autoAway, true, "and so does every later heartbeat");
  assert.equal((await actions.reportPresence("online")).success, true);
  assert.equal(writes[1].set.autoAway, false, "an older tab that does not send it counts as at the keyboard");
  assert.equal((await actions.reportPresence("online", "yes")).success, false, "a malformed flag is refused");
  assert.equal(writes.length, 2);
});

// Value: protects=your own new or cleared line is not undone by a poll that
// was already on its way when you saved; fails_when=the late answer replaces
// the lines wholesale and the old line reappears in your bar (or a cleared
// one comes back) until the next poll; why_new=found by review;
// seam=a poll held open by hand
test("a poll that started before you saved cannot bring your old line back", async () => {
  let release = null;
  let polls = 0;
  const { render, timers, presence } = makeProvider({
    getVisiblePresence: () => {
      polls++;
      if (polls === 1) return Promise.resolve(ok({ statuses: {}, lines: { me: { text: "Old", emoji: null, expiresAt: null } } }));
      return new Promise((resolve) => { release = resolve; });
    },
    reportPresence: async () => ok(null),
    setStatusLine: async (line) => ok(line && { text: line.text, emoji: line.emoji, expiresAt: line.expiresAt }),
  });
  await settle();
  assert.equal(render().lineOf("me")?.text, "Old");
  timers.find((t) => t.ms === presence.PRESENCE_POLL_MS).fn(); // a poll leaves...
  await settle();
  await render().setStatusLine({ text: "New", emoji: null, expiresAt: null }); // ...you save...
  release(ok({ statuses: {}, lines: { me: { text: "Old", emoji: null, expiresAt: null } } })); // ...it lands late
  await settle();
  assert.equal(render().lineOf("me")?.text, "New", "your save stands");
});

// Value: protects=a status chosen for longer than one timer can wait (3 days)
// still ends on time: each capped wait schedules the next; fails_when=the
// timer fires once after 24 hours and is never re-armed, leaving the end to
// the heartbeat a throttled background tab may barely run; why_new=found by
// review; seam=captured setTimeout and a fake clock
test("a three-day status keeps its timer armed until it ends", async () => {
  const { clock, restore } = withClock(31_000_000);
  try {
    const { render, timeouts, runTimeouts } = makeProvider({
      getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
      reportPresence: async () => ok(null),
      storage: new Map(),
    });
    await settle();
    render().setPreference("dnd", 3 * 24 * 60 * 60_000);
    await settle();
    const day = 24 * 60 * 60_000;
    assert.deepEqual([...timeouts.values()].map((t) => t.ms), [day], "the first wait is capped at a day");
    clock.now += day;
    runTimeouts();
    assert.deepEqual([...timeouts.values()].map((t) => t.ms), [day], "and the next day is scheduled when it passes");
    clock.now += 2 * day;
    runTimeouts();
    await settle();
    assert.equal(render().preference, "online", "it ends on the third day");
  } finally {
    restore();
  }
});

// Value: protects=another tab adopts a new status and its end together, never
// the old status with the new end; fails_when=the tab acts on the first of
// the two storage writes and reports a pairing nobody chose (Forever Do not
// disturb with Away's hour); why_new=found by review;
// seam=captured storage listener and timeouts
test("another tab adopts a new status and its end together", async () => {
  const storage = new Map([["huddlecafe.presence", "dnd"]]);
  const sent = [];
  const tab = makeProvider({
    getVisiblePresence: async () => ok({ statuses: {}, lines: {} }),
    reportPresence: async (status, autoAway, until) => { sent.push([status, until ?? null]); return ok(null); },
    storage,
  });
  await settle();
  sent.length = 0;
  // The other tab writes the end first, then the status.
  const until = Date.now() + 60 * 60_000;
  storage.set("huddlecafe.presence.until", String(until));
  tab.fire("storage", { key: "huddlecafe.presence.until", newValue: String(until) });
  await settle();
  assert.deepEqual(sent, [], "nothing is reported from half a change");
  storage.set("huddlecafe.presence", "idle");
  tab.fire("storage", { key: "huddlecafe.presence", newValue: "idle" });
  tab.runTimeouts();
  await settle();
  assert.deepEqual(sent, [["idle", until]], "one report, of the pair that was chosen");
});
