import { inviteRecoveryStub } from "./support/invite-recovery-stub.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { loader } from "./support/source-loader.mjs";

test("copy failure preserves a labeled selectable link and announces manual copying without throwing", async (t) => {
  let cursor = 0; const slots = [];
  const react = { ...React, useId: () => "copy-link", useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], (v) => { slots[i] = v; }]; } };
  const { CopyField } = loader({ react })("src/components/workspace/copy-field.tsx");
  assert.equal(typeof CopyField, "function");
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("denied"); } } });
  t.after(() => { if (previous) Object.defineProperty(navigator, "clipboard", previous); else delete navigator.clipboard; });
  const render = () => { cursor = 0; return CopyField({ label: "Invite link", value: "https://example.com/join/code" }); };
  const nodes = (node) => !React.isValidElement(node) ? [] : [node, ...React.Children.toArray(node.props.children).flatMap(nodes)];
  let tree = render();
  const button = nodes(tree).find((node) => node.props.onClick);
  await button.props.onClick(); tree = render();
  const all = nodes(tree);
  assert.match(JSON.stringify(tree), /select.*copy/i);
  assert.ok(all.some((node) => node.props.role === "status"));
  const input = all.find((node) => node.props.readOnly);
  assert.equal(input.props.value, "https://example.com/join/code");
  assert.ok(all.some((node) => node.type === "label" && node.props.htmlFor === input.props.id));
});

test("a lost invite response preserves its server-issued operation and reconciles without replaying the batch", async (t) => {
  let cursor = 0, sends = 0, checks = 0, starts = 0, sentOperation, checkedOperation;
  const issued = "v1.1795000000000.00000000-0000-4000-8000-000000000001";
  t.mock.method(crypto, "randomUUID", () => { throw new Error("client secure-context crypto unavailable"); });
  const slots = [];
  const react = { ...React,
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], (v) => { slots[i] = typeof v === "function" ? v(slots[i]) : v; }]; },
    useRef(initial) { const i = cursor++; if (!(i in slots)) slots[i] = { current: initial }; return slots[i]; },
    useSyncExternalStore(_subscribe, _client, server) { return server(); },
  };
  const data = { sent: ["one@example.com"], alreadyMembers: [], failed: ["two@example.com"], notSent: [] };
  const { InvitePeople } = loader({ react, "@/components/app-origin": { useAppOrigin: () => "https://office.example.com" }, "@/actions/workspaces": { getWorkspaceInviteSettings: async () => { throw new Error("unused read"); } }, "@/components/workspace/invite-recovery-provider": inviteRecoveryStub(), "@/actions/invites": {
    async beginWorkspaceInviteRequest() { starts++; return { success: true, data: { operationId: issued } }; },
    async sendWorkspaceInvites(_ws, _emails, operation) { sends++; sentOperation = operation; throw new Error("response lost after commit"); },
    async checkWorkspaceInvites(_ws, _emails, operation) { checks++; checkedOperation = operation; return { success: true, data }; },
  } })("src/components/workspace/invite-people.tsx");
  const nodes = (node) => !React.isValidElement(node) ? [] : [node, ...React.Children.toArray(node.props.children).flatMap(nodes)];
  const render = () => { cursor = 0; return InvitePeople({ workspaceId: "ws", inviteCode: "code" }); };
  const input = (tree) => nodes(tree).find((node) => node.props.id === "invite-emails");
  let tree = render(); input(tree).props.onChange({ target: { value: "one@example.com, two@example.com" } });
  await nodes(render()).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  tree = render();
  assert.equal(input(tree).props.value, "one@example.com, two@example.com");
  await nodes(tree).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  assert.equal(sends, 1); assert.equal(starts, 1); assert.equal(sentOperation, issued);
  const check = nodes(tree).find((node) => node.props.children === "Check results");
  await check.props.onClick(); tree = render();
  assert.equal(checks, 1); assert.equal(sentOperation, checkedOperation);
  assert.equal(input(tree).props.value, "two@example.com");
  assert.ok(nodes(tree).some((node) => node.type === "h3" && node.props.children === "Couldn’t send"));
  assert.equal(sends, 1);
});

test("a full workspace preserves the email draft and only a successful seat check enables sending", async () => {
  let cursor = 0, reads = 0, sends = 0, starts = 0, updated;
  const slots = [];
  const react = { ...React,
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], (v) => { slots[i] = typeof v === "function" ? v(slots[i]) : v; }]; },
    useRef(initial) { const i = cursor++; if (!(i in slots)) slots[i] = { current: initial }; return slots[i]; },
    useSyncExternalStore(_subscribe, _client, server) { return server(); },
  };
  const { InvitePeople } = loader({ react, "@/components/app-origin": { useAppOrigin: () => "https://office.example.com" }, 
    "@/actions/workspaces": { async getWorkspaceInviteSettings() { reads++; return { success: true, data: { memberCount: 1, memberLimit: 2, canManage: true } }; } },
    "@/components/workspace/invite-recovery-provider": inviteRecoveryStub(), "@/actions/invites": {
      async beginWorkspaceInviteRequest() { starts++; return { success: true, data: { operationId: "server-issued" } }; },
      async sendWorkspaceInvites() { sends++; return { success: true, data: { sent: ["one@example.com"], alreadyMembers: [], failed: [], notSent: [] } }; },
      async checkWorkspaceInvites() { throw new Error("not reconciliation"); },
    },
  })("src/components/workspace/invite-people.tsx");
  const nodes = (node) => !React.isValidElement(node) ? [] : [node, ...React.Children.toArray(node.props.children).flatMap(nodes)];
  const render = () => { cursor = 0; return InvitePeople({ workspaceId: "ws", inviteCode: "code", full: true, onAvailability(v) { updated = v; } }); };
  let tree = render();
  nodes(tree).find((n) => n.props.id === "invite-emails").props.onChange({ target: { value: "one@example.com" } });
  const submit = () => nodes(render()).find((n) => n.type === "form").props.onSubmit({ preventDefault() {} });
  await submit(); assert.equal(starts, 0); assert.equal(sends, 0);
  await nodes(render()).find((n) => n.props.children === "Check available seats").props.onClick();
  await new Promise(setImmediate); tree = render();
  assert.equal(reads, 1); assert.equal(sends, 0);
  assert.equal(nodes(tree).find((n) => n.props.id === "invite-emails").props.value, "one@example.com");
  assert.equal(updated.memberCount, 1);
  assert.equal(nodes(tree).find((n) => n.props.type === "submit").props["aria-disabled"], false);
  await submit(); assert.equal(starts, 1); assert.equal(sends, 1);
});
