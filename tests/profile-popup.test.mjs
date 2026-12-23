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
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

function expand(tree) {
  if (Array.isArray(tree)) return tree.map(expand);
  if (!React.isValidElement(tree)) return tree;
  if (typeof tree.type === "function") return expand(tree.type(tree.props));
  return { ...tree, props: { ...tree.props, children: expand(tree.props.children) } };
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement(tree)) return [];
  return [tree, ...nodes(tree.props.children)];
}

function textOf(tree) {
  if (Array.isArray(tree)) return tree.flatMap(textOf);
  if (typeof tree === "string") return [tree];
  if (!React.isValidElement(tree)) return [];
  return textOf(tree.props.children);
}

const element = (tag) => function TestElement({ children, ...props }) {
  return React.createElement(tag, props, children);
};

const person = { id: "b", name: "Sam", email: "sam@example.com", avatarUrl: null };

function renderPopup(props = {}, { line = null, moderation = null } = {}) {
  const { UserProfilePopup } = loadComponent("src/components/chat/user-profile-popup.tsx", {
    react: {
      ...React,
      useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
      useId: () => "test-input",
    },
    "@/components/ui/popover": {
      Popover: element("div"),
      PopoverContent: element("div"),
      PopoverTrigger: ({ children }) => children,
    },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/textarea": { Textarea: element("textarea") },
    "./chat-panel": {
      EMPTY_DRAFT: { text: "", attempt: null },
      chatDraftKey: (target) => `${target.kind}:${target.id}`,
      useChatPanel: () => ({
        drafts: {},
        editDraft: () => {},
        sendDraft: async () => ({ success: true }),
        openDM: async () => true,
      }),
    },
    "@/components/presence/presence-avatar": { PresenceAvatar: element("span") },
    "@/components/presence/presence-provider": {
      usePresence: () => ({ statusOf: () => "online", callOf: () => null, lineOf: () => line }),
    },
    "@/lib/presence": { PRESENCE_LABEL: { online: "Online", idle: "Away", dnd: "Do not disturb", offline: "Offline" } },
    "@/components/office/call-moderation": { useCallModeration: () => moderation },
    "next/link": element("a"),
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/lib/utils": { cn: (...parts) => parts.flat(Infinity).filter(Boolean).join(" ") },
  });
  return expand(UserProfilePopup({ user: person, currentUserId: "a", children: null, ...props }));
}

const room = { name: "joanna's Office", workspaceName: "Design Team", href: "/workspace/design/office/o1" };

test("the profile popup shows the person, their room with a way in, and a chat input", () => {
  const tree = renderPopup({ voiceRoom: room });
  const all = nodes(tree);
  const texts = textOf(tree).join(" ");

  assert.match(texts, /Sam/);
  assert.doesNotMatch(texts, /sam@example\.com/, "how they are, not their address (the owner's call)");
  // In a room, Discord-style: the room, its workspace, and a way in.
  assert.match(texts, /In voice/);
  assert.match(texts, /joanna's Office/);
  assert.match(texts, /Design Team/);
  const goToRoom = all.find((node) => node.type === "a" && node.props.href === room.href);
  assert.ok(goToRoom, "a link into their room");
  assert.match(textOf(goToRoom).join(""), /Go to/);

  // Controls we have: open the conversation, and the chat input at the bottom.
  assert.ok(all.some((node) => textOf(node).join("") === "Open conversation"), "open conversation");
  const input = all.find((node) => node.props.placeholder === "Message Sam");
  assert.ok(input, "the chat input is there");
  assert.ok(
    all.some((node) => node.props["aria-label"] === "Send private message to Sam"),
    "the chat input can send"
  );
});

test("without a room there is no in-voice section to offer", () => {
  const tree = renderPopup();
  const texts = textOf(tree).join(" ");
  assert.doesNotMatch(texts, /In voice/);
  assert.ok(!nodes(tree).some((node) => node.type === "a"), "no room link");
  assert.ok(nodes(tree).some((node) => node.props.placeholder === "Message Sam"), "chat input stays");
});

// Value: protects=clicking anyone's face shows their status line, emoji and
// all; fails_when=the popup ignores the line (the one place every face leads
// to), or shows a blank line when there is none; why_new=status lines are
// new; seam=stubbed presence; no_claim=the line's poll (status.test.mjs)
test("the profile popup shows the person's status line", () => {
  const withLine = textOf(renderPopup({}, { line: { text: "At lunch", emoji: "🍔" } })).join(" ");
  assert.match(withLine, /🍔/);
  assert.match(withLine, /At lunch/);
  const without = nodes(renderPopup()).filter((node) => node.props["data-status-line"]);
  assert.equal(without.length, 0, "no empty line when there is none");
  // The owner's call: the card says how someone is, not their address.
  assert.doesNotMatch(withLine, /sam@example\.com/, "no email under the name");
  assert.doesNotMatch(textOf(renderPopup()).join(" "), /sam@example\.com/);
});

// Value: protects=an owner or admin can move someone from their profile,
// the keyboard and screen-reader path to the room list's drag and drop;
// fails_when=the popup offers no way to move, offers it to everyone, or
// sends the wrong room; why_new=admins move people between rooms (plan
// section 6); seam=stubbed UI primitives; no_claim=which rooms are offered
// (the room list decides, office-components.test.mjs)
test("an owner or admin can move someone from their profile", () => {
  const moved = [];
  const tree = renderPopup({ voiceRoom: room, moveTo: { rooms: [{ id: "o1", title: "Focus" }, { id: "o3", title: "Lobby" }], onMove: (id) => moved.push(id) } });
  const all = nodes(tree);
  const picker = all.find((node) => node.type === "select");
  assert.equal(picker.props["aria-label"], "Move Sam to");
  assert.deepEqual(nodes(picker.props.children).map((node) => node.props.value), ["o1", "o3"]);
  all.find((node) => node.type === "button" && textOf(node).join("") === "Move").props.onClick();
  assert.deepEqual(moved, ["o1"], "the room chosen, the first to begin with");

  assert.ok(!nodes(renderPopup({ voiceRoom: room })).some((node) => node.type === "select"), "nothing to move with otherwise");
  assert.ok(!nodes(renderPopup({ voiceRoom: room, moveTo: { rooms: [], onMove() {} } })).some((node) => node.type === "select"), "nor with nowhere to go");
});

// Value: protects=an instance admin can mute and disconnect from the profile, the keyboard and touch way
// to the right-click menu; fails_when=the buttons are missing, offered to everyone, or name another person;
// seam=stubbed UI primitives and moderation; no_claim=the server's check (call-moderation.test.mjs)
test("an instance admin can mute or disconnect someone from their profile", () => {
  const acted = [];
  const moderation = { canActOn: (id) => id !== "a", act: (...args) => acted.push(args) };
  const inCall = { officeId: "o1", micOn: true };
  const buttons = (tree) => nodes(tree).filter((node) => node.type === "button");
  const labels = (tree) => buttons(tree).map((node) => textOf(node).join(""));
  const tree = renderPopup({ voiceRoom: room, inCall }, { moderation });
  for (const label of ["Mute", "Disconnect"]) buttons(tree).find((node) => textOf(node).join("") === label).props.onClick();
  const who = { officeId: "o1", identity: "b", name: "Sam", micOn: true };
  assert.deepEqual(acted, [["mute", who], ["disconnect", who]]);
  const muted = labels(renderPopup({ voiceRoom: room, inCall: { ...inCall, micOn: false } }, { moderation }));
  assert.ok(muted.includes("Disconnect") && !muted.some((label) => /mute/i.test(label)), "nothing about the microphone once it is off");
  for (const without of [renderPopup({ voiceRoom: room, inCall }), renderPopup({ voiceRoom: room }, { moderation }),
    renderPopup({ voiceRoom: room, inCall, user: { ...person, id: "a" } }, { moderation })]) {
    assert.ok(!labels(without).includes("Disconnect"));
  }
});
