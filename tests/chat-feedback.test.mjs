import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

/** Load a dependency-free TypeScript module, following this repo's harness. */
function loadModule(relativePath, globals = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), outputText)(
    require, sourceModule, sourceModule.exports, ...Object.values(globals),
  );
  return sourceModule.exports;
}

/**
 * Enough Web Audio to let the module decide it can sound. `playChatSound`
 * reports whether a cue actually played, so a test that wants to exercise the
 * rules has to give it something to play through.
 */
function audio() {
  const played = [];
  const node = () => ({ connect() {}, start() {}, stop() {},
    frequency: { setValueAtTime() {} },
    gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } });
  class FakeAudioContext {
    state = "running";
    currentTime = 0;
    destination = {};
    createOscillator() { played.push("osc"); return node(); }
    createGain() { return node(); }
    resume() {}
  }
  const store = new Map();
  return { played, globals: {
    AudioContext: FakeAudioContext,
    window: {
      AudioContext: FakeAudioContext,
      addEventListener() {},
      localStorage: {
        getItem: (key) => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => { store.set(key, String(value)); },
      },
    },
  } };
}

// Value: protects=typing signals expire on their own, never show the typist their
// own dots, and name people in a way that survives a crowded room;
// fails_when=a stale signal keeps the dots up, a scope leaks between threads, or
// the sentence lists everyone; why_new=the store is new and has no server test;
// seam=none; no_claim=transport, polling cadence or DOM
test("typing signals expire, exclude the typist and are summarised", () => {
  const typing = loadModule("src/lib/typing.ts");
  const key = typing.typingKey("dm", "thread-1");
  const other = typing.typingKey("dm", "thread-2");
  const now = 1_000_000;

  typing.resetTyping();
  typing.noteTyping(key, { id: "a", name: "Alex" }, true, now);
  typing.noteTyping(key, { id: "b", name: "Bea" }, true, now);
  typing.noteTyping(other, { id: "c", name: "Cass" }, true, now);

  assert.deepEqual(typing.activeTypists(key, "a", now + 100), [{ id: "b", name: "Bea" }]);
  assert.deepEqual(typing.activeTypists(key, "z", now + 100).map((p) => p.name), ["Alex", "Bea"]);
  assert.deepEqual(typing.activeTypists(other, "a", now + 100).map((p) => p.name), ["Cass"]);

  // Stopping is immediate; everything else ages out on its own.
  typing.noteTyping(key, { id: "b", name: "Bea" }, false, now);
  assert.deepEqual(typing.activeTypists(key, "z", now + 100).map((p) => p.name), ["Alex"]);
  assert.deepEqual(typing.activeTypists(key, "z", now + typing.TYPING_TTL_MS + 1), []);

  // A refresh inside the window keeps the signal alive.
  typing.noteTyping(key, { id: "a", name: "Alex" }, true, now);
  typing.noteTyping(key, { id: "a", name: "Alex" }, true, now + 3_000);
  assert.deepEqual(typing.activeTypists(key, "z", now + 7_000).map((p) => p.name), ["Alex"]);

  const people = (count) => Array.from({ length: count }, (_, i) => ({ id: `${i}`, name: `P${i}` }));
  assert.equal(typing.typingMessage([]), "");
  assert.equal(typing.typingMessage(people(1)), "P0 is typing…");
  assert.equal(typing.typingMessage(people(2)), "P0 and P1 are typing…");
  assert.equal(typing.typingMessage(people(3)), "P0, P1 and 1 other are typing…");
  assert.equal(typing.typingMessage(people(9)), "P0, P1 and 7 others are typing…");
});

// Value: protects=the shared typing feed only reports scopes the caller may see,
// and reports every live one so the room list and recents can show the dots;
// fails_when=a scope leaks across workspaces or conversations, the asker sees
// their own typing, or a live scope is dropped from the feed;
// why_new=the feed is new and replaced the per-thread read; seam=none;
// no_claim=the server actions' database filtering (covered by their own harness)
test("the typing feed reports every live scope once, keyed for the caller to filter", () => {
  const typing = loadModule("src/lib/typing.ts");
  const now = 2_000_000;
  typing.resetTyping();

  typing.noteTyping(typing.typingKey("dm", "thread-1"), { id: "a", name: "Alex" }, true, now);
  typing.noteTyping(typing.typingKey("office", "room-1"), { id: "b", name: "Bea" }, true, now);
  typing.noteTyping(typing.typingKey("office", "room-1"), { id: "a", name: "Alex" }, true, now);
  typing.noteTyping(typing.typingKey("dm", "thread-2"), { id: "c", name: "Cass" }, true, now - typing.TYPING_TTL_MS - 1);

  const live = typing.typingScopes(now + 100);
  assert.deepEqual([...live.keys()].sort(), ["dm:thread-1", "office:room-1"], "expired scopes are gone");
  assert.deepEqual(live.get("office:room-1").map((p) => p.name), ["Alex", "Bea"], "named, in a stable order");
  assert.deepEqual(live.get("dm:thread-1").map((p) => p.id), ["a"]);

  // A read is a snapshot: mutating it must not reach back into the store.
  live.get("dm:thread-1").push({ id: "zzz", name: "Nobody" });
  assert.deepEqual(typing.typingScopes(now + 100).get("dm:thread-1").map((p) => p.id), ["a"]);

  // The store does not grow without bound once everyone has stopped.
  typing.noteTyping(typing.typingKey("dm", "thread-3"), { id: "d", name: "Dee" }, true, now + typing.TYPING_TTL_MS * 3);
  assert.deepEqual([...typing.typingScopes(now + typing.TYPING_TTL_MS * 3).keys()], ["dm:thread-3"]);
});

// Value: protects=chat only makes a sound when it should: muted is silent, Do not
// disturb silences arrivals but not your own send, and a burst is one cue;
// fails_when=a muted or DND user hears arrivals, or a catch-up page plays a
// volley; why_new=the rules are new; seam=none;
// no_claim=Web Audio output or autoplay policy (no AudioContext in node)
test("chat sounds respect mute, do not disturb and the one-per-burst rule", () => {
  const speaker = audio();
  const sounds = loadModule("src/lib/audio/chat-sounds.ts", speaker.globals);

  sounds.resetChatSoundThrottle();
  assert.equal(sounds.playChatSound("receive"), true, "a plain arrival plays");
  assert.equal(sounds.playChatSound("receive"), false, "a second arrival inside the window is one cue");

  sounds.resetChatSoundThrottle();
  sounds.setChatSoundsDoNotDisturb(true);
  assert.equal(sounds.playChatSound("notify"), false, "do not disturb silences arrivals");
  assert.equal(sounds.playChatSound("receive"), false);
  assert.equal(sounds.playChatSound("send"), true, "your own send is feedback, not an interruption");

  sounds.setChatSoundsDoNotDisturb(false);
  sounds.resetChatSoundThrottle();
  sounds.setChatSoundsMuted(true);
  assert.equal(sounds.chatSoundsMuted(), true);
  for (const sound of ["send", "receive", "notify"]) {
    assert.equal(sounds.playChatSound(sound), false, `${sound} is silent while muted`);
  }

  sounds.setChatSoundsMuted(false);
  sounds.resetChatSoundThrottle();
  assert.equal(sounds.playChatSound("notify"), true);
  assert.ok(speaker.played.length > 0, "a played cue reached the audio context");

  // A knock is three taps, distinct from a message cue. The person inside
  // hears it as an arrival (Do not disturb silences it); the knocker hears
  // their own knock as feedback, like their own send.
  sounds.setChatSoundsMuted(false);
  sounds.resetChatSoundThrottle();
  const beforeKnock = speaker.played.length;
  assert.equal(sounds.playChatSound("knock"), true, "a knock at the door plays for the person inside");
  assert.ok(speaker.played.length - beforeKnock >= 3, "a knock is three taps, not a message chime");
  sounds.setChatSoundsDoNotDisturb(true);
  sounds.resetChatSoundThrottle();
  assert.equal(sounds.playChatSound("knock"), false, "do not disturb silences a knock for the person inside");
  assert.equal(sounds.playChatSound("knock", { self: true }), true, "your own knock is feedback, not an interruption");
  sounds.setChatSoundsDoNotDisturb(false);

  // A cue that cannot sound must not spend the window the next one needs.
  const silent = loadModule("src/lib/audio/chat-sounds.ts");
  silent.resetChatSoundThrottle();
  assert.equal(silent.playChatSound("receive"), false, "no audio context means nothing played");
  assert.equal(silent.playChatSound("receive"), false, "and the throttle was not spent on silence");
});

/**
 * Just enough of a document for UnreadTitle: `<title>` elements in the head,
 * `document.title` reading and writing the first of them (and creating one in
 * the head when there is none, as a browser does), and MutationObservers the
 * test fires by hand for a head or a title that changed.
 */
function titleDocument() {
  const head = { tag: "HEAD" };
  const titles = [];
  const observers = [];
  const document = {
    head,
    documentElement: {},
    get title() { return titles[0]?.text ?? ""; },
    set title(value) {
      if (!titles.length) titles.push({ tag: "TITLE", text: "" });
      titles[0].text = value;
    },
    querySelector: (selector) => (selector === "title" ? titles[0] ?? null : null),
    querySelectorAll: () => [],
    createElement: () => ({ getContext: () => null }),
  };
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.target = null; }
    observe(target) { this.target = target; observers.push(this); }
    disconnect() { const at = observers.indexOf(this); if (at >= 0) observers.splice(at, 1); }
  }
  /** Fire the observers that would hear about a change to `node`. */
  const mutated = (node) => {
    for (const observer of [...observers]) {
      if (observer.target === node || observer.target === head) observer.callback([]);
    }
  };
  return { document, titles, head, mutated, MutationObserver: FakeMutationObserver };
}

// Value: protects=the tab title carries the unread count even when Next
// streams the route's <title> in after the count is known; fails_when=the
// count lands first and is written into a <title> of the component's own
// making, then Next puts its title ahead of it (the browser shows the first,
// so the tab reads with no count) and nothing re-applies the count until it
// next changes; why_new=seen in the running app once room chat stopped
// counting and the DM count settled before the metadata arrived; seam=a fake
// head and MutationObserver; no_claim=the favicon badge (canvas)
test("the tab title gets the unread count when the page title arrives after it", () => {
  const dom = titleDocument();
  const filename = path.resolve("src/components/chat/unread-title.tsx");
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  const sourceModule = { exports: {} };
  const react = { useEffect: (fn) => { fn(); }, useRef: (initial) => ({ current: initial }), useState: (initial) => [initial, () => {}] };
  // The app badge is not under test here (see the icon badge test below).
  const quietBadge = { createSharedBadge: () => ({ set() {}, close() {} }) };
  const window = { addEventListener() {}, removeEventListener() {} };
  new Function("require", "module", "exports", "document", "MutationObserver", "window", outputText)(
    (name) => (name === "react" ? react : name === "@/lib/app-badge" ? quietBadge : createRequire(filename)(name)),
    sourceModule, sourceModule.exports, dom.document, dom.MutationObserver, window,
  );
  const { UnreadTitle: Title } = sourceModule.exports;
  Title({ count: 2 });
  assert.equal(dom.titles.length, 0, "no <title> of its own while the route's is still on its way");

  // Next streams the route's title in, ahead of anything already in the head.
  dom.titles.unshift({ tag: "TITLE", text: "Huddle Cafe" });
  dom.mutated(dom.head);
  assert.equal(dom.document.title, "(2) Huddle Cafe", "the title the tab shows carries the count");
  assert.equal(dom.titles.length, 1, "and it is the only title, so no stale copy can surface later");
});

// Value: protects=an installed app's icon (Dock, Home Screen) carries the same count as
// the tab title, and drops it once everything is read; fails_when=the badge is never
// set, outlives the unread count, or a browser without app badges throws;
// why_new=installed apps showed nothing on their icon (helpdesk-1975); seam=a fake
// navigator; no_claim=how each OS draws the badge, or iOS's notification permission
test("the installed app's icon badge follows the unread count", async () => {
  const filename = path.resolve("src/components/chat/unread-title.tsx");
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  const load = (navigator) => {
    const dom = titleDocument();
    const sourceModule = { exports: {} };
    // Hooks by call order, as React keeps them: an effect runs again only when its deps change.
    const slots = [];
    let cursor = 0;
    const react = {
      useEffect(fn, deps) {
        const index = cursor++;
        const slot = slots[index];
        if (slot && deps && slot.deps && deps.every((dep, i) => Object.is(dep, slot.deps[i]))) return;
        slot?.undo?.();
        const undo = fn();
        slots[index] = { deps, undo: typeof undo === "function" ? undo : null };
      },
      useRef(initial) { const index = cursor++; return (slots[index] ??= { current: initial }); },
      useState: (initial) => { cursor++; return [initial, () => {}]; },
    };
    const listeners = {};
    const window = {
      addEventListener(type, fn) { listeners[type] = fn; },
      removeEventListener(type) { delete listeners[type]; },
      setInterval: () => 1,
      clearInterval() {},
    };
    // One window, alone: a channel nobody else is listening on. Like a real
    // one, it throws once closed.
    class BroadcastChannel {
      onmessage = null;
      closed = false;
      postMessage() { if (this.closed) throw new Error("InvalidStateError"); }
      close() { this.closed = true; }
    }
    const loaded = new Function("require", "module", "exports", "document", "MutationObserver", "navigator", "window", "BroadcastChannel", outputText);
    loaded(
      (name) => {
        if (name === "react") return react;
        if (name === "@/lib/app-badge") return createRequire(filename)("../../lib/app-badge.ts");
        return createRequire(filename)(name);
      },
      sourceModule, sourceModule.exports, dom.document, dom.MutationObserver, navigator, window, BroadcastChannel,
    );
    return {
      fire: (type, event = {}) => listeners[type]?.(event),
      Title: (props) => { cursor = 0; return sourceModule.exports.UnreadTitle(props); },
      unmount: () => { for (const slot of slots.splice(0)) slot?.undo?.(); },
    };
  };
  const calls = [];
  const badging = {
    setAppBadge: async (count) => { calls.push(["set", count]); },
    clearAppBadge: async () => { calls.push(["clear"]); },
  };
  const { Title, unmount, fire } = load(badging);
  Title({ count: 3 });
  assert.deepEqual(calls.at(-1), ["set", 3], "three things waiting show as 3 on the app icon");
  Title({ count: 0 });
  assert.deepEqual(calls.at(-1), ["clear"], "nothing waiting, no badge");
  Title({ count: 120 });
  assert.deepEqual(calls.at(-1), ["set", 120]);
  // Kept for Back: the page hides (its channel closes) and comes back without a remount.
  fire("pagehide");
  fire("pageshow", { persisted: true });
  assert.deepEqual(calls.at(-1), ["set", 120], "back from Back, the badge shows the count again");
  assert.doesNotThrow(() => Title({ count: 7 }), "a count change after Back does not hit the closed channel");
  assert.deepEqual(calls.at(-1), ["set", 7]);
  unmount();
  assert.deepEqual(calls.at(-1), ["clear"], "signing out (the chat shell going away) clears the badge");

  // A browser without app badges, or one that refuses (not installed, no permission).
  const plain = load({});
  assert.doesNotThrow(() => plain.Title({ count: 2 }));
  const refusing = load({ setAppBadge: () => Promise.reject(new Error("NotAllowedError")), clearAppBadge: () => Promise.reject(new Error("no")) });
  refusing.Title({ count: 2 });
  await new Promise((resolve) => setTimeout(resolve, 0)); // an unhandled rejection would fail the run
});

// Value: protects=a knock (or any chat cue) is heard by someone who has not clicked
// since the page loaded the audio context; fails_when=the cue context is created
// or woken outside a click or key press (a timer, a poll) and stays suspended, so
// every knock is silent; why_new=nothing resumed the cue context on a gesture;
// seam=window listeners and a fake autoplay policy;
// no_claim=real browser autoplay rules (checked by hand in Chrome)
test("the first click or key press unlocks chat sounds, so a later knock is heard", () => {
  const played = [];
  const listeners = new Map();
  const removed = [];
  let inGesture = false;
  const node = () => ({ connect() {}, start() {}, stop() {},
    frequency: { setValueAtTime() {} },
    gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } });
  // Autoplay policy: a context starts suspended, and only a resume() made
  // inside a user gesture wakes it.
  class SuspendedAudioContext {
    state = "suspended";
    currentTime = 0;
    destination = {};
    createOscillator() { played.push("osc"); return node(); }
    createGain() { return node(); }
    resume() { if (inGesture) this.state = "running"; return Promise.resolve(); }
  }
  const window = {
    AudioContext: SuspendedAudioContext,
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type) { removed.push(type); listeners.delete(type); },
    localStorage: { getItem: () => null, setItem() {} },
  };
  const sounds = loadModule("src/lib/audio/chat-sounds.ts", { AudioContext: SuspendedAudioContext, window });

  sounds.primeChatSounds();
  sounds.resetChatSoundThrottle();
  assert.equal(sounds.playChatSound("knock"), false, "nothing can sound before the page has been touched");

  for (const type of ["pointerdown", "keydown"]) assert.ok(listeners.has(type), `waits for a ${type}`);
  inGesture = true;
  listeners.get("pointerdown")();
  inGesture = false;

  sounds.resetChatSoundThrottle();
  assert.equal(sounds.playChatSound("knock"), true, "a knock after the first click is heard");
  assert.ok(played.length >= 3, "the knock's three taps reached the audio context");
  assert.ok(removed.includes("pointerdown") && removed.includes("keydown"), "the unlock listeners go once audio runs");
});

// Value: protects=a knock is noticed on a laptop or phone speaker;
// fails_when=the knock goes back to quiet tones under ~250 Hz (which small
// speakers barely play), loses its second round for the person inside, or the
// knocker's own feedback gets as loud as the arrival; why_new=helpdesk-1990
// (knocks missed because they were not loud enough); seam=Web Audio fake that
// records each note; no_claim=perceived loudness on real hardware
test("a knock is loud, in the range small speakers play, and repeats for the person inside", () => {
  function recorder() {
    const notes = [];
    class RecordingAudioContext {
      state = "running";
      currentTime = 0;
      destination = {};
      createOscillator() {
        const note = { frequency: 0, wave: "sine", start: 0, end: 0, peak: 0 };
        notes.push(note);
        return {
          connect() {},
          stop(at) { note.end = at; },
          set type(value) { note.wave = value; },
          frequency: { setValueAtTime(value) { note.frequency = value; } },
          start(at) { note.start = at; },
          _note: note,
        };
      }
      createGain() {
        let target = null;
        return {
          connect() {},
          gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {},
            linearRampToValueAtTime(value) { if (target) target.peak = Math.max(target.peak, value); } },
          set _for(note) { target = note; },
        };
      }
      resume() {}
    }
    // Pair each gain with the oscillator made just before it.
    const Base = RecordingAudioContext;
    class Paired extends Base {
      createGain() { const g = super.createGain(); g._for = notes[notes.length - 1]; return g; }
    }
    const store = new Map();
    return { notes, globals: {
      AudioContext: Paired,
      window: { AudioContext: Paired, addEventListener() {},
        localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); } } },
    } };
  }

  const inside = recorder();
  const sounds = loadModule("src/lib/audio/chat-sounds.ts", inside.globals);
  assert.equal(sounds.playChatSound("knock"), true);
  const body = inside.notes.filter((n) => n.frequency < 1000);
  assert.ok(body.length >= 6, "the person inside hears two rounds of three taps");
  assert.ok(body.every((n) => n.frequency >= 250), "every tap is pitched where laptop and phone speakers still play");
  assert.ok(body.every((n) => n.wave !== "sine"), "the taps carry overtones, not a bare sine");
  assert.ok(Math.max(...body.map((n) => n.peak)) >= 0.4, "the knock is far louder than the old 0.14");
  const rounds = new Set(body.map((n) => (n.start < 0.5 ? 1 : 2)));
  assert.equal(rounds.size, 2, "the second round starts after a pause");
  assert.ok(inside.notes.every((n) => n.end > n.start), "every note is stopped after it starts");
  assert.ok(Math.max(...inside.notes.map((n) => n.end)) < 1.5, "the whole knock, last note included, ends inside the gap between cues");
  const message = recorder();
  const quiet = loadModule("src/lib/audio/chat-sounds.ts", message.globals);
  assert.equal(quiet.playChatSound("notify"), true);
  assert.ok(Math.max(...message.notes.map((n) => n.peak)) < Math.max(...body.map((n) => n.peak)),
    "a knock is louder than a message cue");

  const knocker = recorder();
  const own = loadModule("src/lib/audio/chat-sounds.ts", knocker.globals);
  assert.equal(own.playChatSound("knock", { self: true }), true);
  const ownBody = knocker.notes.filter((n) => n.frequency < 1000);
  assert.equal(ownBody.length, 3, "the knocker hears one round as feedback");
  assert.ok(Math.max(...ownBody.map((n) => n.peak)) < Math.max(...body.map((n) => n.peak)),
    "the knocker's feedback is quieter than the knock inside");
});
