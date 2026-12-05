import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import React from "react";
import { loader } from "./support/source-loader.mjs";

// Run the actual room entry function; media/provider descendants are deliberately not mounted.
// Value: protects=opening an invite never asks for a token or discards an existing call;
// fails_when=the room mount calls join before explicit consent; no_claim=native permission UI.
test("invite preview waits for explicit Join and explains an existing call switch", () => {
  const source = readFileSync("src/components/office/office-room.tsx", "utf8");
  const ast = ts.createSourceFile("room.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "OfficeRoom");
  const compiled = ts.transpileModule(declaration.getText(ast), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText;
  let cursor = 0;
  const slots = [];
  let joins = 0;
  const call = { join() { joins++; }, joined: { id: "old-room", name: "Focus" }, refusal: null };
  const state = (initial) => { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], (value) => { slots[i] = value; }]; };
  const evaluated = { exports: {} };
  new Function("require", "exports", "useCall", "useWorkspaceState", "useState", "useEffect", "Link", "workspacePath", "Loader2", "WorkspaceStateNotice", "RoomContent", "Refused", "KnockAtDoor", "InviteRoomPreview", compiled)(
    (name) => name === "react/jsx-runtime" ? awaitlessRuntime : null, evaluated.exports,
    () => call, () => null, state, (fn) => fn(), "a", (slug) => `/workspace/${slug}`, "span", "div", "div", "div", "div", "preview",
  );
  const props = { officeId: "common", officeName: "Common Room", workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team", invitePreview: true };
  const render = () => { cursor = 0; return evaluated.exports.OfficeRoom(props); };
  let tree = render();
  assert.equal(joins, 0);
  const elements = [];
  function walk(node) { if (!React.isValidElement(node)) return; elements.push(node); React.Children.forEach(node.props.children, walk); }
  walk(tree);
  const preview = elements.find((node) => node.type === "preview");
  assert.equal(preview.props.currentRoom, "Focus");
  assert.equal(preview.props.joining, false);
  preview.props.onJoin(); render();
  assert.equal(joins, 1);
  assert.equal(call.joined.id, "old-room", "provider remains responsible for admission and switching");
});

// jsx-runtime is a normal dependency, separate from the provider descendants.
import * as awaitlessRuntime from "react/jsx-runtime";

// Value: protects=one explicit retry works after preview remount; fails_when=only
// local consent changes while the persistent provider keeps its same-room refusal;
// seam=actual OfficeRoom entry handler; no_claim=live media admission or native UI.
test("a remounted invitation preview retries an existing refusal on the first explicit click", () => {
  const source = readFileSync("src/components/office/office-room.tsx", "utf8");
  const ast = ts.createSourceFile("room.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declaration = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "OfficeRoom");
  const compiled = ts.transpileModule(declaration.getText(ast), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText;
  let cursor = 0, retries = 0, joins = 0;
  const slots = [];
  const call = {
    join() { joins++; },
    retry() { retries++; call.refusal = null; },
    joined: { id: "old-room", name: "Focus" },
    refusal: { officeId: "common", kind: "error", message: "Connection failed. Try again." },
  };
  const state = (initial) => { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], (value) => { slots[i] = value; }]; };
  const evaluated = { exports: {} };
  new Function("require", "exports", "useCall", "useWorkspaceState", "useState", "useEffect", "Link", "workspacePath", "Loader2", "WorkspaceStateNotice", "RoomContent", "Refused", "KnockAtDoor", "InviteRoomPreview", compiled)(
    (name) => name === "react/jsx-runtime" ? awaitlessRuntime : null, evaluated.exports,
    () => call, () => null, state, (fn) => fn(), "a", (slug) => `/workspace/${slug}`, "span", "div", "div", "div", "div", "preview",
  );
  const props = { officeId: "common", officeName: "Common Room", workspaceId: "ws", workspaceSlug: "team", workspaceName: "Team", invitePreview: true };
  const render = () => { cursor = 0; return evaluated.exports.OfficeRoom(props); };
  const findPreview = (node) => !React.isValidElement(node) ? null : node.type === "preview" ? node : React.Children.toArray(node.props.children).map(findPreview).find(Boolean);
  const preview = findPreview(render());
  assert.match(preview.props.reason, /Connection failed/);
  assert.equal(joins, 0, "remount alone cannot request admission");
  assert.equal(retries, 0);
  preview.props.onJoin();
  render();
  assert.equal(retries, 1, "the first explicit click retries the persistent refusal");
  assert.equal(joins, 1);
  assert.equal(call.refusal, null);
  assert.equal(call.joined.id, "old-room", "admission retains responsibility for switching calls");
});

test("a changed room or invitation consent mode gets a fresh client entry state", async () => {
  const OfficeRoom = () => null;
  const page = loader({
    "@/lib/auth": { getCurrentUser: async () => ({ id: "owner" }) },
    "@/lib/workspace-pages": { resolveWorkspaceForPage: async () => ({ success: true, data: { id: "ws", slug: "team", name: "Team", canonical: true, isOwner: true } }) },
    "@/actions/offices": { getOffice: async (id) => ({ success: true, data: { id, workspaceId: "ws", name: "Common Room", ownerId: null } }) },
    "@/components/office/office-room": { OfficeRoom },
    "@/components/office/floor-transition": { FloorTransition: "div" },
  })("src/app/(main)/workspace/[workspaceSlug]/(floor)/office/[officeId]/page.tsx").default;
  const room = (node) => {
    if (!React.isValidElement(node)) return null;
    if (node.type === OfficeRoom) return node;
    return React.Children.toArray(node.props.children).map(room).find(Boolean);
  };
  const regular = room(await page({ params: Promise.resolve({ workspaceSlug: "team", officeId: "common" }) }));
  const preview = room(await page({ params: Promise.resolve({ workspaceSlug: "team", officeId: "common" }), searchParams: Promise.resolve({ entry: "invite" }) }));
  assert.equal(preview.props.invitePreview, true);
  assert.notEqual(regular.key, preview.key, "a previous call entry must not carry its consent into preview");
});

test("canonical workspace redirects preserve invitation consent instead of auto-entering",async()=>{
 const page=loader({
  "@/lib/auth":{getCurrentUser:async()=>({id:"owner"})},
  "@/lib/workspace-pages":{resolveWorkspaceForPage:async()=>({success:true,data:{id:"ws",slug:"team",name:"Team",canonical:false,isOwner:true}})},
  "@/actions/offices":{getOffice:async()=>{throw new Error("canonical redirect must precede room reads")}},
  "next/navigation":{redirect:destination=>{throw new Error(destination)}},
  "@/components/office/office-room":{OfficeRoom:()=>null},
 })("src/app/(main)/workspace/[workspaceSlug]/(floor)/office/[officeId]/page.tsx").default;
 await assert.rejects(page({params:Promise.resolve({workspaceSlug:"ws",officeId:"common"}),searchParams:Promise.resolve({entry:"invite"})}),{message:"/workspace/team/office/common?entry=invite"});
});
