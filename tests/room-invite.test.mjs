import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import ts from "typescript";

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

function inviteButton(answers) {
  const calls = [];
  const slots = [];
  let cursor = 0;
  let tree = null;
  const render = () => { cursor = 0; tree = InviteButton({ officeId: "o1", memberId: "sam", memberName: "Sam", session: "s1" }); };
  const react = {
    ...React,
    useState: (initial) => {
      const i = cursor++;
      if (slots.length <= i) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], (next) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; render(); }];
    },
  };
  const { InviteButton } = loadComponent("src/components/office/invite-member-to-room-dialog.tsx", {
    react,
    "@/actions/workspaces": { getWorkspaceMembers: async () => [] },
    "@/actions/messages": { inviteToOffice: async (...args) => { calls.push(args); return answers.shift(); } },
    "@/lib/slug": { workspacePath: () => "/x" },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/dialog": Object.fromEntries(["Dialog", "DialogContent", "DialogDescription", "DialogHeader", "DialogTitle", "DialogTrigger"].map((n) => [n, element("div")])),
    "@/components/ui/avatar": { Avatar: element("span"), AvatarFallback: element("span") },
    "@/components/ui/input": { Input: element("input") },
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/lib/utils": { cn: (...parts) => parts.filter(Boolean).join(" ") },
    "@/lib/livekit": { getOfficeRoomName: (id) => `office-${id}` },
  });
  render();
  const button = () => nodes(tree).find((node) => typeof node.props.onClick === "function");
  return { calls, button, tree: () => tree };
}

// Value: protects=pressing Invite sends that person a DM through the server
// and says so, and a press is sent once; fails_when=Invite only copies a link
// again, the row never confirms, or the button can send a second DM;
// why_new=room invites now send a DM; seam=stubbed inviteToOffice;
// no_claim=the message text and the admission (chat-workspace-scope.test.mjs)
test("Invite sends the DM and then says it was sent", async () => {
  const b = inviteButton([{ success: true, data: { conversationId: "c1" } }]);
  assert.match(textOf(b.button()), /Invite/);
  await b.button().props.onClick();
  assert.deepEqual(b.calls, [["o1", "sam", "invite-s1-sam"]]);
  assert.match(textOf(b.button()), /Sent/);
  assert.equal(b.button().props.disabled, true, "one press, one message");
});

// Value: protects=a failed invite says why and can be retried, and the retry
// carries the same key so a send that did land is not sent twice;
// fails_when=errors vanish silently, or a retry mints a new key and the
// invitee gets the message twice; why_new=as above; seam=as above
test("a failed invite says why, and its retry cannot send twice", async () => {
  const b = inviteButton([
    { success: false, error: "You can only message members of this workspace." },
    { success: true, data: { conversationId: "c1" } },
  ]);
  await b.button().props.onClick();
  assert.ok(nodes(b.tree()).some((node) => node.props.role === "alert" && textOf(node).includes("only message members")));
  assert.equal(b.button().props.disabled, false);
  await b.button().props.onClick();
  assert.deepEqual(b.calls.map((call) => call[2]), ["invite-s1-sam", "invite-s1-sam"], "the same key both times");
  assert.match(textOf(b.button()), /Sent/);
});

// Value: protects=the people you can ask into a room are shown as everywhere
// else: their face and how they are (status line, else Online, Away...),
// never their email (the product owner's call); fails_when=the list shows
// addresses again, or initials where everyone else shows a photo;
// why_new=the owner asked for status in place of email in every badge;
// seam=stubbed presence and avatar
test("the invite list shows each person's face and status, not their email", async () => {
  const lines = { sam: { text: "At lunch", emoji: "🍔" } };
  const { InviteeRow } = loadComponent("src/components/office/invite-member-to-room-dialog.tsx", {
    react: React,
    "@/actions/workspaces": { getWorkspaceMembers: async () => [] },
    "@/actions/messages": { inviteToOffice: async () => ({ success: true }) },
    "@/lib/slug": { workspacePath: () => "/x" },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/dialog": Object.fromEntries(["Dialog", "DialogContent", "DialogDescription", "DialogHeader", "DialogTitle", "DialogTrigger"].map((n) => [n, element("div")])),
    "@/components/ui/avatar": { Avatar: element("span"), AvatarFallback: element("span") },
    "@/components/ui/input": { Input: element("input") },
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/lib/utils": { cn: (...parts) => parts.filter(Boolean).join(" ") },
    "@/lib/livekit": { getOfficeRoomName: (id) => `office-${id}` },
    "@/lib/presence": loadComponent("src/lib/presence.ts", { "./poll-gate": loadComponent("src/lib/poll-gate.ts", {}) }),
    "@/components/presence/presence-avatar": { PresenceAvatar: function PresenceAvatar() { return null; } },
    "@/components/presence/presence-provider": { usePresence: () => ({
      statusOf: (id) => (id === "jo" ? "idle" : "online"), lineOf: (id) => lines[id] ?? null }) },
  });
  const row = (member) => {
    const tree = InviteeRow({ member, officeId: "o1", session: "s1" });
    return { tree, text: textOf(nodes(tree)), avatar: nodes(tree).find((node) => node.type.name === "PresenceAvatar") };
  };
  const sam = row({ id: "sam", name: "Sam", email: "sam@example.com", avatarUrl: "/api/avatars/sam?v=1" });
  assert.match(sam.text, /🍔 At lunch/, "Sam's line");
  assert.doesNotMatch(sam.text, /@example\.com/, "no email");
  assert.equal(sam.avatar.props.avatarUrl, "/api/avatars/sam?v=1", "their picture, as everywhere else");
  assert.equal(sam.avatar.props.status, "online");
  const jo = row({ id: "jo", name: "Jo", email: "jo@example.com", avatarUrl: null });
  assert.match(jo.text, /Away/, "no line: their presence");
  assert.doesNotMatch(jo.text, /@example\.com/);
});

// Value: protects=someone who walks into the room while the dialog is open
// stops being offered an invite, so nobody already inside gets "Join me";
// fails_when=the list is a snapshot from opening (found in
// review); why_new=invites send a DM now; seam=a small hooks harness with
// captured effects and intervals, a fetch that answers differently over time
test("someone who walks in while the invite dialog is open is no longer offered", async () => {
  const gate = loadComponent("src/lib/poll-gate.ts", {});
  const slots = [];
  const effects = [];
  const intervals = [];
  let cursor = 0;
  let tree = null;
  let inRoom = [];
  const render = () => { cursor = 0; tree = InviteMemberToRoomDialog({ workspaceId: "w", workspaceSlug: "w", officeId: "o1", officeName: "Focus" }); };
  const react = {
    ...React,
    useState: (initial) => {
      const i = cursor++;
      if (slots.length <= i) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], (next) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
    },
    useEffect: (fn, deps) => {
      const i = cursor++;
      const before = slots[i];
      if (!before || deps.some((dep, k) => dep !== before.deps[k])) {
        before?.cleanup?.();
        slots[i] = { deps };
        effects.push(() => { slots[i].cleanup = fn(); });
      }
    },
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const members = [{ id: "sam", name: "Sam", email: "sam@example.com", avatarUrl: null, role: "user", joinedAt: new Date() },
    { id: "jo", name: "Jo", email: "jo@example.com", avatarUrl: null, role: "user", joinedAt: new Date() }];
  const previous = { fetch: globalThis.fetch, window: globalThis.window };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ participants: { "office-o1": inRoom.map((identity) => ({ identity })) } }) });
  globalThis.window = { setInterval: (fn) => { intervals.push(fn); return intervals.length; }, clearInterval() {}, location: { origin: "http://x" } };
  const { InviteMemberToRoomDialog } = loadComponent("src/components/office/invite-member-to-room-dialog.tsx", {
    react,
    "@/actions/workspaces": { getWorkspaceMembers: async () => members },
    "@/actions/messages": { inviteToOffice: async () => ({ success: true }) },
    "@/lib/slug": { workspacePath: () => "/x" },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/dialog": Object.fromEntries(["Dialog", "DialogContent", "DialogDescription", "DialogHeader", "DialogTitle", "DialogTrigger"].map((n) => [n, element("div")])),
    "@/components/ui/avatar": { Avatar: element("span"), AvatarFallback: element("span") },
    "@/components/ui/input": { Input: element("input") },
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/lib/utils": { cn: (...parts) => parts.filter(Boolean).join(" ") },
    "@/lib/livekit": { getOfficeRoomName: (id) => `office-${id}` },
    "@/lib/presence": loadComponent("src/lib/presence.ts", { "./poll-gate": gate }),
    "@/lib/poll-gate": gate,
    "@/components/presence/presence-avatar": { PresenceAvatar: () => null },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online", lineOf: () => null }) },
  });
  const offered = () => nodes(tree).filter((node) => node.type.name === "InviteeRow").map((node) => node.props.member.id);
  const flush = async () => { render(); while (effects.length) effects.shift()(); await settle(); await settle(); render(); };
  try {
    render();
    nodes(tree).find((node) => typeof node.props.onOpenChange === "function").props.onOpenChange(true);
    await flush();
    assert.deepEqual(offered(), ["sam", "jo"], "both are offered when nobody is in");
    inRoom = ["sam"];
    for (const tick of intervals) await tick();
    await flush();
    assert.deepEqual(offered(), ["jo"], "Sam walked in, so Sam is no longer offered");

    // Found in review: one refresh at a time, so slow answers still land
    // (numbering every tick dropped them all once each took over 5 s).
    const answers = [];
    globalThis.fetch = () => new Promise((resolve) => answers.push((ids) => resolve({ ok: true,
      json: async () => ({ participants: { "office-o1": ids.map((identity) => ({ identity })) } }) })));
    for (const tick of intervals) tick();
    for (const tick of intervals) tick();
    assert.equal(answers.length, 1, "a slow refresh is waited for, not piled on");
    answers[0](["sam", "jo"]);
    await flush();
    assert.deepEqual(offered(), [], "and its answer lands, however slow");

    // A refresh that stalls past the stale window is replaced, and its late
    // answer is dropped (found in review).
    for (const tick of intervals) tick();
    assert.equal(answers.length, 2, "the next refresh starts, and stalls");
    const realNow = Date.now;
    Date.now = () => realNow() + gate.REQUEST_STALE_MS + 1_000;
    try {
      for (const tick of intervals) tick();
    } finally {
      Date.now = realNow;
    }
    assert.equal(answers.length, 3, "past the stale window it is replaced");
    answers[2](["sam"]);
    await flush();
    assert.deepEqual(offered(), ["jo"], "the replacement's answer stands");
    answers[1]([]);
    await flush();
    assert.deepEqual(offered(), ["jo"], "and the stalled one's late answer is dropped");
  } finally {
    globalThis.fetch = previous.fetch;
    globalThis.window = previous.window;
  }
});

// Value: protects=an invite still sending when the dialog closed never marks
// that person "Sent" in the next opening, where nothing was sent; fails_when
// the old send's answer lands in the new opening and disables their button
// (found in review); why_new=as above; seam=the hooks harness above
test("an invite from an earlier opening does not mark the next one sent", async () => {
  const gate = loadComponent("src/lib/poll-gate.ts", {});
  const slots = [];
  const effects = [];
  const intervals = [];
  let cursor = 0;
  let tree = null;
  let inRoom = [];
  const render = () => { cursor = 0; tree = InviteMemberToRoomDialog({ workspaceId: "w", workspaceSlug: "w", officeId: "o1", officeName: "Focus" }); };
  const react = {
    ...React,
    useState: (initial) => {
      const i = cursor++;
      if (slots.length <= i) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], (next) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
    },
    useEffect: (fn, deps) => {
      const i = cursor++;
      const before = slots[i];
      if (!before || deps.some((dep, k) => dep !== before.deps[k])) {
        before?.cleanup?.();
        slots[i] = { deps };
        effects.push(() => { slots[i].cleanup = fn(); });
      }
    },
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const members = [{ id: "sam", name: "Sam", email: "sam@example.com", avatarUrl: null, role: "user", joinedAt: new Date() },
    { id: "jo", name: "Jo", email: "jo@example.com", avatarUrl: null, role: "user", joinedAt: new Date() }];
  const previous = { fetch: globalThis.fetch, window: globalThis.window };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ participants: { "office-o1": inRoom.map((identity) => ({ identity })) } }) });
  globalThis.window = { setInterval: (fn) => { intervals.push(fn); return intervals.length; }, clearInterval() {}, location: { origin: "http://x" } };
  const { InviteMemberToRoomDialog } = loadComponent("src/components/office/invite-member-to-room-dialog.tsx", {
    react,
    "@/actions/workspaces": { getWorkspaceMembers: async () => members },
    "@/actions/messages": { inviteToOffice: async () => ({ success: true }) },
    "@/lib/slug": { workspacePath: () => "/x" },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/dialog": Object.fromEntries(["Dialog", "DialogContent", "DialogDescription", "DialogHeader", "DialogTitle", "DialogTrigger"].map((n) => [n, element("div")])),
    "@/components/ui/avatar": { Avatar: element("span"), AvatarFallback: element("span") },
    "@/components/ui/input": { Input: element("input") },
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/lib/utils": { cn: (...parts) => parts.filter(Boolean).join(" ") },
    "@/lib/livekit": { getOfficeRoomName: (id) => `office-${id}` },
    "@/lib/presence": loadComponent("src/lib/presence.ts", { "./poll-gate": gate }),
    "@/lib/poll-gate": gate,
    "@/components/presence/presence-avatar": { PresenceAvatar: () => null },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online", lineOf: () => null }) },
  });
  const offered = () => nodes(tree).filter((node) => node.type.name === "InviteeRow").map((node) => node.props.member.id);
  const flush = async () => { render(); while (effects.length) effects.shift()(); await settle(); await settle(); render(); };
  const row = (id) => nodes(tree).find((node) => node.type.name === "InviteeRow" && node.props.member.id === id);
  const dialogOf = () => nodes(tree).find((node) => typeof node.props.onOpenChange === "function");
  try {
    render();
    dialogOf().props.onOpenChange(true);
    await flush();
    const earlier = { onSent: row("jo").props.onSent, session: row("jo").props.session };
    dialogOf().props.onOpenChange(false);
    await flush();
    dialogOf().props.onOpenChange(true);
    await flush();
    assert.notEqual(row("jo").props.session, earlier.session, "a new opening");
    earlier.onSent("jo", earlier.session);
    await flush();
    assert.notEqual(row("jo").props.sent, true, "the earlier opening's send does not count here");
    row("jo").props.onSent("jo", row("jo").props.session);
    await flush();
    assert.equal(row("jo").props.sent, true, "this opening's does");
  } finally {
    globalThis.fetch = previous.fetch;
    globalThis.window = previous.window;
  }
});

// Value: protects=someone invited earlier in this dialog stays "Sent" when
// their row comes back (they walked in and out), instead of offering an
// Invite that would replay the old send and notify nobody; fails_when=the
// row remounts as idle and claims a fresh send (found in review);
// why_new=as above; seam=InviteButton called as a function
test("an invite already sent in this dialog stays sent", async () => {
  const sentTo = [];
  const { InviteButton } = loadComponent("src/components/office/invite-member-to-room-dialog.tsx", {
    react: { ...React, useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}] },
    "@/actions/workspaces": { getWorkspaceMembers: async () => [] },
    "@/actions/messages": { inviteToOffice: async () => ({ success: true }) },
    "@/lib/slug": { workspacePath: () => "/x" },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/dialog": Object.fromEntries(["Dialog", "DialogContent", "DialogDescription", "DialogHeader", "DialogTitle", "DialogTrigger"].map((n) => [n, element("div")])),
    "@/components/ui/avatar": { Avatar: element("span"), AvatarFallback: element("span") },
    "@/components/ui/input": { Input: element("input") },
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/lib/utils": { cn: (...parts) => parts.filter(Boolean).join(" ") },
    "@/lib/livekit": { getOfficeRoomName: (id) => `office-${id}` },
    "@/lib/presence": loadComponent("src/lib/presence.ts", { "./poll-gate": loadComponent("src/lib/poll-gate.ts", {}) }),
    "@/components/presence/presence-avatar": { PresenceAvatar: () => null },
    "@/components/presence/presence-provider": { usePresence: () => ({ statusOf: () => "online", lineOf: () => null }) },
  });
  const again = InviteButton({ officeId: "o1", memberId: "sam", memberName: "Sam", session: "s1", sent: true, onSent: () => {} });
  const button = nodes(again).find((node) => typeof node.props.onClick === "function");
  assert.match(textOf(again), /Sent/, "already sent in this dialog");
  assert.equal(button.props.disabled, true);

  const fresh = InviteButton({ officeId: "o1", memberId: "jo", memberName: "Jo", session: "s1", onSent: (...args) => sentTo.push(args) });
  await nodes(fresh).find((node) => typeof node.props.onClick === "function").props.onClick();
  assert.deepEqual(sentTo, [["jo", "s1"]], "the dialog hears of each send, and from which opening");
});
