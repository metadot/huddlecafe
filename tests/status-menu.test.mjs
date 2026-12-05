import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import ts from "typescript";

// Client components are called as functions with stubbed hooks, and the
// element tree they return is walked (as in tests/workspace-users.test.mjs).
function loadComponent(relativePath, dependencies) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement(tree)) return [];
  return [tree, ...nodes(tree.props.children)];
}
function textOf(tree) {
  if (Array.isArray(tree)) return tree.flatMap(textOf).join("");
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (!React.isValidElement(tree)) return "";
  return textOf(tree.props.children);
}
const element = (tag) => function TestElement({ children, ...props }) { return React.createElement(tag, props, children); };

const pollGate = loadComponent("src/lib/poll-gate.ts", {});
const presenceLib = loadComponent("src/lib/presence.ts", { "./poll-gate": pollGate });
const statusLineLib = loadComponent("src/lib/status-line.ts", {});
const ok = (data) => ({ success: true, data });

/** A react whose useState keeps its slots across renders, so a handler's set shows next render. */
function statefulReact(rerender, { server = false } = {}) {
  const slots = [];
  let cursor = 0;
  return {
    react: {
      ...React,
      useSyncExternalStore: (_subscribe, get, getServer) => (server ? getServer() : get()),
      useState: (initial) => {
        const i = cursor++;
        if (slots.length <= i) slots[i] = typeof initial === "function" ? initial() : initial;
        return [slots[i], (next) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; rerender(); }];
      },
      useId: () => "id",
    },
    reset: () => { cursor = 0; },
  };
}

function menu({ preference = "online", preferenceUntil = null, status = "online", line = null, server = false } = {}) {
  const calls = { preference: [], line: [] };
  let lineFailure = null;
  let tree = null;
  let render = () => {};
  const state = statefulReact(() => render(), { server });
  const presence = {
    preference, preferenceUntil,
    statusOf: () => status,
    lineOf: (id) => (id === "me" ? line : null),
    setPreference: (...args) => calls.preference.push(args),
    setStatusLine: async (value) => {
      calls.line.push(value);
      if (lineFailure) { const error = lineFailure; lineFailure = null; return { success: false, error }; }
      return ok(value);
    },
  };
  const DialogStub = function StatusLineDialog() { return null; };
  const { StatusMenu } = loadComponent("src/components/presence/status-menu.tsx", {
    react: state.react,
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/components/ui/dropdown-menu": Object.fromEntries(["DropdownMenu", "DropdownMenuContent", "DropdownMenuItem",
      "DropdownMenuLabel", "DropdownMenuSeparator", "DropdownMenuSub", "DropdownMenuSubContent", "DropdownMenuSubTrigger",
      "DropdownMenuTrigger"].map((name) => [name, Object.assign(element("div"), { displayName: name })])),
    "./presence-avatar": { PresenceAvatar: () => null },
    "./presence-provider": { usePresence: () => presence },
    "./status-line-dialog": { StatusLineDialog: DialogStub },
    "@/lib/presence": presenceLib,
    "@/lib/utils": { cn: (...parts) => parts.filter(Boolean).join(" ") },
  });
  render = () => { state.reset(); tree = StatusMenu({ userId: "me", userName: "Me", userAvatarUrl: null }); };
  render();
  const all = () => nodes(tree);
  const byText = (words) => all().find((node) => typeof node.props.onSelect === "function" && textOf(node).includes(words));
  return { calls, tree: () => tree, all, byText, dialog: () => all().find((node) => node.type === DialogStub),
    failNextLine: (error) => { lineFailure = error; } };
}

// Value: protects=Away, Do not disturb and Invisible are each chosen for 15
// minutes to 3 days or forever, and Online is one click; fails_when=a
// duration is not offered, picks the wrong status or length, or Online grows
// a submenu; why_new=timed statuses are new; seam=stubbed presence and menu
// primitives; no_claim=Radix submenu keyboard behaviour
test("the status menu offers each status for a time, and Online in one click", () => {
  const m = menu();
  m.byText("Online").props.onSelect();
  assert.deepEqual(m.calls.preference, [["online"]]);

  const submenus = m.all().filter((node) => node.type.displayName === "DropdownMenuSub");
  assert.equal(submenus.length, 3, "Away, Do not disturb and Invisible each have durations");
  const dnd = submenus.find((sub) => textOf(sub).includes("Do not disturb"));
  const items = nodes(dnd).filter((node) => typeof node.props.onSelect === "function");
  assert.deepEqual(items.map((item) => textOf(item)), presenceLib.STATUS_DURATIONS.map((d) => d.label));
  items.find((item) => textOf(item) === "For 1 hour").props.onSelect();
  items.find((item) => textOf(item) === "Forever").props.onSelect();
  assert.deepEqual(m.calls.preference.slice(1), [["dnd", 60 * 60_000], ["dnd", null]]);
});

// Value: protects=the bar under your name says what others see: your status
// line when you have one, otherwise the status and when a timed one ends;
// fails_when=a timed status hides its end, or the line is not shown in your
// own bar; why_new=both are new; seam=stubbed presence; no_claim=truncation
test("your bar shows your status line, or the status and when it ends", () => {
  const until = Date.now() + 2 * 60 * 60_000;
  const timed = menu({ preference: "dnd", preferenceUntil: until, status: "dnd" });
  const trigger = timed.all().find((node) => node.type === "button");
  assert.match(textOf(trigger), /Do not disturb · until /);

  const lined = menu({ line: { text: "At lunch", emoji: "🍔" } });
  assert.match(textOf(lined.all().find((node) => node.type === "button")), /🍔 At lunch/);
  assert.match(lined.all().find((node) => node.type === "button").props["aria-label"], /At lunch/,
    "a screen reader hears the line too");
});

// Value: protects=the line is set from the menu through its dialog and
// cleared in one step; fails_when=the menu item opens nothing, or Clear does
// not reach the server; why_new=status lines are new; seam=stubbed dialog
test("the menu opens the status line dialog, and clears a line in one step", async () => {
  const m = menu({ line: { text: "At lunch", emoji: null } });
  assert.equal(m.dialog().props.open, false);
  m.byText("At lunch").props.onSelect();
  assert.equal(m.dialog().props.open, true, "editing opens the dialog");
  m.byText("Clear status line").props.onSelect();
  await new Promise(setImmediate);
  assert.deepEqual(m.calls.line, [null]);
});

function dialog({ current = null, save = async (line) => ok(line) } = {}) {
  const saved = [];
  const opened = [];
  let tree = null;
  let render = () => {};
  const state = statefulReact(() => render());
  const { StatusLineDialog } = loadComponent("src/components/presence/status-line-dialog.tsx", {
    react: state.react,
    "@/components/ui/dialog": {
      Dialog: element("section"), DialogContent: element("div"), DialogDescription: element("p"),
      DialogFooter: element("div"), DialogHeader: element("div"), DialogTitle: element("h2"),
    },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/input": { Input: element("input") },
    "@/components/chat/emoji-picker": { EmojiPicker: function EmojiPicker() { return null; } },
    "@/lib/status-line": statusLineLib,
    "@/lib/utils": { cn: (...parts) => parts.filter(Boolean).join(" ") },
  });
  render = () => {
    state.reset();
    tree = StatusLineDialog({
      open: true, current,
      onOpenChange: (value) => opened.push(value),
      onSave: async (line) => { saved.push(line); return save(line); },
    });
  };
  render();
  const all = () => nodes(tree);
  return {
    saved, opened, all,
    type: (value) => { all().find((node) => node.props["aria-label"] === "Status line").props.onChange({ target: { value } }); },
    pickEmoji: (char) => { all().find((node) => node.type.name === "EmojiPicker").props.onInsertEmoji(char); },
    clearAfter: (key) => { all().find((node) => node.type === "input" && node.props.value === key).props.onChange(); },
    submit: () => all().find((node) => node.type === "form").props.onSubmit({ preventDefault() {} }),
    button: (words) => all().find((node) => typeof node.props.onClick === "function"
      && (textOf(node).trim() === words || node.props["aria-label"] === words)),
  };
}

// Value: protects=Save sends the words, the emoji and when "Clear after"
// ends, and closes only once the server took it; fails_when=the emoji or the
// expiry is dropped, Today is sent as a duration, or the dialog closes on a
// refused line; why_new=status lines are new; seam=stubbed UI primitives and
// emoji picker; no_claim=the picker's own search
test("the dialog saves the line with its emoji and when it clears", async () => {
  const d = dialog();
  d.type("At lunch");
  d.pickEmoji("🍔");
  d.clearAfter("1h");
  const before = Date.now();
  await d.submit();
  assert.equal(d.saved.length, 1);
  assert.equal(d.saved[0].text, "At lunch");
  assert.equal(d.saved[0].emoji, "🍔");
  assert.ok(d.saved[0].expiresAt >= before + 60 * 60_000 && d.saved[0].expiresAt <= Date.now() + 60 * 60_000);
  assert.deepEqual(d.opened, [false], "closes after the server took it");

  const refused = dialog({ save: async () => ({ success: false, error: "Keep it under 100 characters." }) });
  refused.type("x".repeat(120));
  await refused.submit();
  assert.deepEqual(refused.opened, [], "stays open on a refused line");
  assert.ok(refused.all().some((node) => node.props.role === "alert" && textOf(node).includes("under 100")));
});

// Value: protects=an existing line can be cleared from the dialog, and the
// dialog starts from it; fails_when=the dialog opens empty over a line you
// have, or Clear saves an empty line instead of clearing; why_new=new; seam=as above
test("the dialog starts from your line and can clear it", async () => {
  const d = dialog({ current: { text: "Heads down", emoji: "🎧" } });
  assert.equal(d.all().find((node) => node.props["aria-label"] === "Status line").props.value, "Heads down");
  await d.button("Clear").props.onClick();
  assert.deepEqual(d.saved, [null]);
  assert.deepEqual(d.opened, [false]);
});

// Value: protects=editing a line that clears at a set time keeps that time
// unless you pick another; fails_when=the dialog starts at "Don't clear" and
// a typo fix turns a 30-minute line into a permanent one; why_new=found by
// review; seam=stubbed UI primitives; no_claim=the
// server's own expiry check (status.test.mjs)
test("editing a line keeps when it clears unless you change it", async () => {
  const ends = Date.now() + 20 * 60_000;
  const d = dialog({ current: { text: "At the doctor", emoji: null, expiresAt: ends } });
  const keep = d.all().find((node) => node.props.value === "keep");
  assert.ok(keep, "the current end is offered");
  assert.equal(keep.props.checked, true, "and chosen to begin with");
  d.type("At the dentist");
  await d.submit();
  assert.equal(d.saved[0].expiresAt, ends, "the line still clears when it was going to");

  const never = dialog({ current: { text: "Heads down", emoji: null, expiresAt: null } });
  assert.equal(never.all().some((node) => node.props.value === "keep"), false, "nothing to keep for a line with no end");
});

// Value: protects=a line whose end passes while you edit it can still be
// saved: the dialog says the time has passed and stops offering it, instead
// of sending a past end the server refuses on every Save; fails_when=the
// stale "Until" stays chosen and Save fails until you notice and pick
// another; why_new=found by review; seam=stubbed UI
// primitives and a moved clock
test("a kept end that passes while you edit is dropped, not sent", async () => {
  const real = Date.now;
  const start = real();
  try {
    const d = dialog({ current: { text: "At the doctor", emoji: null, expiresAt: start + 60_000 } });
    d.type("At the dentist");
    Date.now = () => start + 2 * 60_000;
    await d.submit();
    assert.deepEqual(d.saved, [], "a past end is never sent");
    assert.ok(d.all().some((node) => node.props.role === "alert" && textOf(node).includes("passed")), "it says why");
    assert.equal(d.all().some((node) => node.props.value === "keep"), false, "the passed time is no longer offered");
    assert.equal(d.all().find((node) => node.props.value === "never").props.checked, true);
    await d.submit();
    assert.deepEqual(d.saved, [{ text: "At the dentist", emoji: null, expiresAt: null }], "the next Save goes through");
  } finally {
    Date.now = real;
  }
});

// Value: protects=a failed clear from the menu is not silent: the dialog
// opens with the reason and its own Clear to retry; fails_when=the menu
// closes as if the line were gone while everyone still sees it; why_new=found
// by review; seam=stubbed presence
test("a clear that fails from the menu says so", async () => {
  const m = menu({ line: { text: "At lunch", emoji: null } });
  m.failNextLine("Your session expired. Sign in again.");
  m.byText("Clear status line").props.onSelect();
  await new Promise(setImmediate);
  assert.equal(m.dialog().props.open, true, "the dialog opens");
  assert.equal(m.dialog().props.initialError, "Your session expired. Sign in again.");
});

// Value: protects=the server render and the first client render of your bar
// agree, so a timed status does not break hydration on every load; fails_when=
// the end, read from this browser's storage, is part of the first render (the
// server cannot know it) and React throws the hydrated tree away; why_new=
// found by review; seam=useSyncExternalStore's server
// snapshot; no_claim=React's own hydration check
test("a timed status's end is not part of the server render", () => {
  const until = Date.now() + 60 * 60_000;
  const server = menu({ preference: "dnd", preferenceUntil: until, status: "offline", server: true });
  const trigger = server.all().find((node) => node.type === "button");
  assert.doesNotMatch(textOf(trigger), /until/, "the server cannot know when it ends");
  assert.doesNotMatch(trigger.props["aria-label"], /until/);
});

// Value: protects=a line's emoji can be taken off without retyping the line;
// fails_when=the only ways out are another emoji or clearing everything;
// why_new=found by review; seam=stubbed UI primitives
test("the dialog can take the emoji off a line", async () => {
  const d = dialog({ current: { text: "At lunch", emoji: "🍔", expiresAt: null } });
  d.button("Remove the emoji").props.onClick();
  await d.submit();
  assert.equal(d.saved[0].emoji, null);
  assert.equal(d.saved[0].text, "At lunch");
});
