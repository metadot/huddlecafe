// Value: protects=current authority and truthful recovery across async responses;
// why_new=happy paths miss post-commit loss and stale response ordering; seam=actual action/reader/control with owned SQLite;
// no_claim=real browser focus, network/provider or native keyboard behavior. Red controls are retained privately.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import React from 'react';
import {loader} from './support/source-loader.mjs';
import {onboardingFixture} from './support/onboarding-fixture.mjs';

test('a real 401 adapter response clears a newer successful onboarding projection', async(t)=>{
 const actual=loader({})('src/components/workspace/onboarding-reader.ts');
 let env, now=0;
 const initial={observedAt:100,readerId:'owner',workspaceId:'ws',workspace:{firstTeamPending:true,invitePath:'/join/code'},notices:[{key:'instance-setup:1'}]};
 const react={...React,useMemo:fn=>fn(),useLayoutEffect(){},useSyncExternalStore:(_s,get)=>get()};
 const adapter=loader({react,'@/components/workspace/onboarding-reader':{...actual,createOnboardingReader:(view,environment)=>{env=environment;return {snapshot:()=>view,subscribe:()=>()=>{},refresh:async()=>view,adoptServer(){},confirmDismissal(){}};}}})('src/components/workspace/onboarding-provider.tsx');
 adapter.OnboardingProvider({initial,children:null});
 let calls=0;
 t.mock.method(globalThis,'fetch',async()=>++calls===1?{ok:true,status:200,json:async()=>({...initial,observedAt:200})}:{ok:false,status:401});
 const reader=actual.createOnboardingReader(initial,{...env,now:()=>now,visible:()=>true,every:()=>()=>{},listen:()=>()=>{}});
 const stop=reader.subscribe(()=>{}); await new Promise(setImmediate);
 assert.equal(reader.snapshot().observedAt,200);
 now=5000;await reader.refresh();
 assert.equal(reader.snapshot().workspace,null);assert.deepEqual(reader.snapshot().notices,[]);stop();
});

test('unexpected notice storage failure carries safe recovery and the same protected reference',async(t)=>{
 const f=onboardingFixture(t);f.sqlite.exec("UPDATE users SET instance_admin_source='granted' WHERE id='owner';CREATE TRIGGER fail_notice BEFORE INSERT ON user_notices BEGIN SELECT RAISE(ABORT,'controlled private@example.com token body'); END");
 const logs=[];t.mock.method(console,'error',line=>logs.push(line));
 const result=await f.load()('src/actions/onboarding.ts').dismissOnboardingNotice('instance-setup:1');
 assert.equal(result.success,false);assert.equal(result.code,'NOTICE_DISMISS_UNAVAILABLE');
 assert.equal(result.operation,'dismiss-notice');assert.equal(result.result,'none');assert.equal(result.recovery,'retry');
 assert.ok(result.fix);assert.match(result.docs,/#/);assert.match(result.reference,/^[A-Za-z0-9_-]{8,32}$/);
 assert.ok(logs.some(line=>line.includes(result.reference)));assert.ok(!logs.join(' ').includes('private@example.com'));assert.ok(!logs.join(' ').includes('token body'));
});

test("a committed dismissal with a lost response resolves by the same authorized identity",async t=>{
 const f=onboardingFixture(t);f.sqlite.exec("UPDATE users SET instance_admin_source='granted' WHERE id='owner'; UPDATE workspaces SET public_conversion_version=1 WHERE id='ws'");
 const action=f.load()("src/actions/onboarding.ts"),read=f.load()("src/lib/onboarding.ts");
 await assert.rejects(async()=>{assert.equal((await action.dismissOnboardingNotice("instance-setup:1")).success,true);throw new Error("controlled response loss")});
 assert.equal((await action.dismissOnboardingNotice("instance-setup:1")).success,true);
 assert.equal(f.sqlite.prepare("SELECT count(*) n FROM user_notices").get().n,1);
 const view=read.readOnboarding(f.db,"owner","ws");assert.equal(view.notices.length,1);assert.equal(view.notices[0].kind,"public-conversion");
 const before=f.sqlite.prepare("SELECT total_changes() n").get().n;
 const invalid=await action.dismissOnboardingNotice("unknown:key","ws");assert.equal(invalid.code,"NOTICE_INVALID");assert.equal(invalid.result,"none");assert.ok(invalid.fix);assert.match(invalid.docs,/#invitation-and-notice-errors$/);
 assert.equal(f.sqlite.prepare("SELECT total_changes() n").get().n,before);
 f.sqlite.exec("DELETE FROM users WHERE id='owner'");assert.equal(f.sqlite.prepare("SELECT count(*) n FROM user_notices").get().n,0);
});

test("onboarding error projection correlates its protected failure without returning the cause",async t=>{
 const f=onboardingFixture(t),logs=[];t.mock.method(console,"error",line=>logs.push(line));
 const route=f.load("owner",{"@/lib/onboarding":{readOnboarding(){throw new Error("private@example.com token body")}}})("src/app/api/viewer/onboarding/route.ts");
 const response=await route.GET(new Request("http://localhost/api/viewer/onboarding?workspaceId=ws"));
 assert.equal(response.status,503);assert.match(response.headers.get("content-type"),/application\/problem\+json/);assert.equal(response.headers.get("cache-control"),"private, no-store");
 const body=await response.json();assert.equal(body.code,"ONBOARDING_UNAVAILABLE");assert.equal(body.operation,"read-onboarding");assert.equal(body.result,"none");assert.equal(body.recovery,"retry");
 assert.ok(logs[0].includes(body.request_id));assert.ok(!JSON.stringify(body).includes("token body"));assert.ok(!logs.join(" ").includes("private@example.com"));
});

test("server renders do not cache a viewer projection in the process registry",()=>{
 let allocated=0;
 const react={...React,useMemo:fn=>fn(),useLayoutEffect(){},useSyncExternalStore:(_s,get)=>get()};
 const provider=loader({react,"@/components/workspace/onboarding-reader":{createOnboardingReader:view=>{allocated++;return{snapshot:()=>view,subscribe:()=>()=>{},refresh:async()=>view,adoptServer(){},confirmDismissal(){}};}}})("src/components/workspace/onboarding-provider.tsx");
 const initial={observedAt:1,readerId:"owner",workspaceId:"ws",notices:[],workspace:null};
 provider.OnboardingProvider({initial,children:null});provider.OnboardingProvider({initial,children:null});assert.equal(allocated,2);
});
