import test from 'node:test';
import assert from 'node:assert/strict';
import { loader } from './support/source-loader.mjs';
const state = (readerId, id, status) => ({ readerId, id, status, name: id, slug: id, role: 'user', theme: 'default', notice: null, reason: null, contact: null, settingsLinkLabel: null });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
test('workspace authority fences older polls, account switches and independent recovery targets', () => {
  const store = loader({})('src/components/workspace/workspace-state-store.ts');
  store.setWorkspaceStateReader('a');
  const older = store.beginWorkspaceStateRead(['one', 'two']);
  const newer = store.beginWorkspaceStateRead(['one']);
  assert.equal(store.publishWorkspaceState(state('a', 'one', 'closed'), newer), true);
  assert.equal(store.publishWorkspaceState(state('a', 'one', 'open'), older), false);
  assert.equal(store.publishWorkspaceState(state('a', 'two', 'open'), older), true);
  assert.equal(store.workspaceState('one').status, 'closed');
  store.setWorkspaceStateReader('b');
  assert.equal(store.publishWorkspaceState(state('a', 'one', 'open'), newer), false);
  assert.equal(store.workspaceState('one'), null);
  const current = store.beginWorkspaceStateRead(['one']);
  store.publishWorkspaceUnavailable('one', current);
  assert.equal(store.workspaceUnavailable('one'), true);
  assert.equal(store.publishWorkspaceState(state('b', 'one', 'open'), store.beginWorkspaceStateRead(['one'])), true);
  assert.equal(store.workspaceUnavailable('one'), false);
});
test('concurrent focus reads coalesce and old-account responses cannot refill a new session', async t => {
  const store = loader({})('src/components/workspace/workspace-state-store.ts');
  const first = deferred(), second = deferred(); let calls = 0;
  t.mock.method(globalThis, 'fetch', () => (++calls === 1 ? first : second).promise);
  store.setWorkspaceStateReader('a');
  const old = store.refreshWorkspaceState('one');
  assert.equal(store.refreshWorkspaceState('one'), old);
  store.setWorkspaceStateReader('b');
  const fresh = store.refreshWorkspaceState('one');
  second.resolve(Response.json({ state: state('b', 'one', 'closed') }));
  assert.equal((await fresh).status, 'closed');
  first.resolve(Response.json({ state: state('a', 'one', 'open') }));
  assert.equal(await old, null);
  assert.equal(store.workspaceState('one').readerId, 'b');
  assert.equal(store.workspaceState('one').status, 'closed');
  assert.equal(calls, 2);
});

test('a focus read superseded by newer room evidence returns that current authority to its caller',async t=>{
 const store=loader({})('src/components/workspace/workspace-state-store.ts');store.setWorkspaceStateReader('a');
 const response=deferred();t.mock.method(globalThis,'fetch',()=>response.promise);
 const refresh=store.refreshWorkspaceState('one');
 store.publishWorkspaceState(state('a','one','closed'),store.beginWorkspaceStateRead(['one']));
 response.resolve(Response.json({state:state('a','one','open')}));
 assert.equal((await refresh)?.status,'closed');
 assert.equal(store.workspaceState('one').status,'closed');
});

test('an enforcement event can demand a new read instead of sharing a pre-event response',async t=>{
 const store=loader({})('src/components/workspace/workspace-state-store.ts');store.setWorkspaceStateReader('a');
 const old=deferred(),next=deferred();let calls=0;t.mock.method(globalThis,'fetch',()=>++calls===1?old.promise:next.promise);
 const before=store.refreshWorkspaceState('one');const after=store.refreshWorkspaceState('one',{fresh:true});
 assert.equal(calls,2);next.resolve(Response.json({state:state('a','one','closed')}));assert.equal((await after).status,'closed');
 old.resolve(Response.json({state:state('a','one','open')}));await before;assert.equal(store.workspaceState('one').status,'closed');
});

test('scoped shared feeds pause on suspension and resume only the workspace whose authority returns',async t=>{
 const oldDocument=globalThis.document,oldWindow=globalThis.window,intervals=[];let cleanup=[];
 globalThis.document={visibilityState:'visible',addEventListener(){},removeEventListener(){}};
 globalThis.window={setInterval:fn=>(intervals.push(fn),intervals.length),clearInterval(){},addEventListener(){},removeEventListener(){}};
 t.after(()=>{cleanup.forEach(fn=>fn());if(oldDocument===undefined)delete globalThis.document;else globalThis.document=oldDocument;if(oldWindow===undefined)delete globalThis.window;else globalThis.window=oldWindow;});
 const load=loader({}),store=load('src/components/workspace/workspace-state-store.ts');store.setWorkspaceStateReader('a');
 const reads={one:0,two:0};const feed=load('src/components/office/workspace-feed.ts').createWorkspaceFeed({empty:{},intervalMs:5000,read:async id=>{reads[id]++;return{kind:'value',value:{[id]:reads[id]}};}});
 cleanup=[feed.subscribe('one',()=>{}),feed.subscribe('two',()=>{})];await new Promise(setImmediate);
 store.publishWorkspaceState(state('a','one','suspended'),store.beginWorkspaceStateRead(['one']));
 intervals.forEach(fn=>fn());await new Promise(setImmediate);assert.equal(reads.one,1);assert.equal(reads.two,2);assert.deepEqual(feed.snapshot('one'),{});
 store.publishWorkspaceState(state('a','one','open'),store.beginWorkspaceStateRead(['one']));await new Promise(setImmediate);assert.equal(reads.one,2);assert.equal(reads.two,2);
});

test('a late server-rendered initial value cannot resurrect a workspace already marked unavailable',async t=>{
 const React=await import('react'),effects=[];
 const react={...React,useContext:()=>null,useSyncExternalStore:(_subscribe,snapshot)=>snapshot(),useEffect:fn=>effects.push(fn)};
 const load=loader({react,'next/navigation':{useRouter:()=>({refresh(){}})},'next/link':{default:()=>null}});
 const store=load('src/components/workspace/workspace-state-store.ts');store.setWorkspaceStateReader('a');store.publishWorkspaceUnavailable('one',store.beginWorkspaceStateRead(['one']));
 const oldWindow=globalThis.window,oldDocument=globalThis.document;
 globalThis.window={addEventListener(){},removeEventListener(){}};globalThis.document={visibilityState:'hidden',addEventListener(){},removeEventListener(){}};
 t.after(()=>{if(oldWindow===undefined)delete globalThis.window;else globalThis.window=oldWindow;if(oldDocument===undefined)delete globalThis.document;else globalThis.document=oldDocument;});
 load('src/components/workspace/workspace-state-provider.tsx').WorkspaceStateProvider({initial:state('a','one','open'),children:'private descendant'});
 effects.forEach(fn=>fn());assert.equal(store.workspaceUnavailable('one'),true);assert.equal(store.workspaceState('one'),null);
});

test('focus recovery refreshes suspended server output once when access returns, without a periodic state timer',async t=>{
 const React=await import('react'),effects=[],events=new Map();let refreshes=0;
 const react={...React,useContext:()=>null,useSyncExternalStore:(_subscribe,snapshot)=>snapshot(),useEffect:fn=>effects.push(fn)};
 const load=loader({react,'next/navigation':{useRouter:()=>({refresh(){refreshes++;}})},'next/link':{default:()=>null}});
 const oldWindow=globalThis.window,oldDocument=globalThis.document;let cleanup=[];
 globalThis.window={addEventListener:(name,fn)=>events.set(name,fn),removeEventListener(){}};globalThis.document={visibilityState:'visible',addEventListener(){},removeEventListener(){}};
 t.after(()=>{cleanup.forEach(fn=>fn?.());if(oldWindow===undefined)delete globalThis.window;else globalThis.window=oldWindow;if(oldDocument===undefined)delete globalThis.document;else globalThis.document=oldDocument;});
 t.mock.method(globalThis,'fetch',async()=>Response.json({state:state('a','one','open')}));
 load('src/components/workspace/workspace-state-provider.tsx').WorkspaceStateProvider({initial:state('a','one','suspended'),children:'suspended server output'});
 cleanup=effects.map(fn=>fn());events.get('focus')();events.get('focus')();await new Promise(setImmediate);assert.equal(refreshes,1);
});
