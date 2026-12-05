import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

function mountShortcuts(t) {
  const filename = path.resolve("src/components/office/keyboard-shortcuts.tsx");
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const document={documentElement:{dataset:{}}};
  const listeners = new Set();
  const cleanups = [];
  const window = {
    addEventListener: (type, listener) => { if (type === "keydown") listeners.add(listener); },
    removeEventListener: (type, listener) => { if (type === "keydown") listeners.delete(listener); },
  };
  class HTMLElement {}
  class HTMLInputElement extends HTMLElement {}
  class HTMLTextAreaElement extends HTMLElement {}
  class HTMLSelectElement extends HTMLElement {}
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", "window", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "document", outputText)(
    (name) => name === "react" ? { useEffect: (effect) => cleanups.push(effect()) } : require(name),
    sourceModule, sourceModule.exports, window, HTMLElement, HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement, document,
  );
  const calls = { mic: 0, video: 0, hand: 0, leave: 0 };
  sourceModule.exports.useKeyboardShortcuts({
    onToggleMic: () => { calls.mic++; },
    onToggleVideo: () => { calls.video++; },
    onToggleHand: () => { calls.hand++; },
    onLeave: () => { calls.leave++; },
  });
  t.after(() => cleanups.forEach((cleanup) => cleanup?.()));
  return {
    calls, document,
    targets: [new HTMLInputElement(), new HTMLTextAreaElement(), new HTMLSelectElement(), Object.assign(new HTMLElement(), { isContentEditable: true })],
    press(key, options = {}) {
      const event = { key, target: new HTMLElement(), defaultPrevented: false, isComposing: false,
        metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...options,
        preventDefault() { this.defaultPrevented = true; } };
      for (const listener of listeners) listener(event);
      return event;
    },
  };
}

// Value: protects=system paste and modified commands cannot enable media or leave a call;
// fails_when=the installed room handler matches only event.key;
// why_new=room controls newly install this event hook; seam=none;
// no_claim=native operating-system shortcut behavior.
test("modified room shortcuts preserve the command without changing media", (t) => {
  const room = mountShortcuts(t);
  for (const modifier of ["metaKey", "ctrlKey", "altKey"]) {
    for (const key of ["v", "m", "h", "Escape"]) {
      for (const shiftKey of [false, true]) {
        const event = room.press(key, { [modifier]: true, shiftKey });
        assert.deepEqual(room.calls, { mic: 0, video: 0, hand: 0, leave: 0 }, `${modifier}+${key} must not control the room`);
        assert.equal(event.defaultPrevented, false, "the browser or operating system keeps its command");
      }
    }
  }
});

test("unmodified room shortcuts still toggle media and leave", (t) => {
  const room = mountShortcuts(t);
  for (const [key, options] of [["m", {}], ["M", { shiftKey: true }], ["v", {}], ["V", { shiftKey: true }],
    ["h", {}], ["H", { shiftKey: true }], ["Escape", {}]]) {
    assert.equal(room.press(key, options).defaultPrevented, true);
  }
  assert.deepEqual(room.calls, { mic: 2, video: 2, hand: 2, leave: 1 });
});

// Value: protects=held keys have one media effect while typing and composition stay isolated;
// fails_when=repeat keydown events toggle media again; why_new=modifier cases omit held-key repeats;
// seam=none; no_claim=native keyboard cadence (actual handler with synthetic events)
test("typing, composition, repeated and already-handled keys leave media unchanged", (t) => {
  const room = mountShortcuts(t);
  for (const target of room.targets) room.press("v", { target });
  room.press("m", { isComposing: true });
  room.press("Escape", { defaultPrevented: true });
  for (const key of ["m", "v", "h", "Escape"]) room.press(key, { repeat: true });
  assert.deepEqual(room.calls, { mic: 0, video: 0, hand: 0, leave: 0 });
});


test("Escape belongs to an open navigation drawer, not the leave-call shortcut", t => {
 const room=mountShortcuts(t);room.document.documentElement.dataset.navOpen="true";
 assert.equal(room.press("Escape").defaultPrevented,false);assert.equal(room.calls.leave,0);
 room.document.documentElement.dataset.navOpen="false";room.press("Escape");assert.equal(room.calls.leave,1);
});
