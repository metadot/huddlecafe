import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const element = (tag) => function TestElement({ children, ...props }) { return React.createElement(tag, props, children); };
const Button = element("button");
const Input = element("input");
const Textarea = element("textarea");
const ui = { Button, Input, Popover: element("div"), PopoverContent: element("div"), PopoverTrigger: element("div"),
  Avatar: element("span"), AvatarFallback: element("span"), AvatarImage: () => null };
const nodes = (tree) => Array.isArray(tree) ? tree.flatMap(nodes) : React.isValidElement(tree) ? [tree, ...nodes(tree.props.children)] : [];
const settle = () => new Promise(setImmediate);
const ok = (data) => ({ success: true, data });
const unavailable = { success: false, code: "UNAVAILABLE", error: "Temporarily unavailable" };
const person = { id: "b", name: "Sam", email: "sam@example.com", avatarUrl: null };

// A narrow hook boundary, following this repo's source-injection harness. Tests
// execute exported callbacks; effects/DOM/transport are separate live checks.
function hooks(overrides = {}) {
  const slots = [];
  const effects = [];
  const cleanups = [];
  let cursor = 0;
  return { reset() { cursor = 0; }, flushEffects() { for (const fn of effects.splice(0)) { const undo = fn(); if (typeof undo === "function") cleanups.push(undo); } },
    // Runs every cleanup, as React does on unmount (or between Strict Mode's double mount).
    unmount() { for (const undo of cleanups.splice(0)) undo(); },
    react: { ...React, useState(initial) {
      const i = cursor++;
      if (!Object.hasOwn(slots, i)) slots[i] = Object.hasOwn(overrides, i) ? overrides[i] : typeof initial === "function" ? initial() : initial;
      return [slots[i], (value) => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
    }, useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useCallback: (fn) => fn, useEffect: (fn) => { effects.push(fn); }, useLayoutEffect: (fn) => fn(), useId: () => "test-input",
    // An external store is read straight from its snapshot; it takes no slot, so
    // adding one to a component never shifts the slot indices tests override.
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot() } };
}

// The real poll gate, for the components that now import it. It has no
// imports of its own, so a plain transpile is enough.
const pollGateModule = (() => {
  const filename = path.resolve("src/lib/poll-gate.ts");
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const gateModule = { exports: {} };
  new Function("module", "exports", outputText)(gateModule, gateModule.exports);
  return gateModule.exports;
})();

// The real presence words (labels, statusWords), which lean only on the gate.
const presenceModule = (() => {
  const filename = path.resolve("src/lib/presence.ts");
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const presence = { exports: {} };
  new Function("require", "module", "exports", outputText)(() => pollGateModule, presence, presence.exports);
  return presence.exports;
})();

function load(relativePath, react, dependencies = {}, globals = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  // __esModule, or esModuleInterop wraps the stub and `Link` becomes an object.
  const defaults = { react,
    "@/components/office/call-moderation": { useCallModeration: () => null },
    "./radio-runtime": { RadioContext: { Provider: element("div") }, useRadioRuntime: () => ({ session: null }) },
    "@/components/workspace/workspace-state-store": { useWorkspaceState: () => null, useWorkspaceUnavailable: () => false, refreshWorkspaceState: async () => null },
    "@/components/workspace/workspace-state-notice": { WorkspaceStateNotice: () => null },
    "@/components/workspace/workspace-state-provider": { WorkspaceRecovery: () => null }, "next/link": { __esModule: true, default: element("a") },
    "next/navigation": { usePathname: () => "/workspace/ws", useRouter: () => ({ push() {}, replace() {}, refresh() {}, back() {} }) },
    "@/lib/utils": { cn: (...p) => p.filter(Boolean).join(" ") },
    "@/components/ui/button": ui, "@/components/ui/input": ui, "@/components/ui/textarea": { Textarea }, "@/components/ui/popover": ui, "@/components/ui/avatar": ui,
    "@/lib/avatar": { avatarHue: () => "bg-test", initials: (name) => name.slice(0, 2).toUpperCase() },
    "@/lib/presence": presenceModule,
    "@/components/presence/presence-avatar": { PresenceAvatar: element("span"), PresenceDot: element("span") },
    "@/components/presence/presence-provider": { usePresence: () => ({ preference: "online", self: "online", setPreference: () => {},
      statuses: {}, statusOf: () => "offline", callOf: () => null, reportInCall: () => {} }) },
    "@/lib/poll-gate": pollGateModule };
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), outputText)(
    (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : name === "@/lib/workspace-pages" ? { resolveWorkspaceForPage: dependencies["@/actions/workspaces"].resolveWorkspace } : Object.hasOwn(defaults, name) ? defaults[name] : name === "@/lib/last-conversation" ? load("src/lib/last-conversation.ts", react, {}, globals) : require(name),
    sourceModule, sourceModule.exports, ...Object.values(globals),
  );
  return sourceModule.exports;
}

function owner(actions = {}) {
  const h = hooks();
  const pushed = [];
  const dm = { getConversationsWithUnread: async () => ok({ conversations: [], totalUnread: 0 }), getWorkspaceDmUnread: async () => ok({}),
    getOrCreateConversation: async () => ok({ id: "thread", otherParticipant: person }), ...actions };
  const office = { getOfficeUnreadCount: async () => ok({ unreadCount: 0 }), ...actions };
  const panelModule = load("src/components/chat/chat-panel.tsx", h.react, { "@/actions/messages": dm,
    "@/actions/office-messages": office, "./chat-view": { ChatView: element("section") },
    "next/navigation": { usePathname: () => "/workspace/ws", useRouter: () => ({ push: (href) => pushed.push(href) }) } },
  { document: { visibilityState: "visible", activeElement: null }, HTMLElement: class {} });
  const render = () => { h.reset(); return panelModule.ChatPanelProvider({ user: { ...person, id: "a" }, workspaces: [{ id: "ws", name: "Team", slug: "team" }], children: null }).props.value; };
  return { render, module: panelModule, dm, pushed };
}

// Value: protects=quick drafts and uncertain send identity survive recipient-popup unmount and open in the thread;
// fails_when=presence removes the sole body/key owner or Retry generates a duplicate send key;
// why_new=server deduplication cannot retain client state; seam=none;
// no_claim=React scheduling, presence transport, or real popup DOM (exported callbacks with injected hooks)
test("quick messages retain drafts and retry identity across popup remount and Open Chat", async () => {
  const calls = [];
  const o = owner({ sendDirectMessage: async (...args) => { calls.push(args); throw new Error("lost response"); },
    sendMessage: async (...args) => { calls.push(args); return ok({ id: "sent", sequence: 1 }); } });
  const popup = () => {
    const h = hooks();
    const { UserProfilePopup } = load("src/components/chat/user-profile-popup.tsx", h.react,
      { "./chat-panel": { ...o.module, useChatPanel: () => o.render() }, "@/actions/messages": o.dm });
    return UserProfilePopup({ user: person, currentUserId: "a", children: null });
  };
  let tree = popup();
  nodes(tree).find((n) => n.props.placeholder === "Message Sam").props.onChange({ target: { value: "lunch tomorrow?" } });
  tree = popup(); // The presence-owned component was destroyed and recreated.
  assert.equal(nodes(tree).find((n) => n.props.placeholder === "Message Sam").props.value, "lunch tomorrow?");
  await nodes(tree).find((n) => n.props["aria-label"] === "Send private message to Sam").props.onClick();
  tree = popup();
  assert.equal(nodes(tree).find((n) => n.props.placeholder === "Message Sam").props.value, "lunch tomorrow?");
  assert.ok(nodes(tree).some((n) => n.props.role === "status"));
  assert.equal(await o.render().openDM("b"), true);
  assert.deepEqual(o.pushed, ["/workspace/team/chat/thread"], "the conversation is opened as a page of its workspace, not in the panel");
  const target = { kind: "dm", id: "thread", person, workspaceId: "ws" };
  const draft = o.render().drafts[o.module.chatDraftKey(target)];
  assert.equal(draft.text, "lunch tomorrow?");
  assert.ok(draft.attempt.error);
  await o.render().sendDraft(target);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][2], calls[1][2]);
  assert.equal(calls[1][0], "thread");
  assert.equal(o.render().drafts[o.module.chatDraftKey(target)].text, "");
});

// Value: protects=multiline shared drafts remain editable without newline sanitization in quick messages;
// fails_when=a thread draft is displayed through a native single-line field;
// why_new=popup remount coverage only used one-line text; seam=none;
// no_claim=native IME or mounted popup geometry (native control contract rendered through React)
test("quick message controls preserve multiline drafts from the conversation", () => {
  const o = owner();
  o.render().editDraft({ kind: "person", id: "b", workspaceId: "ws" }, "first line\nsecond line");
  const h = hooks();
  const { UserProfilePopup } = load("src/components/chat/user-profile-popup.tsx", h.react,
    { "./chat-panel": { ...o.module, useChatPanel: () => o.render() } });
  const tree = UserProfilePopup({ user: person, currentUserId: "a", children: null });
  const field = nodes(tree).find((n) => n.props.placeholder === "Message Sam");
  assert.match(renderToStaticMarkup(field), />first line\nsecond line<\/textarea>/);
  field.props.onChange({ target: { value: "first line\nsecond line edited" } });
  assert.equal(o.render().drafts[o.module.chatDraftKey({ kind: "person", id: "b", workspaceId: "ws" })].text, "first line\nsecond line edited");
});

// Value: protects=unread counts belong to the current office and transient failures expose recovery;
// fails_when=an old office badge survives a target change or a rejected summary disappears silently;
// why_new=action authorization tests omit provider response ownership; seam=none;
// no_claim=mounted polling timers or browser badge rendering
test("office unread responses remain scoped during failures and explicit retry", async () => {
  let failure = "unavailable";
  const o = owner({ getOfficeUnreadCount: async (id) => id === "A" ? ok({ unreadCount: 4 }) : failure === "throw" ? Promise.reject(new Error("offline")) : failure ? unavailable : ok({ unreadCount: 2 }) });
  o.render().reportConnectedOffice({ id: "A", name: "Office A", workspaceId: "ws" });
  await settle();
  assert.equal(o.render().officeUnread, 4);
  o.render().reportConnectedOffice({ id: "B", name: "Office B", workspaceId: "ws" });
  assert.equal(o.render().officeUnread, 0);
  await settle();
  assert.ok(o.render().officeSummaryError);
  failure = "throw";
  await o.render().refreshUnread();
  assert.ok(o.render().officeSummaryError);
  failure = "";
  await o.render().refreshUnread();
  assert.equal(o.render().officeUnread, 2);
  assert.equal(o.render().officeSummaryError, null);
});

function thread(fetchPage, { officeActions = {}, messageActions = {}, onTerminal = () => {}, onSend, target, draft, state = () => null } = {}) {
  const h = hooks();
  const timers = [];
  const ChatMessageList = element("ol");
  const ChatInput = element("form");
  const { ChatView } = load("src/components/chat/chat-view.tsx", h.react, {
    "@/components/workspace/workspace-state-store": { useWorkspaceState: state, useWorkspaceUnavailable: () => false },
    "@/components/workspace/workspace-state-provider": { WorkspaceRecovery: element("section") },
    "@/actions/messages": messageActions, "@/actions/office-messages": { getOfficeMessages: fetchPage, ...officeActions },
    "./chat-header": { ChatHeader: element("header") }, "./chat-input": { ChatInput }, "./chat-message-list": { ChatMessageList },
  }, { document: { visibilityState: "visible", hasFocus: () => false, addEventListener() {}, removeEventListener() {} },
    window: { setInterval: (fn) => (timers.push(fn), timers.length), clearInterval() {}, addEventListener() {}, removeEventListener() {} } });
  const render = () => { h.reset(); return ChatView({ target: target ?? { kind: "office", id: "office", name: "Office", workspaceName: "Team" },
    draft: draft ?? { text: "", revision: 0 }, onRefreshUnread: async () => {}, onTerminal, onRetryTarget() {}, onSend }); };
  render(); h.flushEffects();
  return { render, timers, ChatMessageList, list: () => nodes(render()).find((n) => n.type === ChatMessageList).props,
    input: () => nodes(render()).find((n) => n.type === ChatInput).props };
}

// Value: protects=history Retry repeats the failed older cursor and cannot be cleared by a forward poll;
// fails_when=Retry refreshes the live end instead of recovering the missing history page;
// why_new=server paging tests never execute the Retry callback; seam=none;
// no_claim=scroll anchors or actual outage transport (exported view callbacks)
test("older history errors retry the older page and survive successful forward refreshes", async () => {
  const calls = [];
  let olderFails = true;
  const old = { id: "50", sequence: 50, content: "older", isOwn: false };
  const t = thread(async (_id, cursor, _limit, direction) => {
    calls.push([cursor, direction]);
    if (!cursor) return ok({ messages: [{ id: "100", sequence: 100, content: "current", isOwn: false }], latestCursor: "100", nextCursor: "51", hasMore: true });
    if (direction === "after") return ok({ messages: [], hasMore: false });
    return olderFails ? unavailable : ok({ messages: [old], hasMore: false });
  });
  await settle();
  await nodes(t.render()).find((n) => n.type === t.ChatMessageList).props.onLoadMore();
  t.timers[0](); await settle();
  let retry = nodes(t.render()).find((n) => n.type === Button && n.props.children === "Retry");
  assert.ok(retry, "a successful live-end poll must not dismiss the older-page error");
  olderFails = false;
  retry.props.onClick(); await settle();
  assert.deepEqual(calls.at(-1), ["51", "older"]);
  assert.ok(nodes(t.render()).find((n) => n.type === t.ChatMessageList).props.messages.some((m) => m.id === "50"));
});

// Value: protects=arrival announcements contain only a count while private transcript bodies stay non-live;
// fails_when=new office arrivals have no status announcement or a body enters a live region;
// why_new=render/receipt tests do not exercise incoming count updates; seam=none;
// no_claim=physical assistive technology or DOM announcement timing
test("new arrivals update a count-only polite status region", async () => {
  let initial = true;
  const t = thread(async () => { if (initial) { initial = false; return ok({ messages: [], hasMore: false }); }
    return ok({ messages: [{ id: "incoming", sequence: 1, content: "private body must remain quiet", isOwn: false }], latestCursor: "incoming", hasMore: false }); });
  await settle();
  t.timers[0](); await settle();
  const live = nodes(t.render()).filter((n) => n.props.role === "status" && n.props["aria-live"] === "polite");
  assert.ok(live.some((n) => JSON.stringify(n.props.children).includes("1 new message")));
  assert.ok(live.every((n) => !JSON.stringify(n.props.children).includes("private body must remain quiet")));
});

// Value: protects=temporary standalone failures offer Retry while inaccessible conversations land on the workspace home;
// fails_when=UNAVAILABLE loses its Retry or an inaccessible thread renders instead of redirecting home;
// why_new=message action tests do not execute their server-page caller; seam=none;
// no_claim=Next routing transport or browser error rendering
test("standalone chat distinguishes temporary failures from inaccessible threads", async () => {
  const RetryView = element("section");
  let result = unavailable;
  const { default: Page } = load("src/app/(main)/workspace/[workspaceSlug]/chat/[conversationId]/page.tsx", React, {
    "@/lib/auth": { getCurrentUser: async () => ({ id: "a" }) },
    "@/actions/messages": { getConversation: async () => result },
    "@/actions/workspaces": { resolveWorkspace: async () => ({ success: true, data: { id: "ws", slug: "team", canonical: true } }) },
    "@/lib/slug": { workspacePath: (slug, ...segments) => ["/workspace", slug, ...segments].join("/") },
    "./chat-view": { ChatView: element("article"), ChatUnavailable: RetryView },
    "next/navigation": { notFound() { throw new Error("404"); }, redirect(path) { throw new Error(`redirect:${path}`); } },
  });
  let view;
  await assert.doesNotReject(async () => { view = await Page({ params: Promise.resolve({ workspaceSlug: "team", conversationId: "thread" }) }); });
  assert.equal(view.type, RetryView);
  for (const code of ["FORBIDDEN", "NOT_FOUND", "INVALID_INPUT"]) {
    result = { success: false, code, error: "Hidden" };
    await assert.rejects(Page({ params: Promise.resolve({ workspaceSlug: "team", conversationId: "thread" }) }), /redirect:\/workspace\/team/);
  }
  result = { success: false, code: "UNAUTHENTICATED", error: "Expired" };
  await assert.rejects(Page({ params: Promise.resolve({ workspaceSlug: "team", conversationId: "thread" }) }), /redirect:\/login/);
  let refreshes = 0;
  const { ChatUnavailable } = load("src/app/(main)/workspace/[workspaceSlug]/chat/[conversationId]/chat-view.tsx", React, {
    "next/navigation": { useRouter: () => ({ refresh: () => refreshes++ }) },
    "@/components/chat/chat-view": {}, "@/components/chat/chat-panel": {},
  });
  const tree = ChatUnavailable({ message: "Temporarily unavailable" });
  nodes(tree).find((n) => n.props.children === "Retry").props.onClick();
  assert.equal(refreshes, 1);
});

/** What the token route throws when a door turns someone away. */
class TokenRefused extends Error {
  constructor(status, reason) { super(`refused ${status}`); this.status = status; this.reason = reason; }
}

const REASON = { CLIENT_INITIATED: 1, ROOM_DELETED: 2, PARTICIPANT_REMOVED: 3, DUPLICATE_IDENTITY: 4, UNKNOWN_REASON: 0 };

/**
 * A Room that behaves the way livekit-client does where it matters: `connect`
 * on a room that is already connected returns without doing anything and
 * without throwing, which is the hazard the provider's transition queue
 * exists for.
 */
class FakeRoom {
  constructor() { this.handlers = {}; this.log = []; this.joined = null; this.urls = []; }
  on(event, handler) { this.handlers[event] = handler; return this; }
  off(event) { delete this.handlers[event]; return this; }
  async connect(url, token) {
    this.urls.push(url);
    this.log.push(`connect:${token}`);
    if (this.joined) return;
    this.joined = token;
    this.handlers.connected?.();
  }
  async disconnect() {
    this.log.push("disconnect");
    if (!this.joined) return;
    this.joined = null;
    this.handlers.disconnected?.(REASON.CLIENT_INITIATED);
  }
}

/** The call provider with its world faked out; returns its context value. */
function callProvider({ reportedGone = [], stateFor = async () => null, tokens = async (room) => `token-${room}`,
  pathname = "/workspace/team/office/a", RoomClass = FakeRoom, onConnectedOffice = () => {}, pushes = [] } = {}) {
  const h = hooks();
  const call = load("src/components/office/call-provider.tsx", h.react, {
    "@/components/workspace/workspace-state-store": { refreshWorkspaceState: stateFor },
    "@livekit/components-react": { RoomContext: { Provider: element("div") }, RoomAudioRenderer: () => null,
      useConnectionState: () => "connected", useLocalParticipant: () => ({ localParticipant: {} }), useRoomContext: () => ({ on() {}, off() {} }) },
    "livekit-client": { Room: RoomClass, RoomEvent: { Connected: "connected", Disconnected: "disconnected", DataReceived: "data" },
      DisconnectReason: REASON, ConnectionState: { Connected: "connected" }, ParticipantEvent: {}, Track: { Source: {} } },
    "@/lib/livekit": { getLiveKitToken: tokens,
      getOfficeRoomName: (id) => `office-${id}`, decodeOfficeSessionMessage: () => null,
      OFFICE_SESSION_TOPIC: "office-session", LiveKitTokenError: TokenRefused },
    "@/lib/audio/sounds": { playSound() {}, initializeAudio() {} },
    "@/components/chat/chat-panel": { useChatPanel: () => ({ reportConnectedOffice: onConnectedOffice, reportDisconnectedOffice: (id) => reportedGone.push(id) }) },
    "./voice-panel-context": { useVoicePanel: () => ({ publishState() {}, registerControls() {}, resetVoice() {},
      deafened: false, undeafen() {}, reportMediaError() {} }) },
    "./use-raised-hand": { useRaisedHand: () => ({ raised: false, raisedAt: null, toggle() {}, lower() {}, raising: () => false, error: null, hands: [] }) },
    "./mini-call": { MiniCall: () => null },
    "@/lib/voice/media-errors": {}, "@/lib/voice/media-sync": {},
    "@/lib/slug": { workspacePath: (slug, ...rest) => ["/workspace", slug, ...rest].join("/") },
    "next/navigation": { usePathname: () => pathname, useRouter: () => ({ push: (to) => pushes.push(to) }) },
  }, { window: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} },
    document: { visibilityState: "visible" }, setTimeout: () => 1 });

  const render = () => { h.reset(); return call.CallProvider({ children: null, liveKitUrl: "wss://livekit.acme.io" }); };
  const value = () => render().props.value;
  const room = () => nodes(render()).find((n) => n.props.value instanceof RoomClass)?.props.value;
  const runtime = () => nodes(render()).find((n) => typeof n.props.onSuperseded === "function");
  // React draws between the provider's own steps; this harness only draws when
  // asked, so ask, repeatedly, until the connection settles.
  const pump = async (times = 6) => {
    for (let i = 0; i < times; i++) { render(); h.flushEffects(); await settle(); }
  };
  return { render, value, room, runtime, pump, reportedGone };
}

// Value: protects=calls reach the LiveKit address this install runs at, not one baked into the
// image; fails_when=the provider reads a build-time constant or ignores the layout's prop;
// why_new=the LiveKit URL became a runtime setting so one image serves every domain;
// seam=injected hooks and a fake Room; no_claim=the layout reading LIVEKIT_URL (public-urls tests)
test("the call connects to the LiveKit address the layout hands it", async () => {
  const c = callProvider();
  await c.pump(2);
  c.value().join({ id: "a", name: "Common Room", workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  await c.pump();
  assert.deepEqual(c.room().urls, ["wss://livekit.acme.io"]);
});

// Value: protects=a superseded room says the call ended the moment the server says so, and the
// disconnect that follows cannot overwrite that with "you were removed from the workspace";
// fails_when=reporting waits for the disconnect callback, or the later reason wins;
// why_new=the connection moved into the shell so it could outlive navigation, and these two
// callbacks now arrive at one place; seam=injected hooks, a fake Room and fake LiveKit actions;
// no_claim=real LiveKit eviction (tests/livekit.test.mjs) or React effect ordering
test("a superseded room reports the call ended before its disconnect lands", async () => {
  const reportedGone = [];
  const c = callProvider({ reportedGone });
  await c.pump(2);
  c.value().join({ id: "a", name: "Common Room", workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  await c.pump();

  const runtime = c.runtime;
  const connection = c.room;
  const refusal = () => c.value().refusal;
  assert.ok(runtime(), "the call runs while there is an office to be in");
  assert.ok(connection(), "and the room is handed down in context");

  // The server says this session was taken over by another tab.
  runtime().props.onSuperseded();
  assert.deepEqual(reportedGone, ["a"], "the call is reported over at once, not on the disconnect");
  assert.deepEqual(refusal(), { officeId: "a", kind: "superseded" });

  // The disconnect that follows carries a reason that would otherwise read as
  // a removal from the workspace.
  connection().handlers.disconnected(REASON.PARTICIPANT_REMOVED);
  assert.deepEqual(refusal(), { officeId: "a", kind: "superseded" }, "the later reason does not overwrite it");
});

// Value: protects=when an owner or admin moves you, your tab walks into the
// new room (through the page when its floor is on screen, so the view follows,
// or straight into the call otherwise) and says who moved you; fails_when=the
// move is ignored, the floor stays on the old room, or nothing says why you
// moved; why_new=admins move people between rooms (plan section 6);
// seam=injected hooks, a fake Room; no_claim=the data channel (livekit.test.mjs)
test("a move from the server walks you into the new room and says who moved you", async () => {
  const office = { id: "a", name: "Common Room", workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" };
  const pushes = [];
  const onFloor = callProvider({ pushes });
  await onFloor.pump(2);
  onFloor.value().join(office);
  await onFloor.pump();
  onFloor.runtime().props.onMoved({ type: "move", officeId: "b", name: "Focus", by: "Ada" });
  await onFloor.pump(1);
  assert.deepEqual(pushes, ["/workspace/team/office/b"], "the floor on screen follows you there");
  // Said only once it has happened.
  assert.equal(onFloor.value().moved, null, "not before the new room has let you in");
  onFloor.value().join({ ...office, id: "b", name: "Focus" }); // what the office page does on arrival
  await onFloor.pump();
  assert.deepEqual(onFloor.value().moved, { by: "Ada", name: "Focus" }, "and then who moved you");

  // On another office's page (a door that turned
  // you away, say) the page must keep its pointer: go to the new room's page.
  const otherPage = [];
  const knocking = callProvider({ pathname: "/workspace/team/office/c", pushes: otherPage });
  await knocking.pump(2);
  knocking.value().join(office);
  await knocking.pump();
  knocking.runtime().props.onMoved({ type: "move", officeId: "b", name: "Focus", by: "Ada" });
  await knocking.pump(1);
  assert.deepEqual(otherPage, ["/workspace/team/office/b"], "another room's page goes to the new room");

  const elsewhere = callProvider({ pathname: "/workspace/team/chat" });
  await elsewhere.pump(2);
  elsewhere.value().join(office);
  await elsewhere.pump();
  elsewhere.runtime().props.onMoved({ type: "move", officeId: "b", name: "Focus", by: "Ada" });
  await elsewhere.pump();
  assert.equal(elsewhere.value().office.id, "b", "off the floor, the call itself moves");
  assert.equal(elsewhere.value().office.name, "Focus");
  assert.deepEqual(elsewhere.value().moved, { by: "Ada", name: "Focus" }, "and says so once there");

  // Moved to the very room this tab is pointed
  // at and was turned away from (a failed connect, say): try it again.
  let fail = true;
  const refused = callProvider({ pathname: "/workspace/team/chat",
    tokens: async (room) => { if (room === "office-b" && fail) throw new Error("network"); return `token-${room}`; } });
  await refused.pump(2);
  refused.value().join(office);
  await refused.pump();
  refused.value().join({ ...office, id: "b", name: "Focus" });
  await refused.pump();
  assert.equal(refused.value().refusal?.officeId, "b", "turned away from Focus");
  fail = false;
  refused.runtime().props.onMoved({ type: "move", officeId: "b", name: "Focus", by: "Ada" });
  await refused.pump();
  assert.equal(refused.value().joined?.id, "b", "the move tries again, and gets in");
  assert.deepEqual(refused.value().moved, { by: "Ada", name: "Focus" });
});

// Value: protects=a move that goes ahead is announced even though joining
// the new room makes the server end the old session first (a superseded
// eviction, not your own switch); and a workspace whose slug is "office" is
// not mistaken for a room page; fails_when=the eviction's disconnect wipes
// the pending move and "Ada moved you" never shows, or Messages in an
// "office" workspace is navigated away (found in review);
// why_new=as above; seam=as above
test("a move survives the old room's eviction, and only room pages are room pages", async () => {
  const office = { id: "a", name: "Common Room", workspaceId: "ws", workspaceSlug: "office", workspaceName: "Office" };
  const pushes = [];
  const c = callProvider({ pathname: "/workspace/office/chat", pushes });
  await c.pump(2);
  c.value().join(office);
  await c.pump();
  c.runtime().props.onMoved({ type: "move", officeId: "b", name: "Focus", by: "Ada" });
  assert.deepEqual(pushes, [], "Messages in a workspace slugged office is not a room page");
  // The token route evicts the old session before answering.
  c.runtime().props.onSuperseded();
  c.room().joined = null;
  c.room().handlers.disconnected(REASON.PARTICIPANT_REMOVED);
  await c.pump();
  assert.equal(c.value().joined?.id, "b");
  assert.deepEqual(c.value().moved, { by: "Ada", name: "Focus" }, "the move is still announced");
});

// Value: protects=a move that never happened is never announced later: one
// still pending when you leave the call (or walk elsewhere) is forgotten,
// so walking into that room yourself later is not credited to the admin;
// fails_when="Ada moved you to Focus" appears when you walked there
// yourself (found in review); why_new=as above; seam=as above
test("a move dropped by leaving is not announced when you later walk there", async () => {
  const office = { id: "a", name: "Common Room", workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" };
  const pushes = [];
  const c = callProvider({ pushes });
  await c.pump(2);
  c.value().join(office);
  await c.pump();
  c.runtime().props.onMoved({ type: "move", officeId: "b", name: "Focus", by: "Ada" });
  // Instead of following, they leave the call.
  await c.room().disconnect();
  await c.pump();
  c.value().join({ ...office, id: "b", name: "Focus" });
  await c.pump();
  assert.equal(c.value().joined?.id, "b");
  assert.equal(c.value().moved, null, "their own walk is not the admin's move");
});

// Value: protects=composer previews are released when the chat shell really goes away; fails_when=sign-out leaves every
// pasted image's blob alive in the tab, or a Strict Mode / Fast Refresh remount revokes previews still on screen;
// why_new=found in review; seam=hook harness with cleanups, fake URL and timers;
// no_claim=browser memory accounting (only that the URLs are revoked)
test("image previews are released on a real unmount, not on an immediate remount", async () => {
  const h = hooks();
  const revoked = [];
  const timeouts = [];
  const discarded = [];
  let made = 0;
  let uploads = 0;
  const URLs = { createObjectURL: () => `blob:preview-${++made}`, revokeObjectURL: (url) => revoked.push(url) };
  const panel = load("src/components/chat/chat-panel.tsx", h.react, {
    "@/actions/messages": { getConversationsWithUnread: async () => ok({ conversations: [], totalUnread: 0 }) },
    "@/actions/office-messages": { getOfficeUnreadCount: async () => ok({ unreadCount: 0 }) },
    "@/actions/typing": { getVisibleTyping: async () => ok({ dm: {}, office: {} }) },
    "@/lib/chat-image-upload": { chatImageProblem: () => null, CHAT_IMAGES_PER_MESSAGE: 4, discardChatImage: (id) => discarded.push(id),
      // The first finishes uploading; the second is still in flight at unmount.
      uploadChatImage: () => ++uploads === 1 ? Promise.resolve({ id: "uploaded-1" }) : new Promise(() => {}) },
    "./chat-view": { ChatView: element("section") },
  }, {
    document: { visibilityState: "visible", activeElement: null, addEventListener() {}, removeEventListener() {}, querySelector: () => null },
    window: { setInterval: () => 1, clearInterval() {}, addEventListener() {}, removeEventListener() {}, visualViewport: null },
    HTMLElement: class {}, URL: URLs, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: (fn) => { timeouts.push(fn); return timeouts.length; },
  });
  const render = () => { h.reset(); return panel.ChatPanelProvider({ user: { ...person, id: "a" }, workspaces: [{ id: "ws", name: "Team", slug: "team" }], children: null }).props.value; };
  render(); h.flushEffects();
  const target = { kind: "person", id: "b", workspaceId: "ws" };
  render().addImages(target, [{ type: "image/png", size: 10, name: "a.png" }, { type: "image/png", size: 10, name: "b.png" }]);
  await settle();
  const draftKey = panel.chatDraftKey(target);
  assert.equal(render().drafts[draftKey].images.length, 2);
  assert.equal(render().drafts[draftKey].images[0].id, "uploaded-1");

  // Strict Mode and Fast Refresh: cleanup, then the same instance mounts again at once.
  h.unmount(); render(); h.flushEffects();
  for (const fn of timeouts.splice(0)) fn();
  assert.deepEqual(revoked, [], "previews on screen survive a remount");

  h.unmount();
  for (const fn of timeouts.splice(0)) fn();
  assert.deepEqual(revoked.sort(), ["blob:preview-1", "blob:preview-2"], "a real unmount lets every preview go");
  assert.deepEqual(discarded, ["uploaded-1"], "and the server copy of anything never sent");
});


// Added after review.
// Value: protects=a refused edit or deletion is about one message, so the transcript keeps the rest
// and the thread is not reported as lost; fails_when=a message-level NOT_FOUND or FORBIDDEN is
// routed through the thread-terminal path, which empties the view; why_new=editing and deleting are
// new, and they are the only operations that can fail for one message; seam=none;
// no_claim=the server rules themselves (tests/message-edits.test.mjs)
test("a refused edit or deletion keeps the rest of the thread", async () => {
  const terminal = [];
  const mine = { id: "1", sequence: 1, content: "mine", isOwn: true, images: [] };
  const theirs = { id: "2", sequence: 2, content: "theirs", isOwn: false, images: [] };
  let pages = 0;
  const t = thread(
    async (_id, cursor) => {
      pages++;
      if (!cursor) return ok({ messages: [mine, theirs], latestCursor: "2", hasMore: false, revision: 0, canModerate: false });
      return ok({ messages: [], hasMore: false, revision: 0, canModerate: false });
    },
    {
      officeActions: {
        // Somebody withdrew it while the editor was open.
        editOfficeMessage: async () => ({ success: false, code: "NOT_FOUND", error: "This message is no longer there." }),
        deleteOfficeMessage: async () => ({ success: false, code: "FORBIDDEN", error: "Only the person who wrote a message, or whoever runs this workspace, can delete it." }),
      },
      onTerminal: (...args) => terminal.push(args),
    }
  );
  await settle();
  assert.deepEqual(t.list().messages.map((m) => m.id), ["1", "2"]);

  const before = pages;
  assert.equal(await t.list().onEdit("1", "changed"), false);
  await settle();
  assert.deepEqual(terminal, [], "one message is not the whole conversation");
  assert.deepEqual(t.list().messages.map((m) => m.id), ["1", "2"], "nothing is thrown away");
  assert.ok(pages > before, "and it catches up, so the transcript settles on the truth");
  assert.ok(nodes(t.render()).some((n) => n.props?.children === "This message is no longer there."));

  assert.equal(await t.list().onDelete("2"), false);
  await settle();
  assert.deepEqual(terminal, []);
  assert.deepEqual(t.list().messages.map((m) => m.id), ["1", "2"]);

  // A lost sign-in is different: that really is the end of the thread.
  const expired = thread(
    async () => ok({ messages: [mine], latestCursor: "1", hasMore: false, revision: 0, canModerate: false }),
    {
      officeActions: {
        deleteOfficeMessage: async () => ({ success: false, code: "UNAUTHENTICATED", error: "Your session expired. Sign in again to use chat." }),
      },
      onTerminal: (key, failure) => terminal.push([key, failure.code]),
    }
  );
  await settle();
  assert.equal(await expired.list().onDelete("1"), false);
  await settle();
  assert.deepEqual(terminal, [["office:office", "UNAUTHENTICATED"]]);
});

// Added by a coverage audit.
// Value: protects=a send refused with ROOMS_CLOSED keeps the room's history on screen, keeps the draft and
// shows the server's words, unlike a FORBIDDEN that shuts the room; fails_when=ROOMS_CLOSED joins a terminal
// list (chat-view's `terminal` or the panel's denyTarget), emptying the transcript; why_new=only edit and
// delete refusals had a non-terminal test; seam=none; no_claim=the server rule (chat-workspace-scope.test.mjs)
test("a send refused because the rooms are closed keeps the room, the draft and the words", async () => {
  const words = "This workspace's rooms are closed: its chat can be read but not written in. Ask its owner.";
  const target = { kind: "office", id: "lounge", name: "Lounge", workspaceId: "ws" };
  const refusing = (code) => owner({ sendOfficeMessage: async () => ({ success: false, code, error: words }) });

  const closed = refusing("ROOMS_CLOSED");
  closed.render().editDraft(target, "anyone here?");
  assert.equal((await closed.render().sendDraft(target)).code, "ROOMS_CLOSED");
  const draft = closed.render().drafts[closed.module.chatDraftKey(target)];
  assert.equal(draft.text, "anyone here?", "the words stay in the composer");
  assert.equal(draft.attempt.error, words, "and the refusal is what the composer shows");
  assert.deepEqual(closed.render().deniedTargets, {}, "the room is not shut: its history stays readable");
  // The same refusal as FORBIDDEN does shut it, so the check above can tell them apart.
  const forbidden = refusing("FORBIDDEN");
  forbidden.render().editDraft(target, "anyone here?");
  await forbidden.render().sendDraft(target);
  assert.deepEqual(forbidden.render().deniedTargets, { "office:lounge": words });

  // The open thread keeps its transcript too.
  const terminal = [];
  const t = thread(async () => ok({ messages: [{ id: "1", sequence: 1, content: "before closing", isOwn: false, images: [] }],
    latestCursor: "1", hasMore: false, revision: 0, canModerate: false }), {
    onTerminal: (...args) => terminal.push(args),
    onSend: async () => ({ success: false, code: "ROOMS_CLOSED", error: words }),
  });
  await settle();
  nodes(t.render()).find((n) => n.props?.onSend).props.onSend();
  await settle();
  assert.deepEqual(terminal, [], "a closed room is not a lost one");
  assert.deepEqual(t.list().messages.map((m) => m.content), ["before closing"]);
});

// Added after review.
// Value: protects=a page that arrives carrying a revision already passed cannot put superseded
// words back on screen or wind the watermark back with them, which would hide an edit until the
// next poll; fails_when=every response assigns the watermark unconditionally, which an older-page
// load racing the poll does; why_new=the revision feed is new and two requests read it
// independently; seam=none; no_claim=the server's own ordering (tests/message-edits.test.mjs)
test("a page from before the last applied change is ignored, not replayed", async () => {
  const live = { id: "1", sequence: 1, content: "v1", isOwn: false, images: [] };
  let olderResponse = null;
  const t = thread(async (_id, cursor, _limit, direction, sinceRevision) => {
    if (!cursor) return ok({ messages: [live], latestCursor: "1", nextCursor: "0", hasMore: true, revision: 0, canModerate: false });
    if (direction === "older") return olderResponse;
    // The poll sees the message edited to v2, at revision 7, and reports it
    // once — as the server does, which answers from the revision asked for.
    if ((sinceRevision ?? 0) >= 7) return ok({ messages: [], hasMore: false, revision: 7, canModerate: false });
    return ok({ messages: [], hasMore: false, revision: 7, canModerate: false,
      changed: [{ id: "1", deleted: false, revision: 7, content: "v2", editedAt: new Date("2026-11-01T00:00:00Z") }] });
  });
  await settle();
  t.timers[0](); await settle();
  assert.equal(t.list().messages[0].content, "v2");

  // An older-page request issued before that edit now lands, still at
  // revision 3 and still carrying v1.
  olderResponse = ok({ messages: [], hasMore: false, revision: 3, canModerate: false,
    changed: [{ id: "1", deleted: false, revision: 3, content: "v1", editedAt: new Date("2026-10-31T00:00:00Z") }] });
  await t.list().onLoadMore();
  await settle();
  assert.equal(t.list().messages[0].content, "v2", "the newer words stay");

  // And the watermark did not go back, so the next poll is not asked to
  // repeat work it has already done.
  const asked = [];
  const t2 = thread(async (_id, cursor, _limit, direction, sinceRevision) => {
    asked.push(sinceRevision);
    if (!cursor) return ok({ messages: [live], latestCursor: "1", nextCursor: "0", hasMore: true, revision: 9, canModerate: false });
    if (direction === "older") return ok({ messages: [], hasMore: false, revision: 4, canModerate: false });
    return ok({ messages: [], hasMore: false, revision: 9, canModerate: false });
  });
  await settle();
  await t2.list().onLoadMore();
  await settle();
  t2.timers[0](); await settle();
  assert.equal(asked.at(-1), 9, "still asking from the furthest revision seen");
});

// Added after review, from a hang hit while writing these tests.
// Value: protects=the catch-up loop stops when the watermark stops moving, so a server that keeps
// reporting the same changes cannot spin the thread forever; fails_when=the loop continues on the
// mere presence of a changed list rather than on progress; why_new=before the revision feed the
// loop only followed hasMore, which the page itself advances; seam=none; no_claim=server behaviour
test("catch-up stops when the revision stops moving", async () => {
  let pages = 0;
  const t = thread(async (_id, cursor) => {
    pages++;
    if (!cursor) return ok({ messages: [{ id: "1", sequence: 1, content: "v1", isOwn: false, images: [] }],
      latestCursor: "1", hasMore: false, revision: 0, canModerate: false });
    // A server that answers every poll with the same change at the same
    // revision: nothing is advancing, so there is nothing to keep asking for.
    return ok({ messages: [], hasMore: false, revision: 5, canModerate: false,
      changed: [{ id: "1", deleted: false, revision: 7, content: "v2", editedAt: new Date("2026-11-01T00:00:00Z") }] });
  });
  await settle();
  const initial = pages;
  t.timers[0]();
  await settle();
  assert.ok(pages - initial <= 3, `one poll fetches a bounded number of pages, got ${pages - initial}`);
  assert.equal(t.list().messages[0].content, "v2", "and it still applied the change");
});

// Added after review.
// Value: protects=a page that was served before a change still lands afterwards without putting
// back words that were edited or a message somebody withdrew, including when the view had not
// loaded that message when the change arrived; fails_when=changes for messages not on screen are
// dropped while the watermark moves past them, so nothing ever reports them again;
// why_new=loading older history and sending both merge beside the catch-up poll; seam=none;
// no_claim=request ordering, which nothing can guarantee
test("a change that arrives before its message is applied when the message does", async () => {
  const older = { id: "1", sequence: 1, content: "old wording", isOwn: false, images: [] };
  const withdrawn = { id: "2", sequence: 2, content: "withdraw me", isOwn: false, images: [] };
  const onScreen = { id: "3", sequence: 3, content: "on screen", isOwn: false, images: [] };
  let olderPage = null;
  let changes = null;
  const t = thread(async (_id, cursor, _limit, direction, sinceRevision) => {
    if (!cursor) return ok({ messages: [onScreen], latestCursor: "3", nextCursor: "3", hasMore: true, revision: 0, canModerate: false });
    if (direction === "older") return olderPage;
    if ((sinceRevision ?? 0) >= 2) return ok({ messages: [], hasMore: false, revision: 2, canModerate: false });
    return ok({ messages: [], hasMore: false, revision: 2, canModerate: false, changed: changes });
  });
  await settle();
  assert.deepEqual(t.list().messages.map((m) => m.id), ["3"]);

  // The poll hears that an older message was edited and another withdrawn,
  // before this view has either of them.
  changes = [
    { id: "1", deleted: false, revision: 1, content: "new wording", editedAt: new Date("2026-11-01T00:00:00Z") },
    { id: "2", deleted: true, revision: 2 },
  ];
  t.timers[0](); await settle();
  assert.deepEqual(t.list().messages.map((m) => m.id), ["3"], "nothing to apply them to yet");

  // Now the older page lands, as it was before those changes.
  olderPage = ok({ messages: [older, withdrawn], hasMore: false, revision: 0, canModerate: false });
  await t.list().onLoadMore();
  await settle();
  const shown = t.list().messages;
  assert.deepEqual(shown.map((m) => m.id), ["1", "3"], "the withdrawn message is not put back");
  assert.equal(shown[0].content, "new wording", "and the old wording is not restored");
  assert.ok(shown[0].editedAt, "it reads as edited, as it would on a fresh load");
});

// Added after review.
// Value: protects=a response that was served before an edit cannot put the old words back, even
// for a message this view already shows, where the held-change protection no longer applies;
// fails_when=merge lets any incoming row overwrite a held one, so a slow send response undoes an
// edit this view had already applied and nothing reports it again; why_new=the earlier fix covered only
// messages not yet loaded; seam=none; no_claim=request ordering
test("a response served before an edit cannot undo it", async () => {
  const edited = new Date("2026-11-01T00:00:00Z");
  // Both copies carry the same edit time, as two edits inside one second do:
  // only the revision can say which is newer.
  const sent = { id: "1", sequence: 1, content: "as sent", isOwn: true, images: [], editedAt: edited, revision: 1 };
  const older = { id: "0", sequence: 0, content: "older", isOwn: false, images: [], editedAt: null, revision: 0 };
  const t = thread(async (_id, cursor, _limit, direction, sinceRevision) => {
    if (!cursor) return ok({ messages: [sent], latestCursor: "1", nextCursor: "1", hasMore: true, revision: 0, canModerate: false });
    // A page served before the edit, still carrying the message as it was,
    // and the message is already on screen.
    if (direction === "older") return ok({ messages: [older, sent], hasMore: false, revision: 0, canModerate: false });
    if ((sinceRevision ?? 0) >= 4) return ok({ messages: [], hasMore: false, revision: 4, canModerate: false });
    // Another tab edited it; this view applies that.
    return ok({ messages: [], hasMore: false, revision: 4, canModerate: false,
      changed: [{ id: "1", deleted: false, revision: 2, content: "as edited", editedAt: edited }] });
  });
  await settle();
  // Draw it, so the view knows it holds that message when the edit arrives:
  // then it keeps no held change for it and the merge itself is what has to
  // refuse to go backwards.
  assert.deepEqual(t.list().messages.map((m) => m.id), ["1"]);
  t.timers[0](); await settle();
  assert.equal(t.list().messages[0].content, "as edited");

  await t.list().onLoadMore();
  await settle();
  const shown = t.list().messages;
  assert.deepEqual(shown.map((m) => m.id), ["0", "1"], "the older page still arrives");
  assert.equal(shown[1].content, "as edited", "but the newer words stay");
  assert.equal(new Date(shown[1].editedAt).getTime(), edited.getTime(), "and it still reads as edited");
});

// Added after review.
// Value: protects=an edit or deletion made in this tab outranks a page that was served before it,
// so neither the old words nor the withdrawn message come back while that page is in flight;
// fails_when=the local change keeps the pre-change revision, which the merge orders by;
// why_new=the revision became the ordering key; seam=none; no_claim=the server's revisions
test("an edit or deletion made here outranks a page served before it", async () => {
  const sent = { id: "1", sequence: 1, content: "as sent", isOwn: true, images: [], editedAt: null, revision: 0 };
  const other = { id: "2", sequence: 2, content: "theirs", isOwn: false, images: [], editedAt: null, revision: 0 };
  let olderPage = null;
  const t = thread(
    async (_id, cursor, _limit, direction) => {
      if (!cursor) return ok({ messages: [sent, other], latestCursor: "2", nextCursor: "2", hasMore: true, revision: 0, canModerate: false });
      if (direction === "older") return olderPage;
      return ok({ messages: [], hasMore: false, revision: 0, canModerate: false });
    },
    {
      officeActions: {
        editOfficeMessage: async (_office, id, content) => ok({ id, sequence: 1, content, isOwn: true, images: [],
          editedAt: new Date("2026-11-01T00:00:00Z"), revision: 1, senderId: "me", senderName: "Me", senderAvatarUrl: null,
          createdAt: new Date("2026-11-01T00:00:00Z"), readAt: null }),
        deleteOfficeMessage: async (_office, id) => ok({ id, revision: 2 }),
      },
    }
  );
  await settle();

  assert.equal(await t.list().onEdit("1", "corrected"), true);
  assert.equal(await t.list().onDelete("2"), true);
  await settle();
  assert.deepEqual(t.list().messages.map((m) => [m.id, m.content]), [["1", "corrected"]]);

  // A page that was served before either change now lands, carrying both
  // messages as they were.
  olderPage = ok({ messages: [sent, other], hasMore: false, revision: 0, canModerate: false });
  await t.list().onLoadMore();
  await settle();
  assert.deepEqual(t.list().messages.map((m) => [m.id, m.content]), [["1", "corrected"]],
    "neither the old words nor the withdrawn message come back");
});

// Added after review.
// Value: protects=what the view knows about a message only ever moves forward, so a feed entry
// from before a deletion cannot displace the record of it and let a stale page put the message
// back; fails_when=a remembered change is overwritten by an older one; why_new=this view started
// remembering local deletions, which an older feed entry could then displace; seam=none;
// no_claim=the server's feed, which is ordered
test("an older change cannot displace what the view already knows", async () => {
  const sent = { id: "1", sequence: 1, content: "as sent", isOwn: true, images: [], editedAt: null, revision: 0 };
  const editedEarlier = { id: "1", deleted: false, revision: 9, content: "edited earlier", editedAt: new Date("2026-11-01T00:00:00Z") };
  let olderPage = null;
  const t = thread(
    async (_id, cursor, _limit, direction) => {
      if (!cursor) return ok({ messages: [sent], latestCursor: "1", nextCursor: "1", hasMore: true, revision: 8, canModerate: false });
      if (direction === "older") return olderPage;
      // A poll served before the deletion: it reports the edit that came
      // before it, and nothing about the deletion.
      return ok({ messages: [], hasMore: false, revision: 9, canModerate: false, changed: [editedEarlier] });
    },
    { officeActions: { deleteOfficeMessage: async (_office, id) => ok({ id, revision: 10 }) } }
  );
  await settle();
  assert.equal(await t.list().onDelete("1"), true);
  await settle();
  assert.deepEqual(t.list().messages, []);

  // That poll lands first, carrying the older edit...
  t.timers[0](); await settle();
  assert.deepEqual(t.list().messages, [], "an edit from before the deletion brings nothing back");

  // ...and then an older page, still carrying the message itself.
  olderPage = ok({ messages: [{ ...sent, content: "edited earlier", revision: 9 }], hasMore: false, revision: 9, canModerate: false });
  await t.list().onLoadMore();
  await settle();
  assert.deepEqual(t.list().messages, [], "the message stays withdrawn");
});

// Added after review.
// Value: protects=a withdrawal of a message not yet loaded survives a long run of edits to
// messages that are, so a page still carrying it cannot put it back once the watermark has passed
// the deletion; fails_when=edits to messages on screen are remembered too and evict the
// withdrawal from a bounded store; why_new=the view began remembering every change;
// seam=none; no_claim=the bound itself
test("a remembered withdrawal is not spent by edits to messages on screen", async () => {
  // A screenful of messages, and one older one this view has not loaded.
  const onScreen = Array.from({ length: 520 }, (_, index) => ({ id: `m${index}`, sequence: index + 2,
    content: `m${index} v0`, isOwn: false, images: [], editedAt: null, revision: 0 }));
  const withdrawn = { id: "older", sequence: 1, content: "withdrawn", isOwn: false, images: [], editedAt: null, revision: 0 };
  // The withdrawal of the message not loaded, and then an edit to each
  // message that is loaded — more of them than the store can hold.
  const script = [
    { id: "older", deleted: true, revision: 1 },
    ...onScreen.map((message, index) => ({ id: message.id, deleted: false, revision: index + 2,
      content: `${message.id} v1`, editedAt: new Date("2026-11-01T00:00:00Z") })),
  ];
  const top = script[script.length - 1].revision;
  let olderPage = null;
  let view;
  const t = thread(async (_id, cursor, _limit, direction, sinceRevision) => {
    // React draws between the pages of a catch-up, which is what keeps the
    // view's idea of what it holds current; this harness only draws when
    // asked, so ask.
    view?.render();
    if (!cursor) return ok({ messages: onScreen, latestCursor: "m519", nextCursor: "m0", hasMore: true, revision: 0, canModerate: false });
    if (direction === "older") return olderPage;
    // One change per response, from the revision asked for, as the server's
    // own bounded feed does.
    const next = script.find((change) => change.revision > (sinceRevision ?? 0));
    return next
      ? ok({ messages: [], hasMore: false, revision: next.revision, canModerate: false, changed: [next] })
      : ok({ messages: [], hasMore: false, revision: top, canModerate: false });
  });
  view = t;
  await settle();

  t.timers[0]();
  for (let index = 0; index < 1200; index++) await settle();
  assert.equal(t.list().messages.at(-1).content, "m519 v1", "every on-screen edit was applied");

  // The older page, served before that withdrawal, finally lands.
  olderPage = ok({ messages: [withdrawn, ...onScreen], hasMore: false, revision: 0, canModerate: false });
  await t.list().onLoadMore();
  await settle();
  assert.equal(t.list().messages.length, onScreen.length, "the withdrawn message is still not shown");
  assert.equal(t.list().messages.some((m) => m.id === "older"), false);
});

// Added after review.
// Value: protects=an edit saved here cannot undo a newer edit this view has already applied, and a
// page is reconciled against the newest of what arrived, what is on screen and what was learned
// ahead; fails_when=either the edit response or the held-ahead branch is applied without comparing
// revisions; why_new=two tabs editing one message is the case neither earlier guard covered;
// seam=none; no_claim=the server's revisions (tests/message-edits.test.mjs)
test("a newer edit already applied survives an older answer and an older page", async () => {
  const mine = { id: "1", sequence: 1, content: "v1", isOwn: true, images: [], editedAt: null, revision: 0 };
  let slowEdit;
  let olderPage = null;
  const t = thread(
    async (_id, cursor, _limit, direction, sinceRevision) => {
      if (!cursor) return ok({ messages: [mine], latestCursor: "1", nextCursor: "1", hasMore: true, revision: 0, canModerate: false });
      if (direction === "older") return olderPage;
      if ((sinceRevision ?? 0) >= 9) return ok({ messages: [], hasMore: false, revision: 9, canModerate: false });
      // The other tab's edit, at a higher revision than the one saved here.
      return ok({ messages: [], hasMore: false, revision: 9, canModerate: false,
        changed: [{ id: "1", deleted: false, revision: 9, content: "from the other tab", editedAt: new Date("2026-11-02T00:00:00Z") }] });
    },
    { officeActions: { editOfficeMessage: async () => slowEdit } }
  );
  await settle();

  // This tab saves an edit; the answer is slow, and meanwhile the poll brings
  // the other tab's newer one.
  slowEdit = ok({ id: "1", sequence: 1, content: "from this tab", isOwn: true, images: [],
    editedAt: new Date("2026-11-01T00:00:00Z"), revision: 5, senderId: "me", senderName: "Me",
    senderAvatarUrl: null, createdAt: new Date("2026-11-01T00:00:00Z"), readAt: null });
  t.timers[0](); await settle();
  assert.equal(t.list().messages[0].content, "from the other tab");

  assert.equal(await t.list().onEdit("1", "from this tab"), true);
  await settle();
  assert.equal(t.list().messages[0].content, "from the other tab", "the older answer does not win");
  assert.equal(t.list().messages[0].revision, 9);

  // Nor does a page carrying the message as it was before either edit.
  olderPage = ok({ messages: [mine], hasMore: false, revision: 0, canModerate: false });
  await t.list().onLoadMore();
  await settle();
  assert.equal(t.list().messages[0].content, "from the other tab");
});

// Added after review.
// Value: protects=once the view has had to forget a change, it refuses a response served before
// that change rather than trusting it, so a message withdrawn while a slow page was in flight
// cannot come back for good; fails_when=a forgotten change leaves no mark and the stale page is
// merged; why_new=the store of changes is bounded; seam=none; no_claim=the bound itself
test("a response older than a forgotten change is refused, not merged", async () => {
  const onScreen = { id: "shown", sequence: 1000, content: "shown", isOwn: false, images: [], editedAt: null, revision: 0 };
  const stale = { id: "gone", sequence: 1, content: "withdrawn while loading", isOwn: false, images: [], editedAt: null, revision: 0 };
  // One withdrawal, then more changes to messages never loaded than the store
  // can hold, so the withdrawal is forgotten.
  const script = [
    { id: "gone", deleted: true, revision: 1 },
    ...Array.from({ length: 520 }, (_, index) => ({ id: `never-loaded-${index}`, deleted: true, revision: index + 2 })),
  ];
  const top = script[script.length - 1].revision;
  let olderPage = null;
  let view;
  const t = thread(async (_id, cursor, _limit, direction, sinceRevision) => {
    view?.render();
    if (!cursor) return ok({ messages: [onScreen], latestCursor: "shown", nextCursor: "shown", hasMore: true, revision: 0, canModerate: false });
    if (direction === "older") return olderPage;
    const next = script.find((change) => change.revision > (sinceRevision ?? 0));
    return next
      ? ok({ messages: [], hasMore: false, revision: next.revision, canModerate: false, changed: [next] })
      : ok({ messages: [], hasMore: false, revision: top, canModerate: false });
  });
  view = t;
  await settle();
  t.timers[0]();
  for (let index = 0; index < 1400; index++) await settle();

  // The slow page, served before all of that, finally lands.
  olderPage = ok({ messages: [stale, onScreen], hasMore: false, revision: 0, canModerate: false });
  assert.equal(await t.list().onLoadMore(), false, "it is refused");
  await settle();
  assert.deepEqual(t.list().messages.map((m) => m.id), ["shown"], "the withdrawn message is not put back");
  // And it says so, with the existing Retry beside it.
  assert.ok(nodes(t.render()).some((n) => typeof n.props?.children === "string"
    && n.props.children.includes("moved on while they were loading")));
});

// Added after review.
// Value: protects=a thread keeps catching up after the view has had to forget a change, because a
// page it cannot trust to describe its messages still carries changes that move the watermark on;
// fails_when=such a page is refused whole, which leaves the watermark where it is, so every later
// poll fetches and refuses the same page and the thread stops receiving anything at all;
// why_new=refusing those pages is new, and refusing them whole deadlocks; seam=none;
// no_claim=the server's own paging
test("catching up survives a forgotten change instead of stopping for good", async () => {
  const kept = { id: "kept", sequence: 1, content: "kept", isOwn: false, images: [], editedAt: null, revision: 0 };
  const doomed = { id: "doomed", sequence: 2, content: "delete me", isOwn: true, images: [], editedAt: null, revision: 0 };
  const fresh = { id: "fresh", sequence: 3, content: "sent while catching up", isOwn: false, images: [], editedAt: null, revision: 0 };
  // The feed is far behind: changes at revisions 1..520 to messages this view
  // has never loaded, all of them below the deletion made here at 1000.
  const behind = Array.from({ length: 520 }, (_, index) => ({ id: `never-loaded-${index}`, deleted: true, revision: index + 1 }));
  const asked = [];
  let view;
  const t = thread(
    async (_id, cursor, _limit, direction, sinceRevision) => {
      view?.render();
      if (!cursor) return ok({ messages: [kept, doomed], latestCursor: "doomed", hasMore: false, revision: 0, canModerate: false });
      asked.push(sinceRevision ?? 0);
      const next = behind.find((change) => change.revision > (sinceRevision ?? 0));
      // Capped pages, as the server's own bounded feed sends them.
      if (next) return ok({ messages: [], hasMore: false, revision: next.revision, canModerate: false, changed: [next] });
      // Caught up at last, and a message arrived while that was happening.
      return ok({ messages: [fresh], latestCursor: "fresh", hasMore: false, revision: 1000, canModerate: false });
    },
    { officeActions: { deleteOfficeMessage: async (_office, id) => ok({ id, revision: 1000 }) } }
  );
  view = t;
  await settle();

  // Withdrawn here, at a revision far above anything the feed has reached.
  assert.equal(await t.list().onDelete("doomed"), true);
  await settle();
  assert.deepEqual(t.list().messages.map((m) => m.id), ["kept"]);

  // Now catch up. The 520 changes evict that deletion, which puts the floor
  // at 1000 while the feed is still down in the hundreds.
  t.timers[0]();
  for (let index = 0; index < 2000; index++) await settle();

  assert.ok(asked.at(-1) >= 520, `the watermark kept moving, reached ${asked.at(-1)}`);
  assert.deepEqual(t.list().messages.map((m) => m.id), ["kept", "fresh"],
    "and the message that arrived meanwhile is on screen");
  assert.equal(t.list().messages.some((m) => m.id === "doomed"), false, "the withdrawn one stayed gone");
});

// Added after review, and rebuilt for the panel
// that no longer has tabs: `office` is now the single source the chat header reads.
// Value: protects=the open office thread follows its room's title, so a tenant who changes the
// sign on their own door mid-call does not leave the chat header reading the name the room had
// when they joined; fails_when=reportConnectedOffice keeps the name it was first handed;
// why_new=a sign became something you can change from inside the room; seam=none;
// no_claim=the caller side, that the call re-reports when the room's title moves
test("the open office thread follows a rename of the room it is in", async () => {
  const o = owner({ getOfficeUnreadCount: async () => ok({ unreadCount: 0 }) });
  o.render().reportConnectedOffice({ id: "A", name: "Daniel's Office", workspaceId: "ws" });
  await settle();
  o.render().openOffice({ id: "A", name: "Daniel's Office", workspaceId: "ws" });
  await settle();
  assert.equal(o.render().office.name, "Daniel's Office");

  // The same room under a new sign.
  o.render().reportConnectedOffice({ id: "A", name: "Daniel's Den", workspaceId: "ws" });
  await settle();
  assert.equal(o.render().office.id, "A", "the same room");
  assert.equal(o.render().office.name, "Daniel's Den", "under the title it goes by now");
});

// Added with the move of private messages out of the room-chat panel.
// Value: protects=the Messages column lists every conversation with what is waiting in it and
// links to that conversation's own page, and the room-chat panel stands down on those pages, so
// one chat is never floating over another; fails_when=a row becomes a panel opener again, an
// unread count stops reaching the row, or the panel keeps rendering room chat over a conversation;
// why_new=the column and the pages are new; seam=injected hooks and a fake router;
// no_claim=Next routing itself or real drawer geometry
test("the Messages column links to each conversation and the room panel stands down there", async () => {
  const waiting = [
    { id: "c1", unreadCount: 3, otherParticipant: person },
    { id: "c2", unreadCount: 0, otherParticipant: { id: "c", name: "Dana", email: "dana@example.com", avatarUrl: null } },
  ];
  // Scope-aware like the real action: the null (legacy) bucket holds none of these.
  const o = owner({ getConversationsWithUnread: async (cursor, limit, workspaceId) =>
    workspaceId === null ? ok({ conversations: [], totalUnread: 0 }) : ok({ conversations: waiting, totalUnread: 3 }) });
  await o.render().refreshUnread();
  assert.equal(o.render().totalUnread, 3);

  const h = hooks();
  const { MessagesSidebar } = load("src/components/chat/messages-sidebar.tsx", h.react, {
    "./chat-panel": { ...o.module, useChatPanel: () => o.render() },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false, useNavDrawer: () => ({ open: false, setOpen() {}, toggle() {} }) },
    "@/components/push/push-prompt": { PushPrompt: () => null },
    "@/actions/office-messages": { getChatWorkspaceMembers: async () => ok([]) },
    "next/navigation": { usePathname: () => "/chat/c1" },
  });
  // The column renders one of two views; reach into whichever it chose.
  const column = () => { h.reset(); const shell = MessagesSidebar({}); const view = shell.props.children;
    return { shell, tree: view.type(view.props) }; };
  const { shell, tree } = column();
  assert.equal(shell.props["data-nav-column"], true, "it stands where the room list stands");
  const markup = renderToStaticMarkup(tree);
  // Links, so a row is a place in the app rather than a panel to pop open.
  assert.deepEqual([...markup.matchAll(/<a [^>]*href="([^"]+)"/g)].map(([, href]) => href),
    ["/chat/c1", "/chat/c2"], "each row is a link to that conversation's page");
  assert.doesNotMatch(markup, /<button[^>]*data-chat-recipient/, "and not a panel opener");
  assert.match(markup, /<a [^>]*href="\/chat\/c1"[^>]*aria-current="page"/, "the one on screen is marked");
  assert.equal([...markup.matchAll(/aria-current="page"/g)].length, 1);
  assert.match(markup, /aria-label="Sam, Offline, 3 unread"/, "with their status and what is waiting");
  assert.match(markup, />3<\/span>/, "shown on the row too");

  // The panel is the room's chat, and a conversation page is not a room.
  const onMessages = hooks();
  const messagesPanel = load("src/components/chat/chat-panel.tsx", onMessages.react, {
    "@/actions/messages": o.dm, "@/actions/office-messages": { getOfficeUnreadCount: async () => ok({ unreadCount: 0 }) },
    "./chat-view": { ChatView: element("section") },
    "next/navigation": { usePathname: () => "/chat/c1", useRouter: () => ({ push() {} }) },
  }, { document: { visibilityState: "visible", activeElement: null }, HTMLElement: class {} });
  const value = () => { onMessages.reset(); return messagesPanel.ChatPanelProvider({ user: { ...person, id: "a" },
    workspaces: [{ id: "ws", name: "Team", slug: "team" }], children: null }).props.value; };
  value().openOffice({ id: "office", name: "Common Room", workspaceId: "ws" });
  assert.equal(value().open, false, "room chat does not float over a private conversation");
  assert.equal(value().office.id, "office", "but it is still where it was left, for the way back");
});

// Value: protects=a person's status line stands in for their address on
// their Messages row, so "At lunch" is seen before you write; fails_when=the
// row ignores the line, or loses the address when there is no line;
// why_new=status lines are new; seam=stubbed presence and recents;
// no_claim=the line's poll (status.test.mjs)
test("a Messages row shows the person's status line in place of their address", async () => {
  const waiting = [
    { id: "c1", unreadCount: 0, otherParticipant: person },
    { id: "c2", unreadCount: 0, otherParticipant: { id: "c", name: "Dana", email: "dana@example.com", avatarUrl: null } },
  ];
  const o = owner({ getConversationsWithUnread: async (cursor, limit, workspaceId) =>
    workspaceId === null ? ok({ conversations: [], totalUnread: 0 }) : ok({ conversations: waiting, totalUnread: 0 }) });
  await o.render().refreshUnread();
  const h = hooks();
  const { MessagesSidebar } = load("src/components/chat/messages-sidebar.tsx", h.react, {
    "./chat-panel": { ...o.module, useChatPanel: () => o.render() },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false, useNavDrawer: () => ({ open: false, setOpen() {}, toggle() {} }) },
    "@/components/push/push-prompt": { PushPrompt: () => null },
    "@/actions/office-messages": { getChatWorkspaceMembers: async () => ok([]) },
    "next/navigation": { usePathname: () => "/chat/c1" },
    "@/components/presence/presence-provider": { usePresence: () => ({
      statusOf: () => "online",
      lineOf: (id) => (id === person.id ? { text: "At lunch", emoji: "🍔" } : null),
    }) },
  });
  h.reset();
  const view = MessagesSidebar({}).props.children;
  const markup = renderToStaticMarkup(view.type(view.props));
  assert.match(markup, />🍔 At lunch</, "Sam's row says what Sam is doing");
  // The owner's call: a row says how someone is, never their address.
  assert.match(markup, />Online</, "Dana, with no line, shows her status");
  assert.doesNotMatch(markup, /@example\.com/, "no email on any row");
  // The row's aria-label is its whole accessible name (found in
  // review), so what a sighted user reads under the name is said there too.
  const labels = [...markup.matchAll(/aria-label="([^"]*)"/g)].map((match) => match[1]);
  assert.ok(labels.includes(`${person.name}, 🍔 At lunch`), labels.join(" | "));
  assert.ok(labels.includes("Dana, Online"), labels.join(" | "));
});

// Two views became one: the colleague list (was "New message") now carries the
// recent chats inside it, each stamped with how many days ago it last moved.
// Value: protects=one Messages list where a past chat is findable by name with
// its age shown, and a person never chatted with shows no age at all;
// fails_when=the picker and the recents split again behind a New/Back switch,
// a never-chatted row grows a date, or a chatted row stops linking to its page;
// seam=injected hooks and stubbed directory/recents, as the column test above.
test("the Messages column is one list: recent chats inside the user list, stamped with days ago", async () => {
  const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  const waiting = [{ id: "c1", unreadCount: 2, lastMessageAt: threeDaysAgo, otherParticipant: person }];
  const o = owner({ getConversationsWithUnread: async () => ok({ conversations: waiting, totalUnread: 2 }) });
  await o.render().refreshUnread();

  const h = hooks();
  const { MessagesSidebar } = load("src/components/chat/messages-sidebar.tsx", h.react, {
    "./chat-panel": { ...o.module, useChatPanel: () => o.render() },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false, useNavDrawer: () => ({ open: false, setOpen() {}, toggle() {} }) },
    "@/components/push/push-prompt": { PushPrompt: () => null },
    "@/actions/office-messages": { getChatWorkspaceMembers: async () => ok([person,
      { id: "e", name: "Noor", email: "noor@example.com", avatarUrl: null }]) },
    "next/navigation": { usePathname: () => "/chat/c1" },
  }, { document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
    window: { setInterval: () => 1, clearInterval() {}, addEventListener() {}, removeEventListener() {} } });
  const column = () => { h.reset(); const shell = MessagesSidebar({}); const view = shell.props.children;
    return view.type(view.props); };
  let tree = column();
  h.flushEffects();
  await settle();
  tree = column();
  const markup = renderToStaticMarkup(tree);

  assert.match(markup, />Messages</, "one title for the one list");
  assert.doesNotMatch(markup, /New message|Back to messages/, "no second view left to navigate to");
  assert.match(markup, /Search by name or email/, "the search stays");
  assert.match(markup, /href="\/chat\/c1"/, "the past chat still links to its page");
  assert.match(markup, /aria-label="Sam, Offline, 2 unread, last chat 3 days ago"/, "its age is announced");
  assert.equal([...markup.matchAll(/>3 days ago</g)].length, 1, "only the chatted-with person shows an age");
  assert.match(markup, /<button[^>]*data-chat-recipient[^>]*>/, "a never-chatted person is a start, not a page link");
  assert.match(markup, /Noor/, "and is in the same list");
});

// The Unread switch narrows the one list to what is waiting on you.
// Value: protects=flipping Unread hides read and never-chatted people and
// leaves exactly the unread chats; fails_when=the switch filters by
// something else (a preview, a guess) or hides the unread rows themselves;
// seam=same injected-hooks column as above.
test("the Unread switch shows only chats with unread messages", async () => {
  const waiting = [{ id: "c1", unreadCount: 2, lastMessageAt: new Date(), otherParticipant: person }];
  const o = owner({ getConversationsWithUnread: async () => ok({ conversations: waiting, totalUnread: 2 }) });
  await o.render().refreshUnread();

  const h = hooks();
  const { MessagesSidebar } = load("src/components/chat/messages-sidebar.tsx", h.react, {
    "./chat-panel": { ...o.module, useChatPanel: () => o.render() },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false, useNavDrawer: () => ({ open: false, setOpen() {}, toggle() {} }) },
    "@/components/push/push-prompt": { PushPrompt: () => null },
    "@/actions/office-messages": { getChatWorkspaceMembers: async () => ok([person,
      { id: "e", name: "Noor", email: "noor@example.com", avatarUrl: null }]) },
    "next/navigation": { usePathname: () => "/chat/c1" },
  }, { document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
    window: { setInterval: () => 1, clearInterval() {}, addEventListener() {}, removeEventListener() {} } });
  const column = () => { h.reset(); const shell = MessagesSidebar({}); const view = shell.props.children;
    return view.type(view.props); };
  let tree = column();
  h.flushEffects();
  await settle();
  tree = column();
  assert.match(renderToStaticMarkup(tree), /Noor/, "everyone is listed while the switch is off");

  const toggle = nodes(tree).find((n) => n.props.role === "switch");
  assert.ok(toggle, "the Unread switch is there");
  assert.equal(toggle.props["aria-checked"], false, "and starts off");
  toggle.props.onClick();
  tree = column();
  const filtered = renderToStaticMarkup(tree);
  assert.equal(nodes(tree).find((n) => n.props.role === "switch").props["aria-checked"], true);
  assert.match(filtered, /Sam/, "the unread chat stays");
  assert.doesNotMatch(filtered, /Noor/, "a read, never-chatted colleague is hidden");
});

// Added after review of the call hoist.
// Value: protects=a tab that is out of a room it still means to be in always has something to
// press, so a disconnect can never leave the office page on "Connecting…" for good — there is no
// Retry without a refusal, no Leave (the floor's button is unmounted and the mini call only
// renders while connected), and no effect left to re-run; fails_when=only enumerated
// DisconnectReasons set a refusal, so a reason-less disconnect (a LiveKit restart) falls through
// every branch; why_new=the connection now outlives the page that used to be remounted out of
// this state; seam=fake Room and injected hooks; no_claim=which reasons LiveKit really sends
test("a disconnect with no reason still leaves a way out", async () => {
  for (const reason of [undefined, REASON.UNKNOWN_REASON, 99]) {
    const c = callProvider();
    await c.pump(2);
    c.value().join({ id: "a", name: "Common Room", workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
    await c.pump();
    assert.equal(c.value().connected, true, `joined before ${String(reason)}`);

    c.room().joined = null;
    c.room().handlers.disconnected(reason);
    const after = c.value();
    assert.equal(after.connected, false);
    assert.equal(after.refusal?.officeId, "a", `a reason of ${String(reason)} must say something`);
    assert.equal(after.refusal?.kind, "error");
    assert.equal(after.connecting, false, "and must not read as still on the way in");

    // And Retry gets the office back.
    c.value().retry();
    await c.pump();
    assert.equal(c.value().connected, true, `retry recovers from ${String(reason)}`);
  }
});

// Added after review of the call hoist.
// Value: protects=walking from one office into another lands you in the second one, and putting
// the first connection down on the way is not mistaken for the person pressing Leave;
// fails_when=the provider's own disconnect runs the leave path, which ends the call, clears the
// office and refuses the room you were walking into; why_new=one Room now serves the whole tab,
// so a switch is a disconnect followed by a connect rather than one component replacing another;
// seam=a fake Room that no-ops a connect while connected, as livekit-client does;
// no_claim=the overlap this queue also guards against — a connect issued while the disconnect
// before it is still in flight — which needs real async scheduling this harness cannot express
// (it re-runs every effect on every flush, so a stuck state heals itself); that one was checked
// in a browser instead
test("walking into another office lands there, and is not read as leaving", async () => {
  const c = callProvider();
  await c.pump(2);
  const office = (id, name) => ({ id, name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  c.value().join(office("a", "Common Room"));
  await c.pump();
  assert.equal(c.room().joined, "token-office-a");

  c.value().join(office("b", "Theater"));
  await c.pump();
  assert.equal(c.room().joined, "token-office-b", "the second room is the one we are in");
  assert.equal(c.value().connected, true);
  assert.equal(c.value().office.id, "b");
  assert.equal(c.value().refusal, null, "and putting the first one down is not a refusal");
  assert.equal(c.value().connecting, false, "nor is it a spinner that never ends");
});

// Added after review of the call hoist.
// Value: protects=knocking at a door that says no costs you nothing — the call you are already
// in is still yours, and the mini call still names it; fails_when=the tab puts its connection
// down as soon as it is pointed at another office, before that office has produced a token, so a
// closed door leaves you knocking from no call at all; why_new=the call outlives navigation now,
// so walking up to a door is no longer the same thing as leaving the room you are in — the
// server has always checked the door before touching LiveKit for exactly this reason;
// seam=a fake Room and a token fetch that refuses; no_claim=the server's door rules (tests/doors.test.mjs)
test("a door that says no does not cost you the call you are in", async () => {
  const c = callProvider({
    tokens: async (room) => {
      if (room === "office-shut") throw new TokenRefused(403, "closed");
      return `token-${room}`;
    },
  });
  await c.pump(2);
  const office = (id, name) => ({ id, name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  c.value().join(office("a", "Common Room"));
  await c.pump();
  assert.equal(c.value().joined?.id, "a");

  // Walk up to a closed door.
  c.value().join(office("shut", "Alex"));
  await c.pump();
  const after = c.value();
  assert.equal(after.refusal?.kind, "closed", "the door answered");
  assert.equal(after.refusal?.officeId, "shut");
  assert.equal(after.office?.id, "shut", "and that is the page we are on");
  assert.equal(after.joined?.id, "a", "but we are still in the room we were in");
  assert.equal(after.connected, true);
  assert.equal(c.room().joined, "token-office-a", "the connection was never put down");

  // And walking back in is not a rejoin: it is the room we never left.
  c.value().join(office("a", "Common Room"));
  await c.pump();
  assert.equal(c.value().joined?.id, "a");
  assert.equal(c.room().log.filter((entry) => entry === "disconnect").length, 0, "nothing was ever disconnected");
});

// Added after review of the call hoist.
// Value: protects=a connection that finishes after the tab has looked somewhere else is still
// adopted as the room this tab is in, so it has a name, a Leave button and audio;
// fails_when=the Connected event is dropped because the pointer moved, which leaves the tab a
// participant in a room it cannot see, hear, or leave, and which no later step ever puts down —
// going back to that room then sits on "Connecting…" for good, because it is already connected;
// why_new=an earlier fix made "the office this tab is pointed at" and "the office it is in" two
// different things, and only one of them can own a connection; seam=a fake Room whose handshake
// the test releases by hand; no_claim=livekit-client's real handshake timing
test("a connection that lands late is still the room you are in", async () => {
  let release;
  class SlowRoom extends FakeRoom {
    async connect(_url, token) {
      this.log.push(`connect:${token}`);
      if (this.joined) return;
      await new Promise((resolve) => { release = resolve; });
      this.joined = token;
      this.handlers.connected?.();
    }
  }
  const c = callProvider({
    RoomClass: SlowRoom,
    tokens: async (room) => {
      if (room === "office-shut") throw new TokenRefused(403, "closed");
      return `token-${room}`;
    },
  });
  await c.pump(2);
  const office = (id, name) => ({ id, name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });

  // Walk into X; its handshake is still in flight.
  c.value().join(office("x", "Common Room"));
  await c.pump();
  assert.equal(c.value().joined, null, "not in it yet");

  // Look at a closed door while that is happening.
  c.value().join(office("shut", "Alex"));
  await c.pump();
  assert.equal(c.value().refusal?.kind, "closed");

  // Now X lets us in. The tab is in X, whatever page it is looking at.
  release();
  await c.pump();
  assert.equal(c.value().joined?.id, "x", "the room we are in owns the connection");
  assert.equal(c.value().joined?.name, "Common Room");
  assert.equal(c.value().connected, true, "so it can be seen, heard and left");

  // And walking back to X is not a join that can never finish.
  c.value().join(office("x", "Common Room"));
  await c.pump();
  assert.equal(c.value().joined?.id, "x");
  assert.equal(c.value().connecting, false, "no spinner over a room we are already in");
});

// Added from a read of the finished provider, after the review rounds.
// Value: protects=pressing Leave really leaves, and takes nothing else with it: the page being
// looked at keeps both its pointer and its own answer; fails_when="did this tab get in" is a
// flag that pointing at another office resets, so Leave is mistaken for a connection that never
// came up — or leaving one room clears the pointer to another, stranding the page on screen
// with no attempt and nothing to show;
// why_new=`office` and `joined` became two things, so an attempt on one can be reset while the
// other is live; seam=fake Room, fake token fetch; no_claim=the Leave button's own wiring
test("leaving really leaves, even while another office is refusing", async () => {
  const c = callProvider({
    tokens: async (room) => {
      if (room === "office-shut") throw new TokenRefused(403, "closed");
      return `token-${room}`;
    },
  });
  await c.pump(2);
  const office = (id, name) => ({ id, name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  c.value().join(office("a", "Common Room"));
  await c.pump();
  c.value().join(office("shut", "Alex"));
  await c.pump();
  assert.equal(c.value().joined?.id, "a", "still in the room we were in");
  assert.equal(c.value().refusal?.officeId, "shut");

  // Leave, from the mini call that is showing the room we are still in.
  await c.room().disconnect();
  await c.pump();
  const after = c.value();
  assert.equal(after.joined, null, "the call is over");
  assert.notEqual(after.refusal?.officeId, "a", "leaving is not a failure to connect");
  // The page being looked at keeps its own attempt: leaving the room you are
  // in is not an answer about the door you are standing at.
  assert.equal(after.office?.id, "shut", "the tab is still pointed where it was");
  assert.deepEqual(after.refusal, { officeId: "shut", kind: "closed" }, "with its own answer intact");
});

// Added after review of the call hoist.
// Value: protects=the one refusal slot belongs to the page on screen, so a room nobody is
// looking at cannot write into it; fails_when=a drop of the room you are still in, or a
// handshake that fails long after you walked away, stamps its own refusal over the answer the
// page was showing — the page then matches no refusal, falls back to "Connecting…", and its
// ticket has been thrown away by the same path, so nothing ever recovers it;
// why_new=`office` and `joined` became two things, so two rooms can have something to say at
// once; seam=fake Room, fake token fetch; no_claim=how the refusals are worded
test("only the office on screen can write to the refusal", async () => {
  const c = callProvider({
    tokens: async (room) => {
      if (room === "office-shut") throw new TokenRefused(403, "closed");
      return `token-${room}`;
    },
  });
  await c.pump(2);
  const office = (id, name) => ({ id, name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  c.value().join(office("a", "Common Room"));
  await c.pump();
  c.value().join(office("shut", "Alex"));
  await c.pump();
  assert.deepEqual(c.value().refusal, { officeId: "shut", kind: "closed" });

  // The room we are still in drops out from under us, while we are reading
  // the answer from a door somewhere else. Read the result without flushing
  // effects again: this harness re-runs every effect on every flush, so the
  // door would simply refuse a second time and paper over the damage.
  c.room().joined = null;
  c.room().handlers.disconnected(REASON.PARTICIPANT_REMOVED);
  const after = c.value();
  assert.equal(after.joined, null, "the call is over");
  assert.deepEqual(after.refusal, { officeId: "shut", kind: "closed" },
    "but the page on screen still has its own answer");
  assert.equal(after.connecting, false, "and is not left waiting on one");
});

// Added after review of the call hoist.
// Value: protects=a session ended from another tab is an answer about one room, so it cannot be
// left lying around to answer for the next one; fails_when=it is a bare flag, which a disconnect
// that doubles as this provider's own room switch consumes without clearing — the next room then
// treats its first disconnect as somebody else taking over, records nothing, leaves nothing to
// press, and a deliberate Leave there reads as nothing at all; why_new=one Disconnected event
// can be both a supersede and a switch, which only became possible once one Room served the
// whole tab; seam=fake Room, fake token fetch; no_claim=the server's eviction (tests/livekit.test.mjs)
test("a supersede answers for its own room and no other", async () => {
  const c = callProvider();
  await c.pump(2);
  const office = (id, name) => ({ id, name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  c.value().join(office("a", "Common Room"));
  await c.pump();

  // The server ends A's session from another tab, and this tab's own switch
  // to B puts the connection down first, consuming the one disconnect.
  c.runtime().props.onSuperseded();
  c.value().join(office("b", "Theater"));
  await c.pump();
  assert.equal(c.value().joined?.id, "b", "B is where we end up");

  // B's own ending must be B's to describe.
  c.room().joined = null;
  c.room().handlers.disconnected(REASON.PARTICIPANT_REMOVED);
  const after = c.value();
  assert.deepEqual(after.refusal, { officeId: "b", kind: "removed" },
    "A's supersede does not answer for B");
  assert.equal(after.connecting, false, "and B is not left waiting");
});

// Added after review of the call hoist.
// Value: protects=coming back to a room always asks its door again, because a door is only ever
// checked when a token is issued; fails_when=the ticket outlives the attempt that fetched it, so
// returning to a room reconnects on the old token in the same commit that starts the fresh
// request — admitting you past a door that has closed since; why_new=the ticket was the last
// piece of shared state without an owner; seam=a token fetch that counts its calls and can start
// refusing; no_claim=the server's door rules (tests/doors.test.mjs)
test("coming back to a room asks its door again", async () => {
  let shut = false;
  const asked = [];
  const c = callProvider({
    tokens: async (room) => {
      asked.push(room);
      if (room === "office-a" && shut) throw new TokenRefused(403, "closed");
      if (room === "office-c") throw new TokenRefused(403, "closed");
      return `token-${room}`;
    },
  });
  await c.pump(2);
  const office = (id, name) => ({ id, name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  c.value().join(office("a", "Common Room"));
  await c.pump();
  assert.equal(c.value().joined?.id, "a");

  // Walk to a closed door elsewhere, then lose the room we were in.
  c.value().join(office("c", "Alex"));
  await c.pump();
  c.room().joined = null;
  c.room().handlers.disconnected(REASON.PARTICIPANT_REMOVED);
  await c.pump();
  assert.equal(c.value().joined, null, "out of the first room");

  // Its tenant shuts the door while we are away. Going back must be refused.
  shut = true;
  const before = asked.length;
  c.value().join(office("a", "Common Room"));
  await c.pump();
  assert.ok(asked.length > before, "it asked again rather than reusing what it had");
  assert.equal(c.value().joined, null, "and was not let in");
  assert.deepEqual(c.value().refusal, { officeId: "a", kind: "closed" });
  assert.equal(c.room().joined, null, "no connection was made on the old token");
});

// Added after review of the call hoist.
// Value: protects=a room you are in keeps its floor: nothing asks its door again on your way
// back, and nothing it might answer can replace a call that never ended;
// fails_when=returning to a live room refetches a token it does not need and writes that
// request's failure — a blip, or a door closed since you joined, which ends admissions but not
// your connection — as a refusal over the floor, with a Retry that fails the same way while your
// audio is still live; why_new=the mini call made "go back to the room you are in" an ordinary
// move; seam=a token fetch that counts calls and refuses on demand; no_claim=LiveKit's own state
test("a room you are in is not asked for a ticket it does not need", async () => {
  let shut = false;
  const asked = [];
  const c = callProvider({
    tokens: async (room) => {
      asked.push(room);
      if (room === "office-a" && shut) throw new TokenRefused(403, "closed");
      if (room === "office-c") throw new TokenRefused(403, "closed");
      return `token-${room}`;
    },
  });
  await c.pump(2);
  const office = (id, name) => ({ id, name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  c.value().join(office("a", "Common Room"));
  await c.pump();
  assert.equal(c.value().joined?.id, "a");

  // Look at a closed door, still in A, then walk back into A. Its door has
  // shut behind us, which ends admissions but not the call we are already in.
  c.value().join(office("c", "Alex"));
  await c.pump();
  shut = true;
  c.value().join(office("a", "Common Room"));
  await c.pump();

  // Counted for this room only: the harness re-runs every effect on every
  // flush, so the office we were merely looking at keeps asking on its own.
  assert.deepEqual(asked.filter((room) => room === "office-a"), ["office-a"],
    "a connection that is up needs no ticket");
  assert.equal(c.value().joined?.id, "a", "and the call is still ours");
  assert.equal(c.value().refusal, null, "with nothing refused over its floor");
  assert.equal(c.room().joined, "token-office-a", "on the connection we never left");
});

// Added when the sign-on-the-door feature (master) met the hoisted call (this branch).
// Value: protects=the caller side of a mid-call rename — the room's chat header follows the sign
// a tenant changes from the room header, because the call hands the panel its room again
// whenever that room's title moves; fails_when=the panel is told only on Connected, which
// happens once per connection, so the header keeps the name the room had when it was joined;
// why_new=the report used to live in OfficeRoom, which re-ran on its own props; the call now
// owns it and outlives the page; seam=fake Room and token fetch;
// no_claim=that an unchanged title is not re-reported — that is React comparing the effect's
// dependencies, and this harness re-runs every effect on every flush; nor the panel side
// (covered by "the open office thread follows a rename of the room it is in")
test("the call hands the panel its room again when the room's title moves", async () => {
  const reported = [];
  const c = callProvider({ onConnectedOffice: (office) => reported.push(office.name) });
  await c.pump(2);
  const sign = (name) => ({ id: "a", name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  c.value().join(sign("Daniel's Office"));
  await c.pump();
  assert.equal(reported.at(-1), "Daniel's Office", "told which room on the way in");

  // The tenant changes the sign on their own door, mid-call. The page
  // re-states its labels; the room is the same room.
  c.value().join(sign("Daniel's Den"));
  await c.pump();
  assert.equal(c.value().joined?.id, "a", "still the same room");
  assert.equal(c.value().joined?.name, "Daniel's Den", "under its new title");
  assert.equal(reported.at(-1), "Daniel's Den", "and the panel is told that title");
});

// Added after review.
// Value: protects=a refusal that arrives by losing the connection stays put, so "You're in this
// room in another tab" and "Rejoin" are things a person can actually press;
// fails_when=clearing `joined` is itself taken as a reason to fetch a token, which it became
// when the fetch learned to skip a room already joined — the tab then takes the call straight
// back, two tabs take it off each other for as long as both are open, and each fresh token also
// ends the other tab's call; why_new=the skip is new; seam=fake Room and token fetch;
// no_claim=LiveKit's own duplicate-identity handling (tests/livekit.test.mjs)
test("a room taken by another tab is not taken straight back", async () => {
  const asked = [];
  const c = callProvider({ tokens: async (room) => { asked.push(room); return `token-${room}`; } });
  await c.pump(2);
  c.value().join({ id: "a", name: "Common Room", workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  await c.pump();
  assert.equal(c.value().joined?.id, "a");
  const before = asked.length;

  // Another tab takes the room: LiveKit ends this session for it.
  c.room().joined = null;
  c.room().handlers.disconnected(REASON.DUPLICATE_IDENTITY);
  await c.pump();

  assert.deepEqual(c.value().refusal, { officeId: "a", kind: "otherTab" }, "it says who has it");
  assert.equal(c.value().joined, null, "and we are out of it");
  assert.equal(asked.length, before, "without going straight back for another token");
  assert.equal(c.room().joined, null, "or another connection");

  // Use this tab: now it asks again, because the person said so.
  c.value().retry();
  await c.pump();
  assert.ok(asked.length > before, "retry is what asks");
  assert.equal(c.value().joined?.id, "a", "and takes it back");
});

// A provider over two workspaces with a path the test can move, for the
// review findings about state that outlives the page it was captured on.
function panelWorld({ dmActions = {}, path = "/workspace/team/chat" } = {}) {
  const h = hooks();
  let currentPath = path;
  const dm = { getConversationsWithUnread: async () => ok({ conversations: [], totalUnread: 0 }), getWorkspaceDmUnread: async () => ok({}),
    getOrCreateConversation: async () => ok({ id: "thread", otherParticipant: person }),
    sendDirectMessage: async () => ok({ id: "sent", conversationId: "thread" }), ...dmActions };
  const mod = load("src/components/chat/chat-panel.tsx", h.react, {
    "@/actions/messages": dm,
    "@/actions/office-messages": { getOfficeUnreadCount: async () => ok({ unreadCount: 0 }) },
    "./chat-view": { ChatView: element("section") },
    "next/navigation": { usePathname: () => currentPath, useRouter: () => ({ push: (href) => pushed.push(href) }) },
  }, { document: { visibilityState: "visible", activeElement: null, documentElement: { style: { setProperty() {} } }, addEventListener() {}, removeEventListener() {} },
    window: { setInterval: () => 1, clearInterval() {}, addEventListener() {}, removeEventListener() {} }, HTMLElement: class {} });
  const pushed = [];
  const value = () => { h.reset(); return mod.ChatPanelProvider({ user: { ...person, id: "a" }, workspaces: [
    { id: "wsA", name: "Team", slug: "team" }, { id: "wsB", name: "Club", slug: "club" }], children: null }).props.value; };
  return { h, dm, value, pushed, setPath: (next) => { currentPath = next; }, flush: () => h.flushEffects() };
}
const settleTimes = async (n = 6) => { for (let i = 0; i < n; i++) await settle(); };

// Value: protects=legacy DM memory is attributed only to an explicitly visited workspace;
// fails_when=the directory fallback is mistaken for a workspace visit;
// why_new=the DM view harness cannot prove provider visit-state semantics; seam=none;
// no_claim=React transition scheduling
test("legacy DM memory uses a visited workspace rather than the directory fallback", () => {
  const w = panelWorld({ path: "/chat/legacy" });
  assert.equal(w.value().directoryWorkspace.id, "wsA");
  assert.equal(w.value().lastVisitedWorkspaceId, null);
  w.setPath("/workspace/club/chat");
  assert.equal(w.value().lastVisitedWorkspaceId, "wsB");
  w.setPath("/chat/legacy");
  assert.equal(w.value().lastVisitedWorkspaceId, "wsB");
});

// Value: protects=notification and recipient navigation supersede a pending remembered DM;
// fails_when=the real provider callback pushes a choice and the old page then replaces it;
// why_new=DOM-event and unmount fixtures miss service-worker navigation; seam=none;
// no_claim=browser service-worker transport or React scheduling
test("a notification or recipient selection wins before the Messages index unmounts", async () => {
  for (const url of ["/workspace/team/chat/notification-thread", undefined]) {
    const w = panelWorld();
    const chat = w.value();
    const effects = [], replaced = [];
    let finish;
    const document = { addEventListener() {}, removeEventListener() {} };
    const window = { location: { href: "http://localhost/workspace/team/chat" }, addEventListener() {}, removeEventListener() {} };
    const { NoConversation } = load("src/app/(main)/workspace/[workspaceSlug]/chat/no-conversation.tsx", { ...React, useEffect: fn => effects.push(fn) }, {
      "next/navigation": { useRouter: () => ({ replace: href => replaced.push(href) }) },
      "@/actions/messages": { getConversation: () => new Promise(resolve => { finish = resolve; }) },
      "@/lib/last-conversation": { readLastConversation: () => "saved-old", forgetConversation() {} },
      "@/components/chat/chat-panel": { useChatPanel: () => chat, conversationPath: (slug, id) => `/workspace/${slug}/chat/${id}` },
      "@/components/layout/nav-drawer": { useNavDrawer: () => ({ setOpen() {} }) },
    }, { document, window, Element: class {} });
    NoConversation();
    const cleanups = effects.map(fn => fn());
    assert.equal(await chat.openDM("b", url), true);
    finish(ok({ id: "saved-old", workspaceId: "wsA" }));
    await settle();
    assert.equal(w.pushed.length, 1);
    assert.deepEqual(replaced, [], "the old restore cannot override the actual provider's new navigation");
    cleanups.forEach(fn => fn?.());
  }
});

// Value: protects=notification navigation releases a superseded recipient's busy state;
// fails_when=new-conversation controls stay disabled after the old lookup settles;
// why_new=notification versus saved-thread tests never start a recipient lookup; seam=none;
// no_claim=browser notification transport
test("a notification releases a pending recipient lookup without replaying its result", async () => {
  for (const result of [ok({ id: "old-thread", otherParticipant: person }), unavailable]) {
    let finish;
    const w = panelWorld({ dmActions: { getOrCreateConversation: () => new Promise(resolve => { finish = resolve; }) } });
    const chat = w.value();
    w.flush();
    const pending = chat.openDM("b");
    assert.equal(w.value().openingDM, "b");
    await chat.openDM("c", "/workspace/team/chat/notification-thread");
    assert.equal(w.value().openingDM, null, "superseding the lookup enables new-conversation controls immediately");
    w.setPath("/workspace/team/chat/notification-thread"); w.value(); w.flush();
    finish(result);
    assert.equal(await pending, false);
    assert.equal(w.value().openingDM, null);
    assert.equal(w.value().navigationError, null, "a superseded failure cannot replace the notification's state");
    assert.deepEqual(w.pushed, ["/workspace/team/chat/notification-thread"]);
  }
});

// Found in review: a refresh captured workspace A's scope, then published
// A's conversations after the person had moved to workspace B.
test("a recents refresh that lands after a workspace switch does not install the old workspace", async () => {
  let releaseA; let releaseB;
  const convA = { id: "cA", unreadCount: 1, lastMessageAt: new Date(), otherParticipant: person };
  const convB = { id: "cB", unreadCount: 0, lastMessageAt: new Date(), otherParticipant: { id: "e", name: "Noor", email: "noor@example.com", avatarUrl: null } };
  const w = panelWorld({ dmActions: { getConversationsWithUnread: async (cursor, limit, workspaceId) => {
    if (workspaceId === "wsA") return new Promise((resolve) => { releaseA = () => resolve(ok({ conversations: [convA], totalUnread: 1 })); });
    if (workspaceId === "wsB") return new Promise((resolve) => { releaseB = () => resolve(ok({ conversations: [convB], totalUnread: 0 })); });
    return ok({ conversations: [], totalUnread: 0 });
  } } });
  const pending = w.value().refreshUnread();
  w.setPath("/workspace/club/chat");
  w.value(); w.flush();
  releaseA();
  await pending;
  await settleTimes();
  assert.deepEqual(w.value().recents.map((c) => c.id), [], "the old workspace's threads are never installed");
  releaseB();
  await settleTimes();
  assert.deepEqual(w.value().recents.map((c) => c.id), ["cB"], "then the workspace on screen lands");
});

// Found in review: pre-scoping threads (workspaceId null) never entered
// recents or the unread total once lists became workspace-scoped.
test("pre-scoping threads still count toward unread and stay listed", async () => {
  const legacy = { id: "legacy1", workspaceId: null, unreadCount: 4, lastMessageAt: new Date(), otherParticipant: person };
  const team = { id: "cT", workspaceId: "wsA", unreadCount: 1, lastMessageAt: new Date(), otherParticipant: { id: "e", name: "Noor", email: "noor@example.com", avatarUrl: null } };
  const w = panelWorld({ dmActions: { getConversationsWithUnread: async (cursor, limit, workspaceId) =>
    workspaceId === null ? ok({ conversations: [legacy], totalUnread: 4 })
      : workspaceId === "wsA" ? ok({ conversations: [team], totalUnread: 1 })
        : ok({ conversations: [], totalUnread: 0 }) } });
  await w.value().refreshUnread();
  const after = w.value();
  assert.equal(after.totalUnread, 5, "legacy unread joins the total");
  assert.deepEqual(new Set(after.recents.map((c) => c.id)), new Set(["cT", "legacy1"]), "and the thread stays listed");
});

// Found in review: a person draft resolved its workspace at send time, so
// writing in one workspace and sending from another split the history.
test("a person draft is sent to the workspace it was written in", async () => {
  const sent = [];
  const w = panelWorld({ dmActions: { sendDirectMessage: async (...args) => { sent.push(args); return ok({ id: "m1", conversationId: "thread" }); } } });
  w.value().editDraft({ kind: "person", id: "b" }, "for the team");
  w.setPath("/workspace/club/chat");
  w.value(); w.flush();
  await w.value().sendDraft({ kind: "person", id: "b" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0][4], "wsA", "the workspace recorded when the draft was written");
});

// Found in review: the merged list kept the previous workspace's people
// when the new workspace's directory failed to load.
test("the Messages list drops the previous workspace's people when the directory fails", async () => {
  const h = hooks();
  let workspace = { id: "wsA", name: "Team", slug: "team" };
  const chat = { totalUnread: 0, recents: [], summaryError: null, summaryLoading: false, navigationError: null,
    hasMoreRecents: false, visibleDM: null, openingDM: null, typistsFor: () => [],
    openDM: async () => true, retryUnread() {}, loadMoreRecents() {}, cancelOpenDM() {},
    get directoryWorkspace() { return workspace; } };
  const { MessagesSidebar } = load("src/components/chat/messages-sidebar.tsx", h.react, {
    "./chat-panel": { useChatPanel: () => chat, TypingDots: element("span"), conversationPath: (slug, id) => `/workspace/${slug}/chat/${id}` },
    "@/components/layout/nav-drawer": { useDrawerHidden: () => false, useNavDrawer: () => ({ open: false, setOpen() {}, toggle() {} }) },
    "@/components/push/push-prompt": { PushPrompt: () => null },
    "@/actions/office-messages": { getChatWorkspaceMembers: async (id) => { if (id === "wsA") return ok([person]); throw new Error("down"); } },
    "next/navigation": { usePathname: () => "/workspace/team/chat" },
  }, { document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
    window: { setInterval: () => 1, clearInterval() {}, addEventListener() {}, removeEventListener() {} } });
  const column = () => { h.reset(); const shell = MessagesSidebar({ workspaceSlug: "team" }); const view = shell.props.children;
    return view.type(view.props); };
  let tree = column();
  h.flushEffects();
  await settle();
  tree = column();
  assert.match(renderToStaticMarkup(tree), /Sam/, "Team's people listed first");

  workspace = { id: "wsB", name: "Club", slug: "club" };
  tree = column();
  h.flushEffects();
  await settle();
  tree = column();
  const markup = renderToStaticMarkup(tree);
  assert.doesNotMatch(markup, /Sam/, "the old workspace's people are gone");
  assert.match(markup, /could not be loaded/, "with the failure shown instead");
});

// Found in review: DM-page drafts were keyed by person alone, so a draft written
// in workspace A's thread surfaced in workspace B's popup and sent there.
test("a draft written in one workspace's thread stays out of the other workspace", async () => {
  const sent = [];
  const w = panelWorld({ dmActions: { sendDirectMessage: async (...args) => { sent.push(args); return ok({ id: "m1", conversationId: "thread" }); } } });
  w.value().editDraft({ kind: "dm", id: "cA", person, workspaceId: "wsA" }, "for the team thread");
  // The same colleague's popup in workspace B must not see or send it.
  const refused = await w.value().sendDraft({ kind: "person", id: "b", workspaceId: "wsB" });
  assert.equal(refused.success, false, "nothing to send from B's popup");
  assert.equal(sent.length, 0, "and nothing was sent anywhere");
  await w.value().sendDraft({ kind: "person", id: "b", workspaceId: "wsA" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0][4], "wsA", "sending from A's side lands in A");
});

// Found in review: a push click named a conversation, but openDM resolved a new
// thread by person in whatever workspace was on screen.
test("a notification click opens the conversation it names, not a new thread", async () => {
  let created = 0;
  const w = panelWorld({ dmActions: { getOrCreateConversation: async () => { created++; return ok({ id: "brand-new", otherParticipant: person }); } } });
  assert.equal(await w.value().openDM("b", "/chat/legacy1"), true);
  assert.equal(created, 0, "no thread is resolved by person");
  assert.deepEqual(w.pushed, ["/chat/legacy1"], "the named conversation opens");
});

// Found in review: the legacy bucket's cursor was discarded, so legacy threads
// past the first page could never be listed.
test("older legacy threads page in with the rest", async () => {
  const legacy1 = { id: "legacy1", workspaceId: null, unreadCount: 0, lastMessageAt: new Date(), otherParticipant: person };
  const legacy2 = { id: "legacy2", workspaceId: null, unreadCount: 1, lastMessageAt: new Date(), otherParticipant: person };
  const w = panelWorld({ dmActions: { getConversationsWithUnread: async (cursor, limit, workspaceId) =>
    workspaceId === null
      ? cursor === "L2" ? ok({ conversations: [legacy2], totalUnread: 1 }) : ok({ conversations: [legacy1], totalUnread: 1, nextCursor: "L2" })
      : ok({ conversations: [], totalUnread: 0 }) } });
  await w.value().refreshUnread();
  assert.deepEqual(new Set(w.value().recents.map((c) => c.id)), new Set(["legacy1", "legacy2"]));
});

// Found in review: recents were untagged, so the workspace just left stayed on
// screen in the new workspace's Messages list until the next poll.
// The legacy bucket must expose its own cursor through Load older: with a
// full first page, older legacy threads are reachable instead of stopping
// at the first 100-thread request.
test("a full legacy first page offers and loads older legacy threads", async () => {
  const makeLegacy = (n) => ({ id: `legacy${n}`, workspaceId: null, unreadCount: 0,
    lastMessageAt: new Date(), otherParticipant: person });
  const firstPage = Array.from({ length: 20 }, (_, i) => makeLegacy(i + 1));
  const w = panelWorld({ dmActions: { getConversationsWithUnread: async (cursor, limit, workspaceId) =>
    workspaceId === null
      ? cursor === "L2"
        ? ok({ conversations: [makeLegacy(21)], totalUnread: 0 })
        : ok({ conversations: firstPage, totalUnread: 0, nextCursor: "L2" })
      : ok({ conversations: [], totalUnread: 0 }) } });
  await w.value().refreshUnread();
  assert.equal(w.value().recents.length, 20);
  assert.equal(w.value().hasMoreRecents, true, "the legacy cursor keeps Load older available");
  w.value().loadMoreRecents();
  await settleTimes();
  assert.ok(w.value().recents.some((conversation) => conversation.id === "legacy21"), "the next legacy page loads");
  assert.equal(w.value().hasMoreRecents, false);
});

test("recents from the workspace just left are not shown", async () => {
  const convA = { id: "cA", workspaceId: "wsA", unreadCount: 1, lastMessageAt: new Date(), otherParticipant: person };
  const w = panelWorld({ dmActions: { getConversationsWithUnread: async (cursor, limit, workspaceId) =>
    workspaceId === "wsA" ? ok({ conversations: [convA], totalUnread: 1 }) : ok({ conversations: [], totalUnread: 0 }) } });
  await w.value().refreshUnread();
  assert.deepEqual(w.value().recents.map((c) => c.id), ["cA"], "listed while in Team");
  w.setPath("/workspace/club/chat");
  assert.deepEqual(w.value().recents.map((c) => c.id), [], "hidden the moment Club is on screen");
});

// Value: protects=noise suppression's `callEnds` signal counts real call ends only: walking into
// another office leaves it alone (so the engine keeps its AudioContext, its loaded model and a
// "paused" verdict across the switch), while Leave and a dropped connection each bump it once;
// fails_when=the bump moves above the switching early return in handleDisconnected (every room
// switch would close the context and reload the model), or a real end stops bumping it (the
// context and a stale "paused" would outlive the call); why_new=the only tests of callEnds were
// none: tests/noise-suppression.test.mjs drives the engine's endCall directly; seam=none (the
// existing callProvider harness); no_claim=what the runtime does with the count (next test)
test("noise suppression's call-ends signal ignores a room switch and counts Leave and a drop", async () => {
  const c = callProvider();
  await c.pump(2);
  const office = (id, name) => ({ id, name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  c.value().join(office("a", "Common Room"));
  await c.pump();
  assert.equal(c.runtime().props.callEnds, 0, "joining is not an ending");

  c.value().join(office("b", "Theater"));
  await c.pump();
  assert.equal(c.room().joined, "token-office-b");
  assert.equal(c.runtime().props.callEnds, 0, "putting room a down on the way to b is not the call ending");

  await c.room().disconnect();
  await c.pump();
  assert.equal(c.value().joined, null);
  assert.equal(c.runtime().props.callEnds, 1, "Leave ends the call");

  c.value().join(office("a", "Common Room"));
  await c.pump();
  assert.equal(c.value().joined?.id, "a");
  c.room().joined = null;
  c.room().handlers.disconnected(REASON.ROOM_DELETED);
  await c.pump();
  assert.equal(c.runtime().props.callEnds, 2, "a dropped connection ends it too");
});

// Value: protects=the voice panel carries the noise suppression status from the runtime to the mic
// menu and carries the switch back: a status change alone is published, the same state twice is
// still deduplicated, a fresh panel and a reset read "off", and setNoiseSuppression reaches the
// registered controls; fails_when=publishState's equality check skips noiseSuppression (the menu
// would sit on "Getting ready…" for the whole call), or setNoiseSuppression is not forwarded (the
// switch does nothing); why_new=no test loaded voice-panel-context.tsx; seam=none (hook harness);
// no_claim=React re-render scheduling, or the runtime that calls publishState
test("voice panel publishes a noise suppression status change and forwards the switch", () => {
  const h = hooks();
  const { VoicePanelProvider, DISCONNECTED_VOICE } = load("src/components/office/voice-panel-context.tsx", h.react);
  const value = () => { h.reset(); return VoicePanelProvider({ children: null }).props.value; };
  assert.equal(value().state.noiseSuppression, "off", "nothing to suppress before a call");

  const inCall = { ...DISCONNECTED_VOICE, connected: true, officeId: "a", officeName: "Common Room",
    workspaceName: "Team", workspaceSlug: "team", micEnabled: true, noiseSuppression: "loading" };
  value().publishState(inCall);
  assert.equal(value().state.noiseSuppression, "loading");
  value().publishState({ ...inCall, noiseSuppression: "on" });
  assert.equal(value().state.noiseSuppression, "on", "a status change with nothing else moving is published");
  const settled = value().state;
  value().publishState({ ...inCall, noiseSuppression: "on" });
  assert.equal(value().state, settled, "the same state twice is not a new object");

  const asked = [];
  const noop = () => {};
  value().registerControls({ toggleMicrophone: noop, toggleCamera: noop, toggleScreenShare: noop, toggleHand: noop,
    disconnect: noop, setNoiseSuppression: (on) => asked.push(on) });
  value().setNoiseSuppression(false);
  value().setNoiseSuppression(true);
  assert.deepEqual(asked, [false, true], "the switch reaches the call runtime");

  value().resetVoice();
  assert.equal(value().state.noiseSuppression, "off", "leaving forgets the status");
});

// Value: protects=the call runtime owns one noise engine for its whole life: it starts it when a
// call has a room, keeps the same engine through a room switch, ends it only on a real call end
// (callEnds) or unmount, hands it the LocalAudioTrack the participant publishes (and null for
// anything else), forwards the mic menu's switch, reports a mic the engine could not give back as
// a microphone error, and publishes the engine's status with the rest of the voice state;
// fails_when=the engine effect gains a dependency on the office (a new engine, context and
// download per room, and "paused" forgotten on a switch), endCall runs on mount or on a switch,
// the track follower or the switch is not wired, or publishState drops noiseSuppression;
// why_new=CallRuntime's noise wiring had no test; the engine tests drive the engine alone;
// seam=none (a dependency-aware hook harness local to this test; CallRuntime is reached through
// the element CallProvider renders, as the supersede test does); no_claim=real React scheduling,
// LiveKit's setProcessor, or the engine's own state machine (tests/noise-suppression.test.mjs)
test("the call runtime keeps one noise engine across a room switch and lets go on a real end", async () => {
  // Effects re-run only when their dependencies change, and their cleanups run first, as React does.
  const live = () => {
    const slots = [];
    const pending = [];
    let cursor = 0;
    return {
      reset() { cursor = 0; },
      flush() { for (const run of pending.splice(0)) run(); },
      unmount() { for (const slot of slots) if (slot?.effect) slot.cleanup?.(); },
      react: { ...React,
        useState(initial) {
          const i = cursor++;
          if (!Object.hasOwn(slots, i)) slots[i] = { value: typeof initial === "function" ? initial() : initial };
          const slot = slots[i];
          return [slot.value, (next) => { slot.value = typeof next === "function" ? next(slot.value) : next; }];
        },
        useRef(initial) { const i = cursor++; return (slots[i] ??= { current: initial }); },
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
        useEffect(fn, deps) {
          const i = cursor++;
          const previous = slots[i];
          if (previous && deps && deps.length === previous.deps.length && deps.every((d, k) => Object.is(d, previous.deps[k]))) return;
          const record = { effect: true, deps: deps ?? [], cleanup: null };
          slots[i] = record;
          pending.push(() => { previous?.cleanup?.(); const undo = fn(); record.cleanup = typeof undo === "function" ? undo : null; });
        },
      },
    };
  };
  const finder = hooks();
  let active = finder.react;
  const react = new Proxy({}, { get: (_target, key) => active[key] });

  class LocalAudioTrack {}
  const engines = [];
  const noise = {
    isNoiseSuppressionSupported: () => true,
    readNoiseSuppressionPreference: () => true,
    createNoiseEngine(options) {
      const engine = { options, calls: [], tracks: [],
        start() { engine.calls.push("start"); }, endCall() { engine.calls.push("endCall"); },
        setTrack(track) { engine.tracks.push(track); }, setEnabled(on) { engine.calls.push(`setEnabled:${on}`); } };
      engines.push(engine);
      return engine;
    },
  };
  const listeners = new Map();
  let micTrack;
  const participant = {
    isMicrophoneEnabled: true, isCameraEnabled: false, isScreenShareEnabled: false,
    getTrackPublication: (source) => (source === "microphone" && micTrack ? { track: micTrack } : undefined),
    on(event, fn) { (listeners.get(event) ?? listeners.set(event, new Set()).get(event)).add(fn); },
    off(event, fn) { listeners.get(event)?.delete(fn); },
    emit(event, ...args) { for (const fn of [...(listeners.get(event) ?? [])]) fn(...args); },
  };
  const published = [];
  const mediaErrors = [];
  let controls = null;
  const room = { on() {}, off() {}, async disconnect() {} };
  const events = ["TrackMuted", "TrackUnmuted", "LocalTrackPublished", "LocalTrackUnpublished", "TrackPublished", "TrackUnpublished"];
  const call = load("src/components/office/call-provider.tsx", react, {
    "@livekit/components-react": { RoomContext: { Provider: element("div") }, RoomAudioRenderer: () => null,
      useConnectionState: () => "connected", useLocalParticipant: () => ({ localParticipant: participant }), useRoomContext: () => room },
    "livekit-client": { Room: FakeRoom, LocalAudioTrack, RoomEvent: { Connected: "connected", Disconnected: "disconnected", DataReceived: "data" },
      DisconnectReason: REASON, ConnectionState: { Connected: "connected" },
      ParticipantEvent: Object.fromEntries(events.map((name) => [name, name])), Track: { Source: { Microphone: "microphone" } } },
    "@/lib/livekit": { getLiveKitToken: async () => "token",
      getOfficeRoomName: (id) => `office-${id}`, decodeOfficeSessionMessage: () => null,
      OFFICE_SESSION_TOPIC: "office-session", LiveKitTokenError: TokenRefused },
    "@/lib/audio/sounds": { playSound() {}, initializeAudio() {} },
    "@/lib/audio/noise-suppression": noise,
    "@/components/chat/chat-panel": { useChatPanel: () => ({ reportConnectedOffice() {}, reportDisconnectedOffice() {} }) },
    "./voice-panel-context": { useVoicePanel: () => ({ publishState: (state) => published.push(state),
      registerControls: (next) => { controls = next; }, resetVoice() {}, deafened: false, undeafen() {},
      reportMediaError: (message) => mediaErrors.push(message) }) },
    "./use-raised-hand": { useRaisedHand: () => ({ raised: false, raisedAt: null, toggle() {}, lower() {}, raising: () => false, error: null, hands: [] }) },
    "./use-deafened": { useDeafenBroadcast() {} },
    "./mini-call": { MiniCall: () => null },
    "@/lib/voice/media-errors": { describeMediaError: (kind, error) => `${kind}: ${error.message}` },
    "@/lib/voice/media-sync": { createMicrophoneSync: () => ({ toggle() {}, turnOff() {}, reconcile() {}, wantsOn: false }),
      createMediaSync: () => ({ toggle() {} }) },
    "@/lib/slug": { workspacePath: (slug) => `/workspace/${slug}` },
    "next/navigation": { usePathname: () => "/workspace/team", useRouter: () => ({ push() {} }) },
  }, { window: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} },
    document: { visibilityState: "visible" }, setTimeout: () => 1, fetch: async () => ({}) });

  finder.reset();
  const CallRuntime = nodes(call.CallProvider({ children: null, liveKitUrl: "wss://livekit.acme.io" })).find((n) => typeof n.props.onSuperseded === "function").type;
  const h = live();
  active = h.react;
  const office = (id, name) => ({ id, name, workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  const show = (joined, callEnds = 0) => { h.reset(); CallRuntime({ office: joined, callEnds, onSuperseded() {}, children: null }); h.flush(); };

  show(null);
  assert.equal(engines.length, 1, "one engine, made when the shell mounts");
  const [engine] = engines;
  assert.deepEqual(engine.calls, [], "not started, and not ended, before there is a call");
  assert.deepEqual(engine.tracks, [null], "no microphone yet");

  show(office("a", "Common Room"));
  assert.deepEqual(engine.calls, ["start"], "joining starts it");
  assert.equal(published.at(-1).noiseSuppression, "loading", "the engine's starting status is what the menu first reads");

  micTrack = new LocalAudioTrack();
  participant.emit("LocalTrackPublished", { source: "microphone" });
  assert.equal(engine.tracks.at(-1), micTrack, "a published microphone is handed to the engine");
  micTrack = { kind: "audio" };
  participant.emit("LocalTrackPublished", { source: "microphone" });
  assert.equal(engine.tracks.at(-1), null, "anything that is not a LocalAudioTrack is not");
  micTrack = new LocalAudioTrack();
  participant.emit("LocalTrackPublished", { source: "microphone" });

  engine.options.onStatus("on");
  show(office("a", "Common Room"));
  assert.equal(published.at(-1).noiseSuppression, "on", "a status change is published");

  controls.setNoiseSuppression(false);
  assert.equal(engine.calls.at(-1), "setEnabled:false", "the mic menu's switch reaches the engine");

  engine.options.onMicError(new Error("device gone"));
  assert.deepEqual(mediaErrors, ["microphone: device gone"], "a mic that could not be given back is a microphone error");

  show(office("b", "Theater"));
  assert.equal(engines.length, 1, "a room switch keeps the same engine");
  assert.equal(engine.calls.includes("endCall"), false, "and does not end it");

  show(null, 1);
  assert.equal(engines.length, 1);
  assert.equal(engine.calls.filter((c) => c === "endCall").length, 1, "a real end lets it go once");

  h.unmount();
  assert.equal(engine.calls.filter((c) => c === "endCall").length, 2, "and so does the shell going away");
  assert.equal(listeners.get("LocalTrackPublished")?.size ?? 0, 0, "the track follower is unsubscribed");
});

// Added by a coverage audit.
// Value: protects=the tab title counts your unread DMs plus knocks at your door, never room chat, and the rail
// badges read the DM-only count; fails_when=the open room's unread is added back into the title count, knocks drop
// out of it, or the rail stops polling getWorkspaceDmUnread; why_new=only the room list's side and UnreadTitle's DOM
// handling were tested, never the count the panel hands it; seam=none; no_claim=DOM title/favicon writes or server counts
test("the tab title counts unread DMs and knocks, never the room's chat", async () => {
  const h = hooks();
  const Title = () => null;
  const thread = { id: "c1", workspaceId: "ws", unreadCount: 2, lastMessageAt: new Date(), otherParticipant: person, lastMessage: null };
  const mod = load("src/components/chat/chat-panel.tsx", h.react, {
    "@/actions/messages": {
      getConversationsWithUnread: async (_cursor, _limit, workspaceId) =>
        workspaceId === "ws" ? ok({ conversations: [thread], totalUnread: 2 }) : ok({ conversations: [], totalUnread: 0 }),
      getWorkspaceDmUnread: async () => ok({ ws: 2 }),
    },
    "@/actions/office-messages": { getOfficeUnreadCount: async () => ok({ unreadCount: 5 }) },
    "@/actions/typing": { getVisibleTyping: async () => ok({ dm: {}, office: {} }) },
    "./chat-view": { ChatView: element("section") },
    "./unread-title": { UnreadTitle: Title },
    "@/lib/knock-count": { subscribeToWaitingKnocks: () => () => {}, waitingKnocks: () => 1 },
  }, { document: { visibilityState: "visible", activeElement: null, addEventListener() {}, removeEventListener() {} },
    window: { setInterval: () => 1, clearInterval() {}, addEventListener() {}, removeEventListener() {} }, HTMLElement: class {} });
  const shell = () => { h.reset(); return mod.ChatPanelProvider({ user: { ...person, id: "a" }, workspaces: [{ id: "ws", name: "Team", slug: "ws" }], children: null }); };
  shell();
  h.flushEffects();
  // In a room whose chat has five unread messages.
  shell().props.value.reportConnectedOffice({ id: "room", name: "Common Room", workspaceId: "ws" });
  for (let i = 0; i < 8; i++) await settle();

  const rendered = shell();
  // Precondition: the room's own five unread really reached the panel, so the
  // title leaving them out below is a choice, not a missing poll.
  assert.equal(rendered.props.value.officeUnread, 5, "precondition: the open room's unread is known to the panel");
  assert.equal(rendered.props.value.totalUnread, 2);
  assert.deepEqual(rendered.props.value.unreadByWorkspace, { ws: 2 }, "the rail reads the DM-only count");
  const title = nodes(rendered).find((node) => node.type === Title);
  assert.equal(title?.props.count, 3, "two DMs and one knock; the room's five do not count");
});

// Found in review.
// Value: protects=a direct-message thread from before workspaces offers no picture button, since such
// threads refuse pictures, while room chat and workspace DMs keep theirs; fails_when=the composer offers
// attachments the send will always refuse; why_new=old threads stopped taking pictures; seam=none;
// no_claim=the server refusal (tests/chat-workspace-scope.test.mjs)
test("an old direct-message thread offers no picture button", async () => {
  const page = async () => ok({ messages: [], hasMore: false });
  const person = { id: "b", name: "Sam", email: "b@example.com", avatarUrl: null };
  assert.equal(typeof thread(page).input().onAddImages, "function", "room chat takes pictures");
  assert.equal(typeof thread(page, { target: { kind: "dm", id: "c1", person, workspaceId: "ws" } }).input().onAddImages, "function",
    "a workspace DM takes pictures");
  assert.equal(thread(page, { target: { kind: "dm", id: "old", person, workspaceId: null } }).input().onAddImages, undefined,
    "an old thread does not");
});

// Value: protects=pictures already in an old thread's draft (from before this change, or carried in by a
// shared draft key) say why the message can't go, instead of a send that fails every time; fails_when=the
// composer shows no notice for pictures the thread will refuse; why_new=old threads stopped taking
// pictures; seam=none; no_claim=removing the pictures (the existing remove button)
// Extended by a coverage audit.
// Value: protects=a room's draft with pictures keeps its own notice, never the old-thread one;
// fails_when=the takesPictures condition is dropped or inverted; why_new=only an old thread was rendered;
// seam=none; no_claim=none beyond protects
test("an old thread's draft with pictures says why it can't send", async () => {
  const page = async () => ok({ messages: [], hasMore: false });
  const person = { id: "b", name: "Sam", email: "b@example.com", avatarUrl: null };
  const t = thread(page, { target: { kind: "dm", id: "old", person, workspaceId: null },
    draft: { text: "", revision: 0, images: [{ key: "k1", status: "ready", id: "img1" }] } });
  assert.match(t.input().notice ?? "", /no pictures/i);
  const room = thread(page, { draft: { text: "", revision: 0, images: [{ key: "k1", status: "ready", id: "img1" }], notice: "Still uploading." } });
  assert.equal(room.input().notice, "Still uploading.", "a room takes pictures, so its own notice stands");
});

// Value: protects=dragging a file over a thread that takes no pictures shows a no-drop cursor, while a
// room shows a copy cursor; fails_when=the drop cursor follows only whether the composer is disabled;
// why_new=old threads stopped taking pictures; seam=none; no_claim=the browser's cursor rendering (the
// drag event is stubbed)
test("dragging a file over an old thread shows a no-drop cursor", async () => {
  const page = async () => ok({ messages: [], hasMore: false });
  const person = { id: "b", name: "Sam", email: "b@example.com", avatarUrl: null };
  const cursorOver = (t) => {
    const section = nodes(t.render()).find((n) => n.type === "section");
    const event = { dataTransfer: { types: ["Files"], dropEffect: "" }, preventDefault() {} };
    section.props.onDragOver(event);
    return event.dataTransfer.dropEffect;
  };
  const room = thread(page);
  const old = thread(page, { target: { kind: "dm", id: "old", person, workspaceId: null }, messageActions: { getMessages: page } });
  await settle();
  assert.equal(cursorOver(room), "copy", "a room takes the file once loaded");
  assert.equal(cursorOver(old), "none", "an old thread does not");
});

// Value: protects=an already-open chat cannot display descendant history while its workspace is suspended;
// seam=real ChatView callbacks and controlled member state; no_claim=streamed page guard (presentation/browser checks).
test("suspension hides an open chat's history and composer; closure preserves history with disabled composing", async () => {
  let state = null;
  const view = thread(async () => ok({ messages: [], changes: [], hasMore: false, canModerate: false }), { state: () => state });
  await settle();
  assert.ok(nodes(view.render()).some(node => node.type === view.ChatMessageList));
  state = { id: "ws", status: "suspended", name: "Fixture" };
  assert.ok(!nodes(view.render()).some(node => node.type === view.ChatMessageList || node.type === "header"));
  state = { id: "ws", status: "closed", name: "Fixture" };
  assert.ok(nodes(view.render()).some(node => node.type === view.ChatMessageList));
  assert.equal(view.input().disabled, true);
});

// Value: protects=a coalesced state response cannot lose closure classification before React effects catch up;
// seam=real disconnect callback and resolved state promise; no_claim=provider transport (local real LiveKit journey).
test("a fast post-disconnect state response classifies closure before the joined ref's effect runs", async () => {
  const c=callProvider({stateFor:async()=>({id:"ws",status:"closed"})});
  await c.pump(2);c.value().join({id:"a",name:"Common Room",workspaceId:"ws",workspaceSlug:"team",workspaceName:"Team"});await c.pump();
  c.room().joined=null;c.room().handlers.disconnected(REASON.PARTICIPANT_REMOVED);
  await settle();
  assert.deepEqual(c.value().refusal,{officeId:"a",kind:"roomsClosed"});
});

// Value: protects=opening the room's chat puts you in its message box, now or once history lands, and walking into
// another room with the panel already open does not; fails_when=focus stays on the heading, or joining a room takes the
// keyboard (M, V and H stop working) without being asked; seam=injected hooks and fake elements; no_claim=browser focus
test("opening room chat focuses its message box, and changing rooms does not", () => {
  const h = hooks();
  const focused = [];
  const field = (disabled) => ({ disabled, matches: () => false, closest: () => null, focus: () => focused.push("composer") });
  const heading = { focus: () => focused.push("heading") };
  let box = field(true);
  let chat = { open: true, focusVersion: 1, office: { kind: "office", id: "a", name: "A" }, deniedTargets: {}, drafts: {}, typistsFor: () => [] };
  const View = element("section");
  // Effects run only when what they depend on changed, as in React: this is about which change asks for focus.
  const seen = [], due = []; let at = 0;
  const useEffect = (fn, deps) => { const i = at++; if (!seen[i] || deps.some((d, n) => !Object.is(d, seen[i][n]))) due.push(fn); seen[i] = deps; };
  const mod = load("src/components/chat/chat-panel.tsx", { ...h.react, useEffect, useContext: () => chat }, {
    "@/actions/messages": {}, "@/actions/office-messages": {}, "@/actions/typing": {}, "./chat-view": { ChatView: View }, "./unread-title": {},
    "@/lib/composer-focus": { focusComposer: (node) => node.focus() },
  }, { document: { activeElement: null }, window: {} });
  const draw = () => {
    h.reset(); at = 0;
    const tree = mod.ChatPanel();
    (tree.props.ref ?? tree.ref).current = { scrollTop: 0, querySelector: (selector) => selector.includes("textarea") ? (box.disabled ? null : box) : heading };
    for (const run of due.splice(0)) run();
    return nodes(tree).find((n) => n.type === View).props;
  };
  const first = draw();
  assert.deepEqual(focused, ["heading"], "somewhere sensible while history loads");
  first.onComposerReady(field(false), null);
  assert.deepEqual(focused, ["heading", "composer"]);

  focused.length = 0;
  chat = { ...chat, office: { kind: "office", id: "b", name: "B" } };
  draw().onComposerReady(field(false), null);
  assert.deepEqual(focused, [], "walking into another room asked for nothing");

  box = field(false);
  chat = { ...chat, focusVersion: 2 };
  draw();
  assert.deepEqual(focused, ["composer"], "pressing Chat again, with the box ready");
});

/** A joined call and its runtime's props, for what an instance admin can do to it. */
const joinedCall = async (options) => {
  const c = callProvider(options);
  await c.pump(2);
  c.value().join({ id: "a", name: "Common Room", workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" });
  await c.pump();
  return c;
};

// Value: protects=someone an instance admin disconnected is told so, stays out until they choose to come back, and can;
// fails_when=the page says they lost access to the workspace, rejoins by itself, or offers no way back;
// seam=injected hooks, a fake Room; no_claim=the server's message (call-moderation.test.mjs)
test("being disconnected by an admin says who did it and waits for you to rejoin", async () => {
  const c = await joinedCall({ stateFor: async () => ({ status: "open" }) });
  c.runtime().props.onDisconnected("Ada");
  c.room().joined = null;
  c.room().handlers.disconnected(REASON.PARTICIPANT_REMOVED);
  await c.pump();
  assert.deepEqual(c.value().refusal, { officeId: "a", kind: "disconnected", message: "Ada disconnected you from Common Room." });
  assert.equal(c.value().joined, null, "and this tab does not walk back in by itself");
  assert.equal(c.value().notice, null, "the room's page says it once");
  c.value().retry();
  await c.pump();
  assert.equal(c.value().joined?.id, "a", "Rejoin works");

  const elsewhere = await joinedCall({ pathname: "/workspace/team/chat" });
  elsewhere.runtime().props.onDisconnected("Ada");
  elsewhere.room().handlers.disconnected(REASON.PARTICIPANT_REMOVED);
  assert.equal(elsewhere.value().notice, "Ada disconnected you from Common Room.", "and any other page is told over the top");

  // The word is about one disconnect only: leaving later is just leaving.
  c.room().handlers.disconnected(REASON.PARTICIPANT_REMOVED);
  assert.notEqual(c.value().refusal?.kind, "disconnected");
});

// Value: protects=an admin's disconnect that never happened is not what a later removal is put down to; fails_when=someone
// removed from the workspace minutes later is told that admin disconnected them; seam=injected hooks, a fake Room and
// clock; no_claim=how long LiveKit takes
test("a disconnect that did not go through is not blamed for a later removal", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const c = await joinedCall({ stateFor: async () => ({ status: "removed" }) });
  c.runtime().props.onDisconnected("Ada");
  t.mock.timers.tick(60_000);
  c.room().handlers.disconnected(REASON.PARTICIPANT_REMOVED);
  await c.pump();
  assert.notEqual(c.value().refusal?.kind, "disconnected");
  assert.equal(c.value().notice, null);
});

/** CallRuntime alone in a call, with the server's messages, a microphone and its sync recorded. */
function runtimeWorld() {
  const h = hooks();
  let onData = null;
  const calls = [], notices = [], ended = [];
  const participant = { isMicrophoneEnabled: true, isCameraEnabled: false, isScreenShareEnabled: false, getTrackPublication: () => undefined, on() {}, off() {} };
  const room = { on: (_event, fn) => { onData = fn; }, off() {}, async disconnect() {}, options: {} };
  const names = ["TrackMuted", "TrackUnmuted", "LocalTrackPublished", "LocalTrackUnpublished", "TrackPublished", "TrackUnpublished"];
  const call = load("src/components/office/call-provider.tsx", h.react, {
    "@livekit/components-react": { RoomContext: { Provider: element("div") }, RoomAudioRenderer: () => null,
      useConnectionState: () => "connected", useLocalParticipant: () => ({ localParticipant: participant }), useRoomContext: () => room },
    "livekit-client": { Room: FakeRoom, LocalAudioTrack: class {}, RoomEvent: { DataReceived: "data" }, DisconnectReason: REASON,
      ConnectionState: { Connected: "connected" }, ParticipantEvent: Object.fromEntries(names.map((n) => [n, n])), Track: { Source: { Microphone: "microphone" } } },
    "@/lib/livekit": { getOfficeRoomName: (id) => `office-${id}`, serverSessionMessage: (payload, sender) => (sender ? null : payload), LiveKitTokenError: TokenRefused },
    "@/lib/audio/sounds": { playSound() {}, initializeAudio() {} },
    "@/lib/audio/noise-suppression": { isNoiseSuppressionSupported: () => false, readNoiseSuppressionPreference: () => false,
      createNoiseEngine: () => ({ start() {}, endCall() {}, setTrack() {}, setEnabled() {} }) },
    "@/lib/livekit/hands": { createUnmuteIntent: () => ({ requested: (on) => calls.push(`intent:${on}`), micTurnedOn: () => false, failed() {} }) },
    "@/lib/voice/ios-microphone": { holdsMicrophoneForCall: () => false },
    "@/components/chat/chat-panel": { useChatPanel: () => ({ reportConnectedOffice() {}, reportDisconnectedOffice() {} }) },
    "./voice-panel-context": { useVoicePanel: () => ({ publishState() {}, registerControls() {}, resetVoice() {}, deafened: false, undeafen() {}, reportMediaError() {} }) },
    "./use-raised-hand": { useRaisedHand: () => ({ raised: false, raisedAt: null, toggle() {}, lower() {}, raising: () => false, error: null, hands: [] }) },
    "./use-deafened": { useDeafenBroadcast() {} }, "./mini-call": { MiniCall: () => null }, "./muted-talk-alert": { MutedTalkAlert: () => null },
    "@/lib/voice/media-errors": {}, "@/lib/slug": { workspacePath: () => "/" },
    "@/lib/voice/media-sync": { createMediaSync: () => ({ toggle() {} }),
      createMicrophoneSync: () => ({ wantsOn: false, toggle: () => calls.push("toggle"), turnOff: () => calls.push("off"), reconcile() {} }) },
  }, { window: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} }, document: { visibilityState: "visible" }, setTimeout: () => 1, fetch: async () => ({}) });
  const CallRuntime = nodes(call.CallProvider({ children: null, liveKitUrl: "wss://livekit.acme.io" })).find((n) => typeof n.props.onSuperseded === "function").type;
  // A clean slate of hook slots for the runtime itself.
  const own = hooks();
  Object.assign(h.react, own.react);
  const office = { id: "a", name: "Common Room", workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team" };
  const draw = () => { own.reset(); const tree = CallRuntime({ office, callEnds: 0, onSuperseded() {}, onMoved() {},
    onDisconnected: (by) => ended.push(by), onNotice: (text) => notices.push(text), children: null }); own.flushEffects(); return tree; };
  draw(); calls.length = 0;
  return { send: (message, sender) => onData(message, sender, 0, "topic"), calls, notices, ended };
}

// Value: protects=a mute from an admin settles the controls too and says who did it, and only the server is listened to;
// fails_when=a pending unmute undoes the mute, or another member's packet mutes or disconnects someone;
// seam=injected hooks, a recorded microphone; no_claim=LiveKit muting the track (checked in a browser)
test("an admin's mute and disconnect reach the person, from the server only", () => {
  const w = runtimeWorld();
  for (const type of ["muted", "disconnected"]) w.send({ type, by: "Ada" }, { identity: "mallory" });
  assert.deepEqual([w.calls, w.notices, w.ended], [[], [], []]);
  w.send({ type: "muted", by: "Ada" });
  assert.deepEqual(w.calls, ["off", "intent:false"]);
  assert.deepEqual(w.notices, ["Ada muted you."]);
  w.send({ type: "disconnected", by: "Ada" });
  assert.deepEqual(w.ended, ["Ada"]);
});
