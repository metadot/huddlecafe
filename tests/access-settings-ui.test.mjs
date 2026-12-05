import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { loader } from "./support/source-loader.mjs";

function component(overrides) {
  let cursor = 0; const slots = [];
  const react = { ...React,
    useEffect(fn, deps) { const i = cursor++; const old = slots[i]; if (!old || deps.some((v, n) => v !== old.deps[n])) { old?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; } },
    useState(initial) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], (v) => { slots[i] = typeof v === "function" ? v(slots[i]) : v; }]; },
    useRef(initial) { const i = cursor++; if (!(i in slots)) slots[i] = { current: initial }; return slots[i]; },
    useSyncExternalStore(_subscribe, _client, server) { return server(); },
  };
  const initial = { inviteCode: "old-code", defaultTenancy: "tenant", memberLimit: 1, memberCount: 1, isOwner: true, canManage: true, slug: "team" };
  const { AccessSettingsForm } = loader({ react, "@/components/app-origin": { useAppOrigin: () => "https://office.example.com" }, 
    "@/lib/auth": { getCurrentUser: async () => ({ id: "owner", status: "active" }) },
    "@/components/workspace/onboarding-provider": { invalidateOnboarding() {} },
    "@/actions/workspaces": overrides,
  })("src/components/workspace/access-settings-form.tsx");
  const render = (next = initial) => { cursor = 0; return AccessSettingsForm({ workspaceId: "ws", initial: next, canManage: true, settingsLinkLabel: null }); };
  const nodes = (node) => !React.isValidElement(node) ? [] : [node, ...React.Children.toArray(node.props.children).flatMap(nodes)];
  return { render, nodes, initial };
}

test("lost link replacement response runs one read-only reconciliation, never a second rotation", async () => {
  let writes = 0, reads = 0, reject, resolveRead;
  const f = component({
    regenerateInviteCode() { writes++; return new Promise((_ok, fail) => { reject = fail; }); },
    getWorkspaceInviteSettings() { reads++; return new Promise((ok) => { resolveRead = ok; }); },
  });
  const replace = f.nodes(f.render()).find((node) => node.props.children === "Replace link");
  const operation = replace.props.onClick();
  replace.props.onClick(); await new Promise(setImmediate); assert.equal(writes, 1);
  reject(new Error("response lost after commit")); await new Promise(setImmediate);
  assert.equal(reads, 1);
  let tree = f.render();
  assert.equal(f.nodes(tree).find((node) => node.props.children === "Replace invite link").props["aria-disabled"], true);
  assert.equal(f.nodes(tree).find((node) => node.type === "select").props["aria-disabled"], false);
  resolveRead({ success: true, data: { ...f.initial, inviteCode: "committed-new-code" } });
  await operation; await new Promise(setImmediate); tree = f.render();
  assert.equal(writes, 1);
  assert.ok(JSON.stringify(tree).includes("committed-new-code"));
  assert.equal(f.nodes(tree).find((node) => node.type === "select").props["aria-disabled"], false);
});

test("a confirmed tenancy refusal preserves the last committed value and clears pending state", async () => {
  const f = component({ updateDefaultTenancy: async () => ({ success: false, error: "Current permission refused" }) });
  f.nodes(f.render()).find((node) => node.type === "select").props.onChange({ target: { value: "visitor" } });
  await new Promise(setImmediate);
  const tree = f.render(), select = f.nodes(tree).find((node) => node.type === "select");
  assert.equal(select.props.value, "tenant"); assert.equal(select.props["aria-disabled"], false);
  assert.match(JSON.stringify(tree), /Current permission refused/);
});

test("link recovery and tenancy saves have independent state and never overwrite each other", async () => {
  let rejectLink, resolveRead, tenancyWrites = 0;
  const f = component({
    regenerateInviteCode() { return new Promise((_ok, fail) => { rejectLink = fail; }); },
    getWorkspaceInviteSettings() { return new Promise((ok) => { resolveRead = ok; }); },
    async updateDefaultTenancy(_workspace, value) { tenancyWrites++; return { success: true, data: { defaultTenancy: value } }; },
  });
  const linkOperation = f.nodes(f.render()).find((node) => node.props.children === "Replace link").props.onClick();
  let select = f.nodes(f.render()).find((node) => node.type === "select");
  assert.equal(select.props["aria-disabled"], false, "a pending link must not block a tenancy save");
  select.props.onChange({ target: { value: "visitor" } });
  await new Promise(setImmediate);
  assert.equal(tenancyWrites, 1);
  rejectLink(new Error("response lost")); await new Promise(setImmediate);
  resolveRead({ success: true, data: { ...f.initial, inviteCode: "reconciled-code" } });
  await linkOperation;
  const tree = f.render(), nodes = f.nodes(tree);
  assert.equal(nodes.find((node) => node.type === "select").props.value, "visitor", "an older link snapshot must not overwrite the completed tenancy save");
  assert.match(JSON.stringify(tree), /reconciled-code/);
  assert.equal(nodes.find((node) => node.props.id === "invite-link-feedback").props.children, "Current link checked.");
  assert.equal(nodes.find((node) => node.props.id === "new-member-feedback").props.children, "Saved.");
});

test("an authoritative access refusal during link recovery removes the invitation", async () => {
  const f = component({ regenerateInviteCode: async () => { throw new Error("lost"); }, getWorkspaceInviteSettings: async () => ({ success: false, error: "Workspace not found" }) });
  await f.nodes(f.render()).find((node) => node.props.children === "Replace link").props.onClick();
  await new Promise(setImmediate);
  const tree = JSON.stringify(f.render());
  assert.ok(!tree.includes("old-code")); assert.match(tree, /Only the workspace owner and admins/);
});

test("a lost tenancy commit reconciles a later competing value and offers a manual check after a failed read",async()=>{
 let writes=0,reads=0;
 const f=component({updateDefaultTenancy:async()=>{writes++;throw new Error("committed response lost")},getWorkspaceInviteSettings:async()=>{if(++reads===1)throw new Error("read unavailable");return{success:true,data:{...f.initial,defaultTenancy:"tenant"}}}});
 f.nodes(f.render()).find(n=>n.type==="select").props.onChange({target:{value:"visitor"}});await new Promise(setImmediate);
 let tree=f.render();assert.match(JSON.stringify(tree),/Reference:/);assert.equal(f.nodes(tree).find(n=>n.type==="select").props["aria-disabled"],true);
 f.nodes(tree).find(n=>n.props.children==="Check current new member setting").props.onClick();await new Promise(setImmediate);
 tree=f.render();assert.equal(f.nodes(tree).find(n=>n.type==="select").props.value,"tenant");assert.equal(f.nodes(tree).find(n=>n.type==="select").props["aria-disabled"],false);assert.equal(writes,1);assert.equal(reads,2);
});


test("same-workspace refreshed props read current settings instead of retaining a replaced link", async () => {
  let reads = 0;
  const f = component({ getWorkspaceInviteSettings: async () => { reads++; return { success: true, data: { ...f.initial, inviteCode: "server-current" } }; } });
  f.render();
  const refreshed = { ...f.initial, inviteCode: "server-current" };
  f.render(refreshed); await new Promise(setImmediate);
  assert.match(JSON.stringify(f.render(refreshed)), /server-current/);
  assert.ok(!JSON.stringify(f.render(refreshed)).includes('old-code'));
  assert.equal(reads, 1);
});


test("a server-refresh read cannot overwrite a link committed after that read started", async () => {
  let resolveRead;
  const f = component({
    getWorkspaceInviteSettings: () => new Promise(resolve => { resolveRead = resolve; }),
    regenerateInviteCode: async () => ({ success: true, data: { inviteCode: "local-committed" } }),
  });
  f.render();
  const refreshed = { ...f.initial, inviteCode: "remote-before-local" };
  let tree = f.render(refreshed);
  await f.nodes(tree).find(n => n.props.children === "Replace link").props.onClick();
  resolveRead({ success: true, data: { ...refreshed } }); await new Promise(setImmediate);
  tree = f.render(refreshed);
  assert.match(JSON.stringify(tree), /local-committed/);
  assert.ok(!JSON.stringify(tree).includes("remote-before-local"));
});


test("a refresh started during a pending write cannot apply its older value after that write completes", async () => {
  let resolveRead, resolveWrite;
  const f = component({
    getWorkspaceInviteSettings: () => new Promise(resolve => { resolveRead = resolve; }),
    regenerateInviteCode: () => new Promise(resolve => { resolveWrite = resolve; }),
  });
  const operation = f.nodes(f.render()).find(n => n.props.children === "Replace link").props.onClick();
  await new Promise(setImmediate);
  const refreshed = { ...f.initial, inviteCode: "snapshot-before-commit" };
  f.render(refreshed);
  resolveWrite({ success: true, data: { inviteCode: "committed-after-refresh" } }); await operation;
  resolveRead({ success: true, data: refreshed }); await new Promise(setImmediate);
  const tree = JSON.stringify(f.render(refreshed));
  assert.match(tree, /committed-after-refresh/);
  assert.ok(!tree.includes("snapshot-before-commit"));
});
