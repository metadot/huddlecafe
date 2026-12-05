import { inviteRecoveryStub } from "./support/invite-recovery-stub.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { loader } from "./support/source-loader.mjs";

test("closing and reopening invitations preserves unresolved identity, payload and terminal outcomes", async () => {
  let starts = 0, sends = 0, checked;
  const data = { sent: ["one@example.com"], alreadyMembers: [], failed: ["two@example.com"], notSent: [] };
  let outcome = { success: true, data };
  const recovery = inviteRecoveryStub();
  const nodes = n => !React.isValidElement(n) ? [] : [n, ...React.Children.toArray(n.props.children).flatMap(nodes)];
  const mount = () => {
    let cursor = 0; const slots = [];
    const react = { ...React, useState(v) { const i = cursor++; if (!(i in slots)) slots[i] = v; return [slots[i], value => slots[i] = typeof value === "function" ? value(slots[i]) : value]; }, useRef(v) { const i = cursor++; if (!(i in slots)) slots[i] = { current: v }; return slots[i]; }, useSyncExternalStore(_s, _c, server) { return server(); } };
    const { InvitePeople } = loader({ react, "@/components/app-origin": { useAppOrigin: () => "https://office.example.com" }, "@/components/workspace/invite-recovery-provider": recovery, "@/actions/workspaces": {}, "@/actions/invites": { async beginWorkspaceInviteRequest() { return { success: true, data: { operationId: `request-${++starts}` } }; }, async sendWorkspaceInvites() { sends++; throw new Error("response lost"); }, async checkWorkspaceInvites(_ws, _payload, id) { checked = id; return outcome; } } })("src/components/workspace/invite-people.tsx");
    const render = () => { cursor = 0; return InvitePeople({ workspaceId: "ws", inviteCode: "current" }); };
    return { render, submit: () => nodes(render()).find(n => n.type === "form").props.onSubmit({ preventDefault() {} }) };
  };
  let ui = mount(); nodes(ui.render()).find(n => n.props.id === "invite-emails").props.onChange({ target: { value: "one@example.com, two@example.com" } });
  const pending = ui.submit();
  ui = mount();
  assert.equal(nodes(ui.render()).find(n => n.props.id === "invite-emails").props.readOnly, true);
  await ui.submit(); assert.equal(starts, 1);
  await pending; assert.equal(starts, 1);
  ui = mount();
  assert.equal(nodes(ui.render()).find(n => n.props.id === "invite-emails").props.value, "one@example.com, two@example.com");
  await ui.submit(); assert.equal(starts, 1); assert.equal(sends, 1);
  await nodes(ui.render()).find(n => n.props.children === "Check results").props.onClick();
  assert.equal(checked, "request-1");
  ui = mount(); assert.equal(nodes(ui.render()).find(n => n.props.id === "invite-emails").props.value, "two@example.com");
  assert.match(JSON.stringify(ui.render()), /Couldn’t send/);
  await ui.submit(); assert.equal(starts, 2);
  outcome = { success: false, result: "none", code: "INVITE_REQUEST_EXPIRED", error: "Reference expired" };
  await nodes(ui.render()).find(n => n.props.children === "Check results").props.onClick();
  ui = mount(); await ui.submit(); assert.equal(starts, 2, "an expired reconciliation cannot authorize a blind new send");
  assert.ok(nodes(ui.render()).some(n => n.props.children === "Check results"));
});


test("invitation recovery is isolated by session and workspace and old responses cannot clear a newer identity", () => {
  const { createInviteRecoveryStore } = loader({})("src/components/workspace/invite-recovery-provider.tsx");
  const a = createInviteRecoveryStore(), b = createInviteRecoveryStore();
  assert.equal(a.begin("ws"), true); assert.equal(a.begin("ws"), false);
  a.remember("ws", { id: "old", payload: "one@example.com" });
  assert.equal(a.begin("ws"), false); assert.equal(a.get("other"), null); assert.equal(b.get("ws"), null);
  a.forget("ws", "old"); assert.equal(a.begin("ws"), true);
  a.remember("ws", { id: "new", payload: "two@example.com" });
  a.settle("ws", "old", { sent: [], alreadyMembers: [], failed: [], notSent: [] });
  a.forget("ws", "old"); assert.equal(a.get("ws").request.id, "new");
});


test("removing the signed-in shell prevents an old issuer response from starting another session's send", async () => {
  const cleanup = [];
  const providerReact = { ...React, useState: (initial) => [initial(), () => {}], useLayoutEffect: (fn) => { cleanup.push(fn()); } };
  const { InviteRecoveryProvider } = loader({ react: providerReact })("src/components/workspace/invite-recovery-provider.tsx");
  const store = InviteRecoveryProvider({ children: null }).props.value;
  let cursor = 0, issue, sends = 0; const slots = [];
  const react = { ...React, useState(v) { const i = cursor++; if (!(i in slots)) slots[i] = v; return [slots[i], value => slots[i] = typeof value === "function" ? value(slots[i]) : value]; }, useRef(v) { const i = cursor++; if (!(i in slots)) slots[i] = { current: v }; return slots[i]; }, useSyncExternalStore(_s, _c, server) { return server(); } };
  const { InvitePeople } = loader({ react, "@/components/app-origin": { useAppOrigin: () => "https://office.example.com" }, "@/components/workspace/invite-recovery-provider": inviteRecoveryStub(store), "@/actions/workspaces": {}, "@/actions/invites": {
    beginWorkspaceInviteRequest: () => new Promise(resolve => { issue = resolve; }),
    sendWorkspaceInvites: async () => { sends++; return { success: true, data: { sent: [], alreadyMembers: [], failed: [], notSent: [] } }; },
  } })("src/components/workspace/invite-people.tsx");
  const nodes = n => !React.isValidElement(n) ? [] : [n, ...React.Children.toArray(n.props.children).flatMap(nodes)];
  const render = () => { cursor = 0; return InvitePeople({ workspaceId: "ws", inviteCode: "code" }); };
  nodes(render()).find(n => n.props.id === "invite-emails").props.onChange({ target: { value: "one@example.com" } });
  const pending = nodes(render()).find(n => n.type === "form").props.onSubmit({ preventDefault() {} });
  cleanup.forEach(fn => fn?.());
  issue({ success: true, data: { operationId: "old-session-request" } }); await pending;
  assert.equal(sends, 0);
  assert.equal(store.get("ws"), null);
});
