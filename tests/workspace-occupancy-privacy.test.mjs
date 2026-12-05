import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { loader } from './support/source-loader.mjs';

// Value: protects=fresh occupancy privacy and admission decisions win over stale provider-outage display data;
// fails_when=an outage restores faces, counts or admission after the owner restricts visibility;
// why_new=existing outage and closure cases did not combine provider failure with a changed privacy view;
// seam=none; no_claim=provider availability (controlled responses; the actual client hook is exercised).
test('provider outage cannot restore stale faces or admissions over current occupancy privacy', async t => {
 const originals=Object.fromEntries(['document','window','fetch','setInterval','clearInterval'].map(key=>[key,globalThis[key]]));
 t.after(()=>{for(const [key,value] of Object.entries(originals))if(value===undefined)delete globalThis[key];else globalThis[key]=value;});
 for(const view of ['presence','count','people']){
  const slots=[],effects=[],intervals=[];let cursor=0,restricted=false;
  const react={...React,useState(initial){const i=cursor++;slots[i]??=typeof initial==='function'?initial():initial;return[slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},useEffect(fn){effects.push(fn);}};
  globalThis.document={visibilityState:'visible',addEventListener(){},removeEventListener(){}};
  globalThis.window={addEventListener(){},removeEventListener(){},setTimeout};
  globalThis.setInterval=fn=>{intervals.push(fn);return 1;};globalThis.clearInterval=()=>{};
  globalThis.fetch=async()=>Response.json(restricted?{participants:{'office-room':[]},visibility:{'office-room':view},...(view==='count'?{headcounts:{'office-room':0}}:{}),unavailable:['office-room']}:{participants:{'office-room':[{identity:'peer',name:'Peer'}]},visibility:{'office-room':'people'},admitted:['office-room']});
  const open={status:'open'};
  const hook=loader({react,'@/components/workspace/workspace-state-store':{beginWorkspaceStateRead:()=>({}),workspaceStateReadCurrent:()=>true,workspaceState:()=>open,publishWorkspaceState(){},subscribeWorkspaceStates:()=>()=>{}}})('src/components/office/use-room-participants.ts').useRoomOccupancy;
  const render=()=>{cursor=0;return hook([{id:'room',workspaceId:'ws'}]);};
  render();const cleanup=effects[0]();await new Promise(setImmediate);
  assert.equal(render().people['office-room'][0].identity,'peer');
  restricted=true;intervals[0]();await new Promise(setImmediate);
  const result=render();assert.equal(result.visibility['office-room'],view);
  if(view!=='people')assert.deepEqual(result.people['office-room'],[],'restricted view must discard stale identities');
  assert.equal(result.admitted.has('office-room'),false,'fresh admission result must remain authoritative');
  if(view==='presence')assert.equal(result.headcounts['office-room'],undefined);
  if(view==='count')assert.equal(result.headcounts['office-room'],0);
  cleanup();
 }
});
