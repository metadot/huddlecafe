import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { loader } from './support/source-loader.mjs';

// Value: protects=keyboard users keep a focusable settings control while a request is pending and can retry an announced failure;
// fails_when=native disabling removes focus, repeat activation signs twice, or an error strands the pending state;
// why_new=action tests cannot exercise the actual button's pending/failure interaction;
// seam=none; no_claim=DOM focus (the real browser replay verifies that separately).
test('settings activation stays focusable, suppresses repeats and recovers after a signing failure',async()=>{
 const slots=[];let cursor=0,calls=0,reject;
 const react={...React,useState(initial){const index=cursor++;if(!(index in slots))slots[index]=initial;return[slots[index],value=>{slots[index]=value;}];}};
 const Button=loader({react,'next/link':{default:()=>null},'@/actions/workspace-settings-link':{getWorkspaceSettingsLink:()=>{calls++;return new Promise((_,fail)=>{reject=fail;});}}})('src/components/workspace/workspace-settings-button.tsx').WorkspaceSettingsButton;
 const render=()=>{cursor=0;return Button({workspaceId:'ws',workspaceSlug:'fixture',label:'Manage workspace'});};
 const submit=tree=>tree.props.onSubmit({preventDefault(){}});
 const pending=submit(render());let tree=render(),button=tree.props.children[0];
 assert.ok(!button.props.disabled,'pending must not make a focused control ineligible for focus');
 assert.equal(button.props['aria-disabled'],true);assert.equal(button.props.children,'Opening…');
 await submit(tree);assert.equal(calls,1,'repeat activation must not start another request');
 reject(new Error('controlled signing failure'));await pending;
 tree=render();button=tree.props.children[0];assert.equal(button.props['aria-disabled'],false);
 assert.equal(button.props.children,'Manage workspace');
 assert.equal(tree.props.children.find(child=>child?.props?.role==='status').props.children,'Couldn’t open settings. Try again.');
 const retry=submit(tree);assert.equal(calls,2);reject(new Error('controlled retry failure'));await retry;
});
