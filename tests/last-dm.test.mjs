import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import path from "node:path";
import {test} from "node:test";
import React from "react";
import ts from "typescript";

function load(file,deps={},globals={}) {
 const filename=path.resolve(file),require=createRequire(filename),sourceModule={exports:{}};
 const {outputText}=ts.transpileModule(readFileSync(filename,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,jsx:ts.JsxEmit.ReactJSX}});
 new Function("require","module","exports",...Object.keys(globals),outputText)(name=>Object.hasOwn(deps,name)?deps[name]:require(name),sourceModule,sourceModule.exports,...Object.values(globals));
 return sourceModule.exports;
}
const tick=()=>new Promise(setImmediate);
const ok=data=>({success:true,data});

function restore({result=ok({id:"canonical",workspaceId:"w"}),saved="last",unread=ok(null)}={}) {
 const effects=[],replaced=[],forgotten=[],asked=[],lookups=[];
 const listeners=new Map();
 const document={addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name)};
 const window={location:{href:"http://localhost/workspace/team/chat"},addEventListener:document.addEventListener,removeEventListener:document.removeEventListener};
 class Element { constructor(matches={}) { this.matches=matches; } closest(selector) { return this.matches[selector]??null; } }
 const chat={user:{id:"me"},directoryWorkspace:{id:"w",slug:"team",name:"Team"},recents:[],summaryLoading:false,dmNavigationVersion:()=>0};
 const {NoConversation}=load("src/app/(main)/workspace/[workspaceSlug]/chat/no-conversation.tsx",{
  react:{...React,useEffect:fn=>effects.push(fn)},
  "next/navigation":{useRouter:()=>({replace:href=>replaced.push(href)})},
  "@/actions/messages":{getConversation:async id=>{asked.push(id);return typeof result==="function"?result():result;},getLatestUnreadConversation:async id=>{lookups.push(id);return typeof unread==="function"?unread():unread;}},
  "@/lib/last-conversation":{readLastConversation:()=>saved,forgetConversation:(...args)=>forgotten.push(args)},
  "@/components/chat/chat-panel":{useChatPanel:()=>chat,conversationPath:(slug,id)=>`/workspace/${slug}/chat/${encodeURIComponent(id)}`},
  "@/components/layout/nav-drawer":{useNavDrawer:()=>({setOpen(){}})},
  "@/components/ui/button":{Button:()=>null},
 },{document,window,Element});
 NoConversation();
 const cleanups=effects.map(effect=>effect());
 return {asked,lookups,replaced,forgotten,cancel:()=>cleanups.forEach(fn=>fn?.()),navigate:(matches={},options={})=>listeners.get("click")?.({target:new Element(matches),button:0,...options}),back:()=>listeners.get("popstate")?.()};
}

test("Messages restores the last authorized conversation using its canonical id",async()=>{
 const w=restore();await tick();
 assert.deepEqual(w.asked,["last"]);
 assert.deepEqual(w.replaced,["/workspace/team/chat/canonical"]);
});

// Value: protects=opening Messages lands on the newest unread conversation, before the one last read;
// fails_when=the remembered thread wins over a waiting message, or an old thread with no workspace goes to the wrong address;
// seam=stubbed actions; no_claim=which thread is newest (chat-workspace-scope.test.mjs)
test("Messages opens the latest unread conversation first",async()=>{
 const w=restore({unread:ok({id:"waiting",workspaceId:"w"})});await tick();
 assert.deepEqual(w.lookups,["w"]);assert.deepEqual(w.replaced,["/workspace/team/chat/waiting"]);
 const first=restore({saved:null,unread:ok({id:"waiting",workspaceId:"w"})});await tick();
 assert.deepEqual(first.replaced,["/workspace/team/chat/waiting"],"with nothing remembered in this browser too");
 const old=restore({unread:ok({id:"old one",workspaceId:null})});await tick();assert.deepEqual(old.replaced,["/chat/old%20one"]);
});

// Value: protects=a failed unread lookup still restores the last conversation, and a late one never overrides a choice;
// fails_when=an outage leaves an empty page, or a slow answer takes someone off the thread they just picked; seam=stubbed actions
test("a failed or late unread lookup does not get in the way",async()=>{
 for(const unread of [{success:false,code:"UNAVAILABLE"},()=>Promise.reject(new Error("offline"))]) {
  const w=restore({unread});await tick();assert.deepEqual(w.replaced,["/workspace/team/chat/canonical"]);
 }
 let finish;
 const w=restore({unread:()=>new Promise(resolve=>{finish=resolve;})});await tick();
 assert.deepEqual(w.replaced,[],"the remembered thread waits for the answer");
 w.navigate({"[data-chat-recipient]":{}});finish(ok({id:"waiting",workspaceId:"w"}));await tick();assert.deepEqual(w.replaced,[]);
});

test("an inaccessible or cross-workspace last DM falls back to the list",async()=>{
 for(const result of [{success:false,code:"NOT_FOUND"},{success:false,code:"FORBIDDEN"},ok({id:"elsewhere",workspaceId:"another"})]) {
  const w=restore({result});await tick();assert.deepEqual(w.replaced,[]);assert.deepEqual(w.forgotten,[["me","w","last"]]);
 }
 const absent=restore({saved:null});await tick();assert.deepEqual(absent.asked,[]);
 const transient=restore({result:{success:false,code:"UNAVAILABLE"}});await tick();assert.deepEqual(transient.forgotten,[]);
});

test("a late restore cannot replace a conversation the person chose themselves",async()=>{
 let finish;
 const w=restore({result:()=>new Promise(resolve=>{finish=resolve;})});
 w.cancel();finish(ok({id:"old",workspaceId:"w"}));await tick();assert.deepEqual(w.replaced,[]);
});

// Value: protects=deliberate navigation wins over a pending remembered-thread restore;
// fails_when=a late server response redirects before the old page unmounts;
// why_new=cleanup-only coverage misses App Router's transition window; seam=none;
// no_claim=actual browser navigation scheduling
test("navigation intent wins while the Messages page is still mounted",async()=>{
 for(const navigate of [w=>w.navigate({"a[href]":{href:"http://localhost/workspace/team/chat/new",target:"",hasAttribute:()=>false}}),w=>w.navigate({"[data-chat-recipient]":{}}),w=>w.navigate({"[data-chat-recipient]":{}},{metaKey:true}),w=>w.navigate({"[data-chat-recipient]":{}},{ctrlKey:true}),w=>w.navigate({"button":{}}),w=>w.navigate({"a[href]":{href:"http://localhost/workspace/team",target:"",hasAttribute:()=>false}}),w=>w.back()]) {
  let finish;
  const w=restore({result:()=>new Promise(resolve=>{finish=resolve;})});
  navigate(w);finish(ok({id:"old",workspaceId:"w"}));await tick();
  assert.deepEqual(w.replaced,[],"an in-flight restore cannot override a deliberate navigation before unmount");
 }
});

// Value: protects=background link actions preserve the current tab's remembered-thread restore;
// fails_when=modified clicks or downloads cancel a restore without leaving the page;
// why_new=the navigation cancellation regression covers only deliberate current-tab navigation; seam=none;
// no_claim=browser download handling
test("opening another tab or downloading does not cancel this tab's restore",async()=>{
 for(const [anchor,options] of [[{target:"_blank"},{}],[{download:true},{}],[{},{ctrlKey:true}],[{},{metaKey:true}],[{},{shiftKey:true}],[{},{altKey:true}],[{},{button:1}]]) {
  let finish;
  const w=restore({result:()=>new Promise(resolve=>{finish=resolve;})});
  w.navigate({"a[href]":{href:"http://localhost/elsewhere",hasAttribute:()=>!!anchor.download,...anchor}},options);
  finish(ok({id:"old",workspaceId:"w"}));await tick();assert.deepEqual(w.replaced,["/workspace/team/chat/old"]);
 }
});

// Value: protects=authorized DM memory follows scoped or explicitly visited workspaces only;
// fails_when=a fresh legacy URL overwrites the first directory workspace's saved thread;
// why_new=storage key tests do not establish which workspace the mounted view chooses; seam=none;
// no_claim=server authorization (the page supplies an authorized view)
test("the authorized DM view remembers its conversation per user and workspace",()=>{
 const effects=[],remembered=[],reported=[];
 let lastVisitedWorkspaceId="w";
 const {ChatView}=load("src/app/(main)/workspace/[workspaceSlug]/chat/[conversationId]/chat-view.tsx",{
  react:{...React,useEffect:fn=>effects.push(fn)},
  "next/navigation":{},"@/components/chat/chat-view":{ChatView:()=>null},
  "@/lib/last-conversation":{rememberConversation:(...args)=>remembered.push(args)},
  "@/components/chat/chat-panel":{EMPTY_DRAFT:{text:""},chatDraftKey:()=>"draft",useChatPanel:()=>({user:{id:"me"},directoryWorkspace:{id:"w"},lastVisitedWorkspaceId,reportVisibleDM:id=>reported.push(id),deniedTargets:{},drafts:{},typistsFor:()=>[]})},
 });
 ChatView({conversationId:"thread",participant:{id:"other"},workspaceId:"w"});
 const cleanups=effects.map(effect=>effect());
 assert.deepEqual(remembered,[["me","w","thread"]]);
 cleanups.forEach(fn=>fn?.());assert.deepEqual(reported,["thread",null]);
 assert.equal(remembered.length,1,"leaving keeps the remembered conversation");
 effects.length=0;ChatView({conversationId:"legacy",participant:{id:"other"},workspaceId:null});effects.forEach(effect=>effect());
 assert.deepEqual(remembered[1],["me","w","legacy"],"legacy conversations use the workspace last viewed");
 lastVisitedWorkspaceId=null;effects.length=0;
 ChatView({conversationId:"fresh-legacy",participant:{id:"other"},workspaceId:null});effects.forEach(effect=>effect());
 assert.equal(remembered.length,2,"a fresh legacy URL must not overwrite an arbitrary directory fallback workspace");
});


test("conversation memory is isolated by account and workspace and survives remounts",()=>{
 const entries=new Map();
 const window={localStorage:{getItem:key=>entries.get(key)??null,setItem:(key,value)=>entries.set(key,value),removeItem:key=>entries.delete(key)}};
 const memory=load("src/lib/last-conversation.ts",{}, {window});
 memory.rememberConversation("me","team","first");memory.rememberConversation("me","club","second");memory.rememberConversation("other","team","third");
 const fresh=load("src/lib/last-conversation.ts",{}, {window});
 assert.equal(fresh.readLastConversation("me","team"),"first");assert.equal(fresh.readLastConversation("me","club"),"second");assert.equal(fresh.readLastConversation("other","team"),"third");
 fresh.forgetConversation("me","team","old");assert.equal(fresh.readLastConversation("me","team"),"first","a late failure cannot erase a newer choice");
 fresh.forgetConversation("me","team","first");assert.equal(fresh.readLastConversation("me","team"),null);
});

test("a conversation remembered under the old key name is still opened after the rename",()=>{
 const entries=new Map([['dropin.lastConversation.v1:["me","team"]',"older"]]);
 const window={localStorage:{getItem:key=>entries.get(key)??null,setItem:(key,value)=>entries.set(key,value),removeItem:key=>entries.delete(key)}};
 const memory=load("src/lib/last-conversation.ts",{}, {window});
 assert.equal(memory.readLastConversation("me","team"),"older");
 assert.deepEqual([...entries.keys()],['huddlecafe.lastConversation.v1:["me","team"]']);
});

test("blocked browser storage cannot break opening a conversation",()=>{
 const window={get localStorage(){throw Error("blocked");}};
 const memory=load("src/lib/last-conversation.ts",{}, {window});
 assert.doesNotThrow(()=>memory.rememberConversation("me","w","thread"));
 assert.equal(memory.readLastConversation("me","w"),null);
 assert.doesNotThrow(()=>memory.forgetConversation("me","w","thread"));
});


test("a pre-workspace DM can also be restored from Messages",async()=>{
 const w=restore({result:ok({id:"legacy",workspaceId:null})});await tick();
 assert.deepEqual(w.replaced,["/chat/legacy"]);
});
