import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import Database from 'better-sqlite3';
import {applyMigrations} from '../src/lib/db/apply-migrations.mjs';
// Value: protects=two independent app processes cannot both take the final workspace seat;
// seam=real SQLite file and real invite action in separate Node processes; no_claim=distributed databases.
test('independent connections serialize the last invited seat',async t=>{
 const directory=mkdtempSync(path.join(tmpdir(),'huddle-seat-')),file=path.join(directory,'fixture.db');t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const db=new Database(file);applyMigrations(db,path.resolve('drizzle'));db.pragma('foreign_keys = ON');
 db.exec("INSERT INTO users(id,name,email,created_at) VALUES('owner','Owner','owner@example.com',1),('one','One','one@example.com',1),('two','Two','two@example.com',1); INSERT INTO workspaces(id,name,slug,owner_id,invite_code,member_limit,default_tenancy,created_at) VALUES('ws','Fixture','fixture','owner','fixture-invite',2,'visitor',1); INSERT INTO workspace_members(workspace_id,user_id,role,tenancy,joined_at) VALUES('ws','owner','owner','tenant',1);");db.close();
 const code=`import Database from 'better-sqlite3';import {drizzle} from 'drizzle-orm/better-sqlite3';import {loader} from './tests/support/source-loader.mjs';const [file,id]=process.argv.slice(1);const schema=loader({})('src/lib/db/schema.ts');const sqlite=new Database(file);sqlite.pragma('foreign_keys = ON');const db=drizzle(sqlite,{schema});const action=loader({'@/lib/db':{db},'@/lib/db/schema':schema,'@/lib/auth':{getCurrentUser:async()=>({id,name:id,email:id+'@example.com'})},'next/cache':{revalidatePath(){}}})('src/actions/workspaces.ts');const result=await action.joinWorkspaceByInvite('fixture-invite');console.log(JSON.stringify(result));sqlite.close();`;
 const join=id=>new Promise((resolve,reject)=>{const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',code,file,id],{env:{...process.env,NODE_ENV:'test'},stdio:['ignore','pipe','pipe']});let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);child.on('error',reject);child.on('exit',status=>status?reject(new Error(err)):resolve(JSON.parse(out.trim().split('\n').at(-1))));});
 const results=await Promise.all([join('one'),join('two')]);assert.equal(results.filter(r=>r.success).length,1);assert.equal(results.filter(r=>!r.success&&r.code==='WORKSPACE_FULL').length,1);
 const check=new Database(file,{readonly:true});assert.equal(check.prepare("select count(*) n from workspace_members where workspace_id='ws'").get().n,2);
 assert.equal(check.prepare("select count(*) n from refusal_events where workspace_id='ws'").get().n,1,"only the losing authenticated requester records one refusal");
 const loser=check.prepare("select requester_id id from refusal_events").get().id;
 assert.equal(check.prepare("select count(*) n from workspace_members where workspace_id='ws' and user_id=?").get(loser).n,0);
 assert.deepEqual(check.prepare('pragma foreign_key_check').all(),[]);check.close();
});
