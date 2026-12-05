import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import Database from "better-sqlite3";
import {digestFixture} from "./support/refusal-digest-fixture.mjs";

// Value: protects=two real app processes see one pending digest, but only one admits it;
// why_new=single-process proxies do not exercise SQLite lock ordering; seam=owned WAL file,
// both candidate reads before lock release, actual policy/claim and controlled transport;
// no_claim=real SMTP, multi-host storage or an exactly-once mailbox.
test("independent drains serialize one SMTP admission after both read the pending row",{timeout:20000},async t=>{
 const f=digestFixture(t);f.add("event");await f.tick();
 const directory=mkdtempSync(path.join(tmpdir(),"digest-drain-race-")),filename=path.join(directory,"fixture.db"),children=[];
 t.after(()=>{for(const child of children)if(child.exitCode===null)child.kill();rmSync(directory,{recursive:true,force:true})});
 writeFileSync(filename,f.sqlite.serialize());
 const lock=new Database(filename);lock.pragma("journal_mode=WAL");lock.exec("BEGIN IMMEDIATE");let locked=true;
 const packets=[];let ready=0;
 const code=String.raw`
 import Database from 'better-sqlite3';import {drizzle} from 'drizzle-orm/better-sqlite3';import {writeSync} from 'node:fs';import {loader} from './tests/support/source-loader.mjs';
 const schema=loader({})('src/lib/db/schema.ts'),sqlite=new Database(process.argv[1]);sqlite.pragma('busy_timeout=5000');sqlite.pragma('foreign_keys=ON');const db=drizzle(sqlite,{schema});let announced=false;
 const store=new Proxy(db,{get(target,key){if(key==='transaction')return(fn,options)=>{if(!announced){announced=true;writeSync(1,JSON.stringify({type:'read-ready'})+'\n')}return target.transaction(fn,options)};return Reflect.get(target,key)}});
 const load=loader({'@/lib/db':{db},'@/lib/db/schema':schema}),outbox=load('src/lib/mail/outbox.ts'),digest=load('src/lib/mail/refusal-digest.ts');
 await outbox.drainOutbox(store,async()=>{writeSync(1,JSON.stringify({type:'send'})+'\n')},new Date('2026-11-17T00:05:00Z'),()=>{},digest.refusalDigestPolicy);
 writeSync(1,JSON.stringify({type:'done'})+'\n');sqlite.close();`;
 const run=()=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,["--import","tsx","--input-type=module","-e",code,filename],{stdio:["ignore","pipe","pipe"]});children.push(child);let buffer="",stderr="";
  child.stdout.on("data",chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf("\n"))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(!line)continue;const packet=JSON.parse(line);packets.push(packet);if(packet.type==="read-ready"&&++ready===2){lock.exec("COMMIT");locked=false}}});
  child.stderr.on("data",chunk=>stderr+=chunk);child.on("error",reject);child.on("close",status=>status===0?resolve():reject(new Error(stderr||`child exited ${status}`)));
 });
 try{await Promise.all([run(),run()])}finally{if(locked)lock.exec("ROLLBACK");lock.close()}
 assert.equal(ready,2);assert.equal(packets.filter(packet=>packet.type==="send").length,1);assert.equal(packets.filter(packet=>packet.type==="done").length,2);
 const check=new Database(filename,{readonly:true});try{assert.equal(check.prepare("SELECT attempts n FROM mail_outbox").get().n,1);assert.equal(check.prepare("SELECT count(*) n FROM digest_allowances").get().n,1);assert.ok(check.prepare("SELECT sent_at n FROM mail_outbox").get().n);assert.deepEqual(check.pragma("foreign_key_check"),[])}finally{check.close()}
});
