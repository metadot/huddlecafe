import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

function loadComponent(relativePath, react = React, globals = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  const element = (tag) => function TestElement({ children, ...props }) { return React.createElement(tag, props, children); };
  const dependencies = {
    react,
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/avatar": { Avatar: element("span"), AvatarFallback: element("span"), AvatarImage: () => null },
    "@/components/ui/textarea": { Textarea: element("textarea") },
    // Radix renders a closed dialog as nothing; the stub has to agree, or a
    // transcript would carry the delete confirmation's words at all times.
    "@/components/ui/dialog": {
      Dialog: ({ open, children }) => open ? React.createElement("div", null, children) : null,
      DialogContent: element("div"), DialogDescription: element("p"),
      DialogFooter: element("div"), DialogHeader: element("div"), DialogTitle: element("h2"),
    },
    "@/components/ui/dropdown-menu": {
      DropdownMenu: element("div"), DropdownMenuContent: element("div"),
      DropdownMenuItem: element("button"), DropdownMenuTrigger: ({ children }) => children,
    },
    "@/lib/utils": { cn: (...parts) => parts.filter(Boolean).join(" ") },
    "@/lib/avatar": { avatarTint: () => ({ "--avatar-hue": "212" }), initials: (name) => name.slice(0, 2).toUpperCase() },
  };
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), outputText)(
    (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name),
    sourceModule, sourceModule.exports, ...Object.values(globals),
  );
  return sourceModule.exports;
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement(tree)) return [];
  return [tree, ...nodes(tree.props.children)];
}

const row = (id, content) => ({ id, sequence: Number(id), content, senderId: "peer", senderName: "Peer",
  senderAvatarUrl: null, createdAt: new Date("2026-10-29T12:00:00Z"), readAt: null, editedAt: null, isOwn: false });
const listProps = { messages: [], isLoading: false, hasMore: false, onLoadMore: async () => true,
  isLoadingMore: false, onDisplayed: () => {}, visibilityVersion: 0, layoutVersion: 0, jumpRequest: null, label: "History with Peer" };

// Added by a coverage audit.
// Value: protects=rendered messages preserve literal hostile text and create only safe HTTP links;
// fails_when=markup executes, unsafe schemes activate, or punctuation corrupts copied link targets;
// why_new=existing server actions never render message content; seam=none;
// no_claim=browser navigation, native visited styles, or DOM layout (React server rendering)
test("message rendering escapes hostile text and preserves safe link boundaries", () => {
  const { ChatMessageList } = loadComponent("src/components/chat/chat-message-list.tsx");
  const content = '<script>alert(1)</script> javascript:alert(2) data:text/html,bad https://example.com/a(b))., HTTP://example.org/path! https://[bad';
  const html = renderToStaticMarkup(React.createElement(ChatMessageList, { ...listProps, messages: [row("1", content)] }));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.equal(html.includes("<script>"), false);
  const anchors = [...html.matchAll(/<a\b([^>]*)>(.*?)<\/a>/g)];
  assert.equal(anchors.length, 2);
  assert.match(anchors[0][1], /href="https:\/\/example.com\/a\(b\)"/);
  assert.match(anchors[1][1], /href="HTTP:\/\/example.org\/path"/);
  for (const [, attributes, text] of anchors) {
    assert.match(attributes, /target="_blank"/);
    assert.match(attributes, /rel="noopener noreferrer"/);
    assert.match(text, /opens in a new tab/);
  }
  assert.ok(html.includes("javascript:alert(2) data:text/html,bad"));
  assert.ok(html.includes("https://[bad"));
  assert.ok(html.includes(")., "));
  const trailing = ")".repeat(3987);
  const maximum = renderToStaticMarkup(React.createElement(ChatMessageList, { ...listProps, messages: [row("2", `https://a.co/${trailing}`)] }));
  assert.match(maximum, /href="https:\/\/a.co\/"/);
  assert.ok(maximum.includes(trailing), "unmatched punctuation remains literal message text at the input limit");
  for (const repeated of [")", "!"]) {
    const body = `https://example.com/${repeated.repeat(3900)}x`;
    const html = renderToStaticMarkup(React.createElement(ChatMessageList, { ...listProps, messages: [row("3", body)] }));
    assert.ok(html.includes(`href="${body}"`), "nonsuffix punctuation remains part of the URL");
  }
});

// Added by a coverage audit.
// Value: protects=loading, empty, and chronological transcript output stay distinguishable and accessible;
// fails_when=loading falsely says empty or message order/audience metadata disappears;
// why_new=chat persistence tests do not render transcript states; seam=none;
// no_claim=scrolling, visibility, CSS geometry, or assistive technology (server rendering only)
test("transcript renders distinct loading and empty states and ordered labeled messages", () => {
  const { ChatMessageList } = loadComponent("src/components/chat/chat-message-list.tsx");
  const render = (props) => renderToStaticMarkup(React.createElement(ChatMessageList, { ...listProps, ...props }));
  const loading = render({ isLoading: true });
  assert.match(loading, /role="status"/);
  assert.ok(loading.includes("Loading messages…"));
  assert.equal(loading.includes("No messages yet"), false);
  const empty = render({});
  assert.ok(empty.includes("No messages yet"));
  assert.equal(empty.includes("Loading messages…"), false);
  const html = render({ messages: [row("1", "first message"), { ...row("2", "second message"), isOwn: true }] });
  assert.match(html, /role="region" aria-label="History with Peer" tabindex="0"/);
  assert.match(html, /<ol[^>]*aria-label="Messages in chronological order"/);
  assert.ok(html.indexOf("first message") < html.indexOf("second message"));
  assert.match(html, /data-message-id="1" data-own="false" aria-label="Peer,/);
  assert.match(html, /data-message-id="2" data-own="true" aria-label="You,/);
  assert.equal(html.includes("No messages yet"), false);
});

function composer(props = {}) {
  const hooks = { ...React, useId: () => "composer", useRef: () => ({ current: null }), useLayoutEffect: () => {}, useEffect: () => {} };
  const { ChatInput } = loadComponent("src/components/chat/chat-input.tsx", hooks);
  let sends = 0;
  const changes = [];
  const tree = ChatInput({ value: "hello", recipient: "To: Peer · Private message", onSend: () => sends++, onChange: (v) => changes.push(v), ...props });
  const all = nodes(tree);
  return { tree, all, form: all.find((n) => n.type === "form"), input: all.find((n) => n.type === "textarea"),
    button: all.find((n) => n.props.type === "submit"), sends: () => sends, changes };
}

// Added by a coverage audit.
// Value: protects=composer sends only allowed gestures and never sends while pending, disabled, blank, or composing;
// fails_when=IME/newline Enter sends or submission bypasses pending/disabled/blank guards;
// why_new=room keyboard tests do not execute composer callbacks; seam=none;
// no_claim=native events, hook lifecycle, or physical IME (real callbacks with injected hooks)
test("composer submission respects IME, newline, blank and pending guards", () => {
  for (const props of [{}, { pending: true }, { disabled: true }, { value: " \n " }]) {
    const c = composer(props);
    const allowed = !props.pending && !props.disabled && props.value === undefined;
    let prevented = 0;
    c.form.props.onSubmit({ preventDefault: () => prevented++ });
    assert.equal(prevented, 1);
    assert.equal(c.sends(), allowed ? 1 : 0);
    for (const options of [{ shiftKey: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 }, { key: "v" }]) {
      const before = c.sends();
      let keyPrevented = false;
      c.input.props.onKeyDown({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, keyCode: 13,
        preventDefault: () => { keyPrevented = true; }, ...options });
      assert.equal(c.sends(), before);
      assert.equal(keyPrevented, false);
    }
    c.input.props.onKeyDown({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, keyCode: 13, preventDefault() {} });
    assert.equal(c.sends(), allowed ? 2 : 0);
    assert.equal(c.button.props.disabled, !allowed);
    // A pending send keeps the field focusable (read-only), so it is not disabled by it.
    assert.equal(c.input.props.disabled, !!props.disabled);
    assert.equal(c.input.props.readOnly, !!props.pending);
  }
});

/** A composer whose effects run, drawn again with other props by `draw`. */
function mountedComposer(active) {
  const slots = []; let cursor = 0, effects = [];
  const field = { style: {}, focus() {}, setSelectionRange() {} };
  const hooks = { ...React, useId: () => "composer", useLayoutEffect: () => {}, useEffect: (fn) => effects.push(fn),
    useRef: (initial) => { const i = cursor++; return slots[i] ??= { current: i === 0 ? field : initial }; } };
  const { ChatInput } = loadComponent("src/components/chat/chat-input.tsx", hooks);
  const ready = [];
  const draw = (props) => {
    cursor = 0; effects = [];
    ChatInput({ value: "", recipient: "To: Peer", onSend() {}, onChange() {}, onReady: (...args) => ready.push(args), ...props });
    const before = globalThis.document;
    globalThis.document = { activeElement: active };
    try { effects.forEach((fn) => fn()); } finally { globalThis.document = before; }
  };
  return { draw, ready, field };
}

// Value: protects=opening a chat can put you in the message box as soon as it takes typing, once;
// fails_when=focus is asked of a field still disabled while history loads (which does nothing), or is taken again on a
// later redraw, away from whatever you moved to; seam=injected hooks; no_claim=browser focus
test("the composer says once that it is ready, when it can be typed in", () => {
  const link = { tagName: "A" };
  const c = mountedComposer(link);
  c.draw({ disabled: true });
  assert.deepEqual(c.ready, [], "not while history is loading");
  c.draw({ disabled: false });
  assert.deepEqual(c.ready, [[c.field, link]], "with where you were when the chat opened");
  c.draw({ disabled: true }); c.draw({ disabled: false });
  assert.equal(c.ready.length, 1);
});

// Value: protects=the message box takes focus from what opened the chat and never from something being typed in or an
// open dialog; fails_when=opening a chat leaves you on the link, or history landing late pulls you out of a search or
// a dialog; seam=fake elements; no_claim=browser focus
test("the message box takes focus unless you have started on something else", () => {
  const { focusComposer } = loadComponent("src/lib/composer-focus.ts", React);
  const node = ({ typing = false, layer = false } = {}) => ({
    matches: () => typing, closest: () => (layer ? {} : null) });
  const tries = (active, openedFrom = null) => {
    let focused = 0;
    const field = { focus: (options) => { assert.deepEqual(options, { preventScroll: true }); focused++; } };
    focusComposer(field, openedFrom, { activeElement: active === "field" ? field : active });
    return focused;
  };
  assert.equal(tries(null), 1);
  assert.equal(tries(node()), 1, "a link, a button or a heading");
  const search = node({ typing: true });
  assert.equal(tries(search), 0, "a search begun since");
  assert.equal(tries(search, search), 1, "but the search that found this chat has done its job");
  assert.equal(tries(node({ layer: true })), 0, "a dialog or a menu on top");
  assert.equal(tries("field"), 0, "already there");
});

// Reported by a user: focus was lost after sending a message. A disabled textarea drops focus to
// the page, so the pending send makes it read-only instead, and a click on Send hands focus
// back to the field so the next message can be typed straight away.
test("composer keeps the field focused across a send", () => {
  let focused = 0;
  const field = { focus: () => focused++, style: {}, setSelectionRange() {} };
  const hooks = { ...React, useId: () => "composer", useRef: () => ({ current: field }), useLayoutEffect: () => {}, useEffect: () => {} };
  const { ChatInput } = loadComponent("src/components/chat/chat-input.tsx", hooks);
  const render = (props) => nodes(ChatInput({ value: "hello", recipient: "To: Peer", onSend() {}, onChange() {}, ...props }));
  const pending = render({ pending: true }).find((n) => n.type === "textarea");
  assert.equal(pending.props.disabled, false);
  assert.equal(pending.props.readOnly, true);
  const form = render({}).find((n) => n.type === "form");
  form.props.onSubmit({ preventDefault() {} });
  assert.equal(focused, 1);
});

// Added by a coverage audit.
// Value: protects=composer preserves controlled text, recipient identity and accessible input limits;
// fails_when=edits are trimmed/lost or label, help association, maxLength, or pending status is removed;
// why_new=action validation cannot protect the public input/output contract; seam=none;
// no_claim=browser enforcement of maxLength or textarea sizing (callback/render contract only)
test("composer forwards exact draft edits and exposes recipient, help and length contracts", () => {
  const c = composer({ value: "x".repeat(4000), pending: true });
  const text = "  pasted link\nsecond line  ";
  c.input.props.onChange({ target: { value: text } });
  assert.deepEqual(c.changes, [text]);
  assert.equal(c.input.props.value.length, 4000);
  assert.equal(c.input.props.maxLength, 4000);
  const label = c.all.find((n) => n.type === "label");
  assert.equal(label.props.htmlFor, c.input.props.id);
  assert.equal(label.props.children, "To: Peer · Private message");
  assert.ok(c.all.some((n) => n.props.id === c.input.props["aria-describedby"]));
  assert.equal(c.button.props["aria-label"], "Sending message");
});

// Added by a coverage audit.
// Value: protects=transcript reports only rows intersecting the viewport and clipping ancestors;
// fails_when=offscreen, horizontally clipped, hidden, or zero-size transcript rows are reported;
// why_new=server receipt tests only validate supplied IDs; seam=none;
// no_claim=real browser geometry, focus/read persistence, scrolling anchors, or hook lifecycle
test("transcript scroll callback excludes clipped rows and hidden or zero-size surfaces", () => {
  const rect = (top, bottom, left = 0, right = 100) => ({ top, bottom, left, right, width: right - left, height: bottom - top });
  const ancestor = { parentElement: null, getBoundingClientRect: () => rect(20, 90, 10, 90) };
  const rows = [["above", rect(0, 20)], ["visible", rect(25, 40, 20, 80)], ["below", rect(80, 100)], ["left", rect(25, 40, -30, 10)]]
    .map(([id, bounds]) => ({ dataset: { messageId: id }, getBoundingClientRect: () => bounds }));
  let bounds = rect(0, 100);
  const node = { parentElement: ancestor, scrollHeight: 200, scrollTop: 0, clientHeight: 100,
    getBoundingClientRect: () => bounds, querySelectorAll: () => rows };
  let firstRef = true;
  const hooks = { ...React, useRef: (initial) => ({ current: firstRef ? (firstRef = false, node) : initial }),
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useCallback: (fn) => fn, useEffect: () => {}, useLayoutEffect: () => {}, useEffect: () => {} };
  const document = { visibilityState: "visible" };
  const reported = [];
  const { ChatMessageList } = loadComponent("src/components/chat/chat-message-list.tsx", hooks, {
    document, window: { visualViewport: { offsetTop: 0, height: 70, offsetLeft: 0, width: 100 } },
    getComputedStyle: () => ({ overflowY: "hidden", overflowX: "clip" }),
  });
  const tree = ChatMessageList({ ...listProps, onDisplayed: (ids) => reported.push(ids) });
  tree.props.onScroll();
  assert.deepEqual(reported, [["visible"]]);
  document.visibilityState = "hidden";
  tree.props.onScroll();
  assert.equal(reported.length, 1);
  document.visibilityState = "visible";
  bounds = rect(0, 0);
  tree.props.onScroll();
  assert.equal(reported.length, 1);
});
