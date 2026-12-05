import assert from "node:assert/strict";
import {test} from "node:test";
import {digestFixture, due, eventDay} from "./support/refusal-digest-fixture.mjs";
import {readFileSync} from "node:fs";
import ts from "typescript";

// Value: protects=unattempted work survives temporary authority loss and transfer; why_new=retry-only
// tests never reactivate/transfer after a dropped admission; seam=real policy/owner primitive/SQLite;
// no_claim=SMTP may already have accepted an attempted message, which cannot be recalled.
test("deactivated-owner work can reach a successor without expiry reset or cascading away", async t => {
  const f=digestFixture(t); f.add("event"); await f.tick();
  const expiry=f.sqlite.prepare("SELECT expires_at n FROM refusal_events").get().n;
  f.sqlite.exec("UPDATE users SET status='deactivated' WHERE id='owner'"); await f.drain();
  f.db.insert(f.schema.workspaceMembers).values({workspaceId:"ws",userId:"other",role:"admin",tenancy:"tenant"}).run();
  const {transferWorkspaceOwner}=f.load()("src/lib/db/workspace-owner.ts");
  f.db.transaction(tx=>assert.equal(transferWorkspaceOwner(tx,{id:"ws",ownerId:"owner"},"other"),true));
  f.sqlite.exec("DELETE FROM users WHERE id='owner'");
  assert.equal(f.sqlite.prepare("SELECT expires_at n FROM refusal_events").get().n,expiry);
  await f.tick(new Date(+due+120000));await f.drain(new Date(+due+120000));
  assert.equal(f.delivered.length,1);assert.equal(f.delivered[0].to,"other@example.com");
});

test("temporary suspension of one workspace does not permanently exclude its unattempted history",async t=>{
 const f=digestFixture(t);f.add("event");await f.tick();
 f.sqlite.exec("UPDATE workspaces SET suspended_at=1 WHERE id='ws'");await f.drain();
 f.sqlite.exec("UPDATE workspaces SET suspended_at=NULL WHERE id='ws'");
 await f.tick(new Date(+due+120000));await f.drain(new Date(+due+120000));
 assert.equal(f.delivered.length,1);
});

test("deleting a former owner cannot cascade an unattempted transferred workspace's history",async t=>{
 const f=digestFixture(t);f.add("event");await f.tick();
 f.db.insert(f.schema.workspaceMembers).values({workspaceId:"ws",userId:"other",role:"admin",tenancy:"tenant"}).run();
 const {transferWorkspaceOwner}=f.load()("src/lib/db/workspace-owner.ts");
 f.db.transaction(tx=>transferWorkspaceOwner(tx,{id:"ws",ownerId:"owner"},"other"));
 f.sqlite.exec("DELETE FROM users WHERE id='owner'");
 assert.equal(f.sqlite.prepare("SELECT count(*) n FROM refusal_events").get().n,1);
 await f.tick();await f.drain();assert.equal(f.delivered.length,1);
});

test("a transport-accepted message with failed settlement retries the same sealed identity",async t=>{
 const f=digestFixture(t);f.add("event");await f.tick();
 const store=new Proxy(f.db,{get(target,key){if(key==="update")return table=>new Proxy(target.update(table),{get(builder,method){if(method==="set")return values=>{if(table===f.schema.mailOutbox&&values.sentAt)throw new Error("private@example.com token body");return builder.set(values)};return Reflect.get(builder,method)}});return Reflect.get(target,key)}});
 await f.outbox.drainOutbox(store,async mail=>f.delivered.push(mail),due,f.lines.push.bind(f.lines),f.digest.refusalDigestPolicy);
 const identity=f.sqlite.prepare("SELECT digest_id id FROM mail_outbox").get().id;
 assert.equal(f.delivered.length,1);assert.equal(f.sqlite.prepare("SELECT sent_at n FROM mail_outbox").get().n,null);
 await f.drain(new Date(+due+120000));assert.equal(f.delivered.length,2);
 assert.equal(f.sqlite.prepare("SELECT digest_id id FROM mail_outbox").get().id,identity);assert.equal(f.sqlite.prepare("SELECT count(*) n FROM digest_allowances").get().n,1);
 const unknown=f.lines.map(line=>{try{return JSON.parse(line)}catch{return null}}).find(line=>line?.code==="DIGEST_OUTCOME_UNKNOWN");
 assert.equal(unknown.classification,"unknown");assert.equal(unknown.recovery,"automatic");assert.ok(unknown.correlation);assert.ok(unknown.cause);
 assert.ok(!f.lines.join(" ").includes("private@example.com"));assert.ok(!f.lines.join(" ").includes("token body"));
});

test("daily allowance deferral survives more than 24 hours without generic notification expiry",async t=>{
 const f=digestFixture(t);f.add("old");await f.tick();
 const unknown=async()=>{throw new Error("controlled transport failure")};await f.drain(due,unknown);
 const original=f.sqlite.prepare("SELECT digest_id id FROM mail_outbox").get().id;
 f.add("later",new Date("2026-11-17T12:00:00Z"),"ws","other");
 const next=new Date(+due+86400000);await f.tick(next);await f.drain(next,unknown);
 const later=f.sqlite.prepare("SELECT notification_id id FROM refusal_events WHERE id='later'").get().id;assert.notEqual(later,original);
 await f.drain(new Date(+next+86400000),unknown);
 assert.equal(f.sqlite.prepare("SELECT attempts n FROM mail_outbox WHERE digest_id=?").get(later).n,0);
 f.sqlite.exec("UPDATE users SET status='deactivated' WHERE id='member'");
 await f.drain(new Date(+next+2*86400000));assert.equal(f.delivered.length,1);assert.match(f.delivered[0].text,/other@example.com/);
 assert.equal(f.sqlite.prepare("SELECT attempts n FROM mail_outbox WHERE digest_id=?").get(later).n,1);
});

test("the production body-size predicate sums actual UTF-8 text and HTML at 128 KiB",t=>{
 const f=digestFixture(t);assert.equal(f.digest.DIGEST_MAX_BYTES,128*1024);
 const source=readFileSync("src/lib/mail/refusal-digest.ts","utf8"),ast=ts.createSourceFile("digest.ts",source,ts.ScriptTarget.Latest,true);
 const declaration=ast.statements.filter(ts.isVariableStatement).flatMap(node=>Array.from(node.declarationList.declarations)).find(node=>node.name.getText(ast)==="fitsBody");
 const compiled=ts.transpileModule(`exports.fit=${declaration.initializer.getText(ast)};`,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;
 const result={};new Function("exports","Buffer","DIGEST_MAX_BYTES",compiled)(result,Buffer,f.digest.DIGEST_MAX_BYTES);
 assert.equal(result.fit({text:"😀".repeat(32768),html:""}),true);
 assert.equal(result.fit({text:"😀".repeat(32767)+"abc",html:""}),true);
 assert.equal(result.fit({text:"😀".repeat(32768),html:"x"}),false);
 assert.equal(result.fit({text:"x",html:"😀".repeat(32768)}),false);
});

test("the independent row bound admits 1000 represented events and defers 1001",async t=>{
 for(const count of [1000,1001]){
  const f=digestFixture(t);f.sqlite.transaction(()=>{for(let i=0;i<count;i++){const id=`p${i}`;f.db.insert(f.schema.users).values({id,email:`${id}@example.com`,name:"P"}).run();f.add(`e${i}`,eventDay,"ws",id)}})();
  // Isolate the row guard from the separately tested real template/UTF-8 ceiling.
  // This fixture makes no claim that today's 1000-address body fits or reaches SMTP.
  const size=t.mock.method(Buffer,"byteLength",()=>0);try{await f.tick()}finally{size.mock.restore()}
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM digest_notifications").get().n,count===1000?1:0);
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM refusal_events WHERE notification_id IS NOT NULL").get().n,count===1000?1000:0);
 }
});

test("expired multi-pass cleanup counts physical children and parents while a ready owner progresses",async t=>{
 const f=digestFixture(t),old=new Date(+due-8*86400000);
 f.sqlite.exec("CREATE TEMP TABLE deletion_count(n INTEGER); INSERT INTO deletion_count VALUES(0)");
 for(const table of ["refusal_events","mail_outbox","digest_notifications","invite_receipts","digest_allowances"])f.sqlite.exec(`CREATE TEMP TRIGGER count_${table} AFTER DELETE ON ${table} BEGIN UPDATE deletion_count SET n=n+1; END`);
 f.sqlite.transaction(()=>{
  for(const id of ["old-a","old-b"]){f.db.insert(f.schema.digestNotifications).values({id,ownerId:"owner",nextEligibleAt:old,expiresAt:new Date(+old+7*86400000),createdAt:old}).run();f.outbox.queueMail(f.db,{kind:"notification",deliveryPolicy:"owner_refusals",digestId:id,to:"",subject:"",text:""},old)}
  for(let i=0;i<1100;i++){const id=`expired-${i}`;f.db.insert(f.schema.users).values({id,email:`${id}@example.com`,name:"Former requester"}).run();f.add(id,old,"ws",id);f.sqlite.prepare("UPDATE refusal_events SET notification_id=? WHERE id=?").run(i<1000?"old-a":"old-b",id)}
  for(let i=0;i<80;i++)f.db.insert(f.schema.inviteReceipts).values({senderId:"owner",workspaceId:"ws",operationId:`expired-${i}`,payloadHash:"fixture",resultJson:"{}",createdAt:old,expiresAt:new Date(+old+1)}).run();
  f.db.insert(f.schema.workspaces).values({id:"ready",name:"Ready",slug:"ready",ownerId:"other",inviteCode:"ready-code"}).run();f.db.insert(f.schema.workspaceMembers).values({workspaceId:"ready",userId:"other",role:"owner"}).run();f.add("ready-event",eventDay,"ready","member");
 })();
 const first=await f.tick();assert.equal(first.deleted,1000);assert.equal(f.sqlite.prepare("SELECT n FROM deletion_count").get().n,1000);
 await f.drain();assert.equal(f.delivered.length,1);assert.equal(f.delivered[0].to,"other@example.com");
 const fresh=f.load()("src/lib/mail/refusal-digest.ts");const before=f.sqlite.prepare("SELECT n FROM deletion_count").get().n;
 const second=await fresh.coordinateRefusalDigests(f.db,new Date(+due+60000),f.lines.push.bind(f.lines));
 assert.equal(second.deleted,184);assert.equal(f.sqlite.prepare("SELECT n FROM deletion_count").get().n-before,184);
 assert.equal(f.sqlite.prepare("SELECT count(*) n FROM digest_notifications WHERE id LIKE 'old-%'").get().n,0);
});
