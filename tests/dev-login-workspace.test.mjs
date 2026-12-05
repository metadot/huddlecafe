import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import {applyMigrations} from '../src/lib/db/apply-migrations.mjs';
import {loader} from './support/source-loader.mjs';

// Value: protects=both one-click dev logins land in a usable workspace even when pnpm dev ran without make setup;
// fails_when=login creates only an account/session, or repeating login duplicates fixtures or resets edits;
// why_new=account-only login tests did not check the membership required by the home page;
// seam=none; no_claim=browser navigation (verified separately against a fresh local app database).
for(const [login,expectedRole] of [['loginAsAdmin','owner'],['loginAsSecondAdmin','admin']]){
 test(`${login} seeds a usable workspace before creating a session on a fresh database`,async t=>{
  const previous=process.env.NODE_ENV;process.env.NODE_ENV='development';
  t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
  const sqlite=new Database(':memory:');sqlite.pragma('foreign_keys=ON');applyMigrations(sqlite,path.resolve('drizzle'));t.after(()=>sqlite.close());
  const schema=loader({})('src/lib/db/schema.ts'),db=drizzle(sqlite,{schema}),signedIn=[];
  const load=loader({'@/lib/db':{db},'@/lib/db/schema':schema,'@/lib/email':{queueMagicLinkEmail(){},queueSignupRefusalEmail(){}},'@/lib/auth/session':{createSession:async id=>signedIn.push(id)}});
  const action=load('src/actions/auth.ts')[login];
  assert.deepEqual(await action(),{success:true});
  const mine=load('src/lib/access.ts').memberWorkspaces(db,signedIn[0]);
  assert.equal(mine.length,1,'the home page must have a workspace to redirect into');
  assert.equal(mine[0].workspace.slug,'dev-workspace');assert.equal(mine[0].role,expectedRole);
  assert.equal(mine[0].workspace.firstTeamPending,false,'development seeds never show new-workspace invitation help');
  assert.ok(db.select().from(schema.offices).all().some(room=>room.name==='Common Room'));
  sqlite.prepare("update workspaces set name='Edited fixture', rooms_closed_at=123 where id='dev-workspace'").run();
  assert.deepEqual(await action(),{success:true});assert.equal(signedIn[1],signedIn[0]);
  assert.equal(sqlite.prepare('select count(*) n from users').get().n,3);
  assert.equal(sqlite.prepare('select count(*) n from workspaces').get().n,1);
  assert.equal(sqlite.prepare('select count(*) n from workspace_members').get().n,3);
  assert.equal(sqlite.prepare('select count(*) n from offices').get().n,6);
  assert.deepEqual(sqlite.prepare('select name,rooms_closed_at from workspaces').get(),{name:'Edited fixture',rooms_closed_at:123});
 });
}

test('dev login preserves an existing workspace that already owns the default seed slug',async t=>{
 const previous=process.env.NODE_ENV;process.env.NODE_ENV='development';t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
 const sqlite=new Database(':memory:');sqlite.pragma('foreign_keys=ON');applyMigrations(sqlite,path.resolve('drizzle'));t.after(()=>sqlite.close());
 const schema=loader({})('src/lib/db/schema.ts'),db=drizzle(sqlite,{schema}),sessions=[];
 db.insert(schema.users).values({id:'existing-admin',email:'admin@huddlecafe.local',name:'Existing Admin'}).run();
 db.insert(schema.workspaces).values({id:'custom',name:'Existing workspace',slug:'dev-workspace',ownerId:'existing-admin',inviteCode:'existing-invite'}).run();
 db.insert(schema.workspaceMembers).values({workspaceId:'custom',userId:'existing-admin',role:'owner',tenancy:'tenant'}).run();
 const actions=loader({'@/lib/db':{db},'@/lib/db/schema':schema,'@/lib/email':{queueMagicLinkEmail(){},queueSignupRefusalEmail(){}},'@/lib/auth/session':{createSession:async id=>sessions.push(id)}})('src/actions/auth.ts');
 assert.deepEqual(await actions.loginAsAdmin(),{success:true});assert.deepEqual(sessions,['existing-admin']);
 assert.equal(sqlite.prepare("select slug from workspaces where id='dev-workspace'").get().slug,'dev-workspace-2');
 assert.deepEqual(sqlite.prepare("select name,slug,invite_code from workspaces where id='custom'").get(),{name:'Existing workspace',slug:'dev-workspace',invite_code:'existing-invite'});
 assert.deepEqual(await actions.loginAsAdmin(),{success:true});assert.equal(sqlite.prepare('select count(*) n from workspaces').get().n,2);
});
