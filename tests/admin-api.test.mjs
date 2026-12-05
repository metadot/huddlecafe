import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { withWorkspaceHistory, workspaceHistoryClient } from "../src/lib/db/workspace-history.mjs";
import { loader } from "./support/source-loader.mjs";

const full = "f".repeat(40), read = "r".repeat(40);
const env = { ADMIN_API_TOKEN: full, ADMIN_API_READ_TOKEN: read };
const desired = (generation = 1, overrides = {}) => ({ generation, member_limit: null, notice: null,
  rooms_closed: false, max_participants: null, upload_quota_mb: null, invite_signups_per_day: null, ...overrides });
const request = (method = "GET", token = full, actor = "worker:fixture", body, path = "/install") => new Request(`http://localhost/api/admin/v1${path}`, {
  method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(actor ? { "X-Actor": actor } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

// Value: protects=the private operator interface cannot be enabled or written by a read credential or asserted actor;
// fails_when=off mode authenticates, a cookie substitutes for bearer, or actor text grants authority;
// why_new=new privileged boundary; seam=environment/Request; no_claim=proxy isolation (real Caddy integration).
test("Admin authorization conceals off mode and separates bearer capabilities from asserted actors", () => {
  const { authorize } = loader({})("src/lib/admin-api/protocol.ts");
  assert.throws(() => authorize(request(), {}), { code: "ADMIN_API_OFF", status: 404 });
  assert.throws(() => authorize(request("GET", read), { ADMIN_API_READ_TOKEN: read }), { code: "ADMIN_API_OFF" });
  assert.throws(() => authorize(request("GET", "bad"), env), { code: "ADMIN_API_UNAUTHORIZED", status: 401 });
  assert.equal(authorize(request("GET", read), env).readOnly, true);
  assert.throws(() => authorize(request("PUT", read, "worker:fixture", {}), env), { code: "ADMIN_API_READ_ONLY", status: 403 });
  assert.throws(() => authorize(request("PUT", full, "", {}), env), { code: "X_ACTOR_MISSING", status: 400 });
  assert.throws(() => authorize(request("PUT", full, "arbitrary", {}), env), { code: "INVALID_FIELD" });
  assert.equal(authorize(request("PUT", full, "worker:fixture", {}), env).actor, "worker:fixture");
  assert.throws(() => authorize(request(), { ADMIN_API_TOKEN: full, ADMIN_API_READ_TOKEN: full }), { code: "ADMIN_API_OFF" });
});

// Value: protects=whole desired-state updates reject accidental partial writes and invalid numeric/text/URL values;
// fails_when=unknown or missing fields pass, Unicode limits count bytes, or URLs carry credentials;
// why_new=new entitlement contract; seam=pure parser; no_claim=transaction serialization (below).
test("entitlements are strict complete objects with field-specific nulls and safe Unicode limits", () => {
  const { parseEntitlement } = loader({})("src/lib/admin-api/protocol.ts");
  // Deliberately invalid public fixture: the contract rejects any URL credentials.
  const credentialUrl = new URL("https://example.com/settings");
  credentialUrl.username = "fixture-user"; credentialUrl.password = "fixture-password";
  assert.deepEqual(parseEntitlement(desired()), desired());
  for (const bad of [{}, desired(0), desired(1.1), desired(Number.MAX_SAFE_INTEGER + 1), desired(1, { member_limit: 0 }),
    desired(1, { upload_quota_mb: 8589934592 }), { ...desired(), extra: true }, desired(1, { rooms_closed: null }),
    desired(1, { notice: { text: "x".repeat(141) } }), desired(1, { notice: { text: "Hi", link_url: credentialUrl.href } })]) {
    assert.throws(() => parseEntitlement(bad), (error) => ["INVALID_FIELD", "NOTICE_TOO_LONG"].includes(error.code));
  }
  assert.equal(parseEntitlement(desired(1, { notice: { text: "😀".repeat(140), link_url: "https://example.com/settings" } })).notice.link_label, "Open");
});

// Value: protects=chunked requests are bounded before parsing and cursor reuse cannot change the list/filter;
// fails_when=a missing Content-Length bypasses the bound or a cursor crosses resource/filter boundaries;
// why_new=new transport/paging; seam=controlled request stream; no_claim=upstream buffering.
test("body streaming is bounded, JSON failures are typed, and cursors bind sort and filters", async () => {
  const { readJson, encodeCursor, decodeCursor } = loader({})("src/lib/admin-api/protocol.ts");
  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(2_097_153)); c.close(); } });
  await assert.rejects(readJson(new Request("http://localhost", { method: "PUT", headers: { "Content-Type": "application/json" }, body: stream, duplex: "half" })), { status: 413, code: "REQUEST_TOO_LARGE" });
  await assert.rejects(readJson(new Request("http://localhost", { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{" })), { code: "INVALID_JSON" });
  const cursor = encodeCursor("workspaces", "", [123, "ws"]);
  assert.deepEqual(decodeCursor(cursor, "workspaces", ""), [123, "ws"]);
  for (const [kind, filter] of [["accounts", ""], ["workspaces", "changed"]]) assert.throws(() => decodeCursor(cursor, kind, filter), { code: "INVALID_CURSOR" });
  assert.throws(() => decodeCursor("!!!", "workspaces", ""), { code: "INVALID_CURSOR" });
});

function fixture(t) {
  const schema = loader({})("src/lib/db/schema.ts");
  const sqlite = new Database(":memory:"); sqlite.pragma("foreign_keys = ON"); applyMigrations(sqlite, path.resolve("drizzle")); t.after(() => sqlite.close());
  const db = withWorkspaceHistory(drizzle(workspaceHistoryClient(sqlite), { schema }), sqlite);
  db.transaction(tx => {
    for (const id of ["owner", "successor", "other", "admin"]) tx.insert(schema.users).values({ id, name: id, email: `${id}@example.com`, instanceAdminSource: id === "admin" ? "granted" : null }).run();
    tx.insert(schema.workspaces).values({ id: "ws", name: "Fixture", slug: "fixture", ownerId: "owner", inviteCode: "invite", createdBy: "owner" }).run();
    tx.insert(schema.workspaceMembers).values([{ workspaceId: "ws", userId: "owner", role: "owner", tenancy: "tenant" }, { workspaceId: "ws", userId: "successor", role: "user", tenancy: "visitor" }]).run();
  });
  const effects = [];
  const load = loader({ "@/lib/db": { db }, "@/lib/db/schema": schema,
    "@/lib/livekit/workspace-effects": { scheduleWorkspaceCallEnforcement: (id) => effects.push(id) } });
  return { db, schema, sqlite, load, service: load("src/lib/admin-api/service.ts"), handler: load("src/lib/admin-api/handler.ts"), effects };
}

// Value: protects=stale/replayed/partial entitlement batches converge without overwriting newer state or losing valid items;
// fails_when=older generation commits, repeated closure changes time, or one invalid item rolls back unrelated success;
// why_new=new state writer, with all-failed responses and injected database refusal not previously covered;
// seam=none; no_claim=provider delivery (call scheduling is stubbed).
test("desired state is monotonic, repeat closure retains its time, and mixed batches report each result", async (t) => {
  const f = fixture(t);
  const put = async (body, path = "/workspaces/ws/entitlement") => f.handler.handleAdminRequest(request("PUT", full, "worker:fixture", body, path), { env });
  const first = await put(desired(2, { rooms_closed: true })); assert.equal(first.status, 200);
  const state = await first.json(); assert.equal(state.applied, true); assert.ok(state.workspace.rooms_closed_at);
  const stale = await (await put(desired(1))).json(); assert.equal(stale.applied, false); assert.equal(stale.workspace.entitlement_generation, 2);
  const repeat = await (await put(desired(2, { rooms_closed: true }))).json(); assert.equal(repeat.workspace.rooms_closed_at, state.workspace.rooms_closed_at);
  const batch = await put({ items: [{ workspace_id: "missing", ...desired(3) }, { workspace_id: "ws", ...desired(3) }, { workspace_id: "ws", ...desired(4, { member_limit: 5 }) }] }, "/entitlements");
  assert.equal(batch.status, 207); const result = await batch.json(); assert.equal(result.has_errors, true);
  assert.deepEqual(result.items.map((i) => i.status), [404, 200, 200]); assert.equal(result.items[2].workspace.member_limit, 5);
  const stored = f.db.select().from(f.schema.workspaces).where(eq(f.schema.workspaces.id, "ws")).get(); assert.equal(stored.entitlementGeneration, 4); assert.equal(stored.roomsClosedAt, null);
  const invalid = await put({ items: Array.from({ length: 501 }, () => ({ workspace_id: "ws", ...desired(5) })) }, "/entitlements"); assert.equal(invalid.status, 400);
  assert.equal(f.db.select().from(f.schema.workspaces).get().entitlementGeneration, 4);
  const failed = await put({ items: [{ workspace_id: 'missing', ...desired(5) }, { workspace_id: 'ws', ...desired(0) }] }, '/entitlements');
  assert.equal(failed.status,207); const errors=await failed.json(); assert.equal(errors.has_errors,true);
  assert.deepEqual(errors.items.map(item=>item.status),[404,400]);
  const before=f.db.select().from(f.schema.workspaces).get(), effectCount=f.effects.length;
  f.sqlite.exec("CREATE TRIGGER fixture_write_refusal BEFORE UPDATE ON workspaces BEGIN SELECT RAISE(ABORT, 'fixture database refusal'); END");
  assert.equal((await put(desired(5,{rooms_closed:true,member_limit:1}))).status,500);
  assert.deepEqual(f.db.select().from(f.schema.workspaces).get(),before);
  assert.equal(f.effects.length,effectCount,'a failed transaction must not schedule provider effects');
});

// Value: protects=operator mutations preserve owner/tenant/admin protection and repeat-delete evidence;
// fails_when=inactive/nonmember becomes owner, protected admin deactivates, or a retry loses its tombstone;
// why_new=bearer adapters; seam=real migrated SQLite; no_claim=browser authorization or live call effects.
test("operator mutations protect owners/admins, maintain tenancy and return stable tombstones", async (t) => {
  const f = fixture(t);
  const call = async (method, path, body = {}) => f.handler.handleAdminRequest(request(method, full, "worker:fixture", body, path), { env });
  assert.equal((await call("POST", "/accounts/owner/deactivate")).status, 409);
  assert.equal((await call("POST", "/workspaces/ws/owner", { user_id: "other" })).status, 409);
  assert.equal((await call("POST", "/workspaces/ws/owner", { user_id: "successor" })).status, 200);
  assert.equal(f.db.select().from(f.schema.offices).where(eq(f.schema.offices.ownerId, "successor")).get().ownerId, "successor");
  assert.equal((await call("POST", "/accounts/admin/deactivate")).status, 409);
  assert.equal((await call("POST", "/accounts/owner/deactivate")).status, 200);
  const first = await call("DELETE", "/workspaces/ws", { reason: "Fixture cleanup" }); assert.equal(first.status, 200);
  assert.deepEqual(await (await call("DELETE", "/workspaces/ws", { reason: "Retry" })).json(), await first.json());
});

// Value: protects=framework adapters enforce the bearer boundary for every HTTP method, including bare paths;
// seam=real adapter/handler/SQLite, injected operator env; no_claim=proxy (real Docker check).
test('both real route adapters conceal disabled methods and challenge cookie-only access', async t => {
  const f = fixture(t), logs = []; t.mock.method(console,'info',line => logs.push(JSON.parse(line)));
  const originalFull = process.env.ADMIN_API_TOKEN, originalRead = process.env.ADMIN_API_READ_TOKEN;
  t.after(() => { for(const [key,value] of [['ADMIN_API_TOKEN',originalFull],['ADMIN_API_READ_TOKEN',originalRead]]) if(value === undefined) delete process.env[key]; else process.env[key] = value; });
  for(const file of ['src/app/api/admin/route.ts','src/app/api/admin/[...path]/route.ts']) {
    const adapter = f.load(file);
    for(const method of ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']) {
      delete process.env.ADMIN_API_TOKEN; process.env.ADMIN_API_READ_TOKEN=read;
      const url = file.includes('[...path]') ? 'http://localhost/api/admin/v1/install' : 'http://localhost/api/admin';
      const make = () => new Request(url,{method,headers:{Cookie:'session=privileged-user'}});
      const off = await adapter[method](make()); assert.equal(off.status,404); assert.equal(await off.text(),'');
      process.env.ADMIN_API_TOKEN=full;
      const challenge = await adapter[method](make()); assert.equal(challenge.status,401); assert.equal(challenge.headers.get('www-authenticate'),'Bearer');
      assert.equal(challenge.headers.get('cache-control'),'no-store');
      if(method !== 'HEAD') { const body=await challenge.json(); assert.equal(body.request_id,logs.at(-1).request_id); assert.ok(!JSON.stringify(body).includes('privileged-user')); }
    }
  }
});

test('literal account search and keyset paging preserve timestamp ties without leaking query text', async t => {
  const f=fixture(t), logs=[]; t.mock.method(console,'info',line => logs.push(line));
  f.db.insert(f.schema.users).values({id:'literal',name:'Literal',email:'percent%_mark@example.com'}).run();
  const search=await f.handler.handleAdminRequest(request('GET',full,null,undefined,'/accounts?q=%25_'),{env});
  assert.equal(search.status,200); assert.deepEqual((await search.json()).items.map(row => row.id),['literal']);
  assert.ok(!logs.join('').includes('percent') && !logs.join('').includes('%25'));
  const ids=[]; let cursor=null;
  do {
    const response=await f.handler.handleAdminRequest(request('GET',read,null,undefined,`/accounts?limit=2${cursor ? `&cursor=${cursor}` : ''}`),{env});
    assert.equal(response.status,200); const body=await response.json(); ids.push(...body.items.map(row=>row.id)); cursor=body.next_cursor;
  } while(cursor);
  assert.equal(new Set(ids).size,5); assert.equal(ids.length,5);
});

test('one full-credential write budget ignores asserted actor changes and exempts both entitlement routes', async t => {
  delete globalThis[Symbol.for('huddlecafe.admin-write-window')]; t.after(()=>delete globalThis[Symbol.for('huddlecafe.admin-write-window')]);
  const f=fixture(t); t.mock.method(console,'info',()=>{});
  for(let n=0;n<60;n++) assert.equal((await f.handler.handleAdminRequest(request('POST',full,`worker:actor-${n}`,{},'/workspaces/ws/unsuspend'),{env})).status,200);
  const blocked=await f.handler.handleAdminRequest(request('POST',full,'worker:different',{},'/workspaces/ws/unsuspend'),{env});
  assert.equal(blocked.status,429); assert.ok(Number(blocked.headers.get('retry-after'))>=1);
  assert.equal((await blocked.json()).code,'RATE_LIMITED');
  assert.equal((await f.handler.handleAdminRequest(request('PUT',full,'worker:fixture',desired(10),'/workspaces/ws/entitlement'),{env})).status,200);
  assert.equal((await f.handler.handleAdminRequest(request('PUT',full,'worker:fixture',{items:[{workspace_id:'ws',...desired(11)}]},'/entitlements'),{env})).status,200);
});

// Value: protects=published response schemas describe every real route and cannot drift from native wire schemas;
// fails_when=a response violates the wire contract or committed OpenAPI differs from its generator;
// why_new=the previous hand-authored contract could drift and relied on experimental reverse import;
// seam=none; no_claim=external clients or future handoff consumer acceptance.
test('OpenAPI response schemas validate every real operator route and mixed batch outcome', async t => {
  const { readFileSync }=await import('node:fs');
  const {adminWireSchemas,adminOperations,generateAdminApiContract}=loader({})('src/lib/admin-api/wire.ts');
  const contract=JSON.parse(readFileSync('docs/admin-api.openapi.json','utf8'));
  assert.deepEqual(contract,generateAdminApiContract(),'regenerate committed OpenAPI from native wire schemas');
  const {execFileSync}=await import('node:child_process');
  execFileSync(process.execPath,['--import','tsx','scripts/generate-admin-api.mts','--check'],{stdio:'pipe'});
  const f=fixture(t);t.mock.method(console,'info',()=>{});
  const adapter=loader({'@/lib/admin-api/handler':{handleAdminRequest:req=>f.handler.handleAdminRequest(req,{env})}})('src/app/api/admin/[...path]/route.ts');
  const historyCheckpoint=(await (await adapter.GET(request('GET',full,null,undefined,'/workspace-history'))).json()).checkpoint;
  const cases=[['GET','/workspace-history'],['GET','/workspace-history/{id}'],['GET','/install'],['GET','/workspaces'],['GET','/workspaces/{id}'],['GET','/workspaces/{id}/activity'],['PUT','/workspaces/{id}/entitlement',desired(30)],['PUT','/entitlements',{items:[{workspace_id:'ws',...desired(31)},{workspace_id:'missing',...desired(1)}]}],['POST','/workspaces/{id}/suspend',{reason:'Fixture'}],['POST','/workspaces/{id}/unsuspend',{}],['POST','/workspaces/{id}/owner',{user_id:'successor'}],['GET','/accounts'],['GET','/accounts/{id}'],['POST','/accounts/{id}/deactivate',{}],['POST','/accounts/{id}/reactivate',{}],['DELETE','/workspaces/{id}',{reason:'Fixture cleanup'}],['GET','/deleted-workspaces']];
  for(const [method,pattern,body] of cases){
    const route=pattern.replace('{id}',pattern.startsWith('/accounts')?'other':'ws')+(pattern==='/workspace-history/{id}'?`?at=creation&cursor=${encodeURIComponent(historyCheckpoint)}`:'');
    const response=await adapter[method](request(method,full,'worker:contract',body,route));
    const value=await response.json();assert.ok([200,207].includes(response.status),`${method} ${pattern}: ${JSON.stringify(value)}`);
    const operation=adminOperations.find(item=>item.path===pattern&&item.method===method.toLowerCase());
    const validated=adminWireSchemas[operation.response].safeParse(value);
    assert.equal(validated.success,true,`${method} ${pattern}: ${validated.error?.message}`);
  }
  const failure=await adapter.GET(request('GET','invalid',null,undefined,'/install'));
  assert.equal(adminWireSchemas.Problem.safeParse(await failure.json()).success,true);
  assert.equal(cases.length,Object.values(contract.paths).reduce((count,entry)=>count+Object.keys(entry).length,0));
});

// Value: protects=problem responses expose only public typed extensions and correlate safe unexpected failures;
// fails_when=unknown/nested extensions or reserved overrides reach the wire;
// why_new=the former broad extension record allowed arbitrary caller data;
// seam=none; no_claim=all possible secrets in explicitly public string fields.
test('unexpected operator errors redact nested causes and correlate the response to one audit line',async t=>{
 const {problemResponse}=loader({})('src/lib/problem.ts');
 const safe=await problemResponse({status:400,code:'INVALID_FIELD',title:'Invalid field',detail:'Use a documented field',requestId:'fixture-id',extra:{field:'notice.text',contact:'help@example.com',waitlist_url:'https://example.com/waitlist',nested:{secret:'fixture-private'},token:'fixture-private',status:200,request_id:'wrong'}}).json();
 assert.equal(safe.field,'notice.text');assert.equal(safe.contact,'help@example.com');assert.equal(safe.waitlist_url,'https://example.com/waitlist');
 assert.equal(safe.status,400);assert.equal(safe.request_id,'fixture-id');assert.ok(!JSON.stringify(safe).includes('fixture-private'));
 const invalid=await problemResponse({status:400,code:'INVALID_FIELD',title:'Invalid',detail:'Invalid',extra:{field:{secret:'fixture-private'}}}).json();
 assert.ok(!Object.hasOwn(invalid,'field'));
 const f=fixture(t),logs=[];t.mock.method(console,'info',line=>logs.push(JSON.parse(line)));
 const handler=loader({'@/lib/admin-api/service':{readAdminResource:()=>{throw new Error('private bearer and query',{cause:new Error('nested secret')});}},'@/lib/livekit/workspace-effects':{scheduleWorkspaceCallEnforcement(){}}})('src/lib/admin-api/handler.ts');
 const response=await handler.handleAdminRequest(request('GET',full,null,undefined,'/accounts?q=private-search'),{env});const body=await response.json();
 assert.equal(response.status,500);assert.equal(body.code,'ADMIN_API_INTERNAL_ERROR');assert.equal(body.request_id,logs.at(-1).request_id);
 assert.equal(body.instance,'/api/admin/v1/accounts');assert.ok(!JSON.stringify([body,...logs]).includes('private-search'));assert.ok(!JSON.stringify([body,...logs]).includes('nested secret'));
 assert.equal(f.db.select().from(f.schema.users).all().length,4);
});

// Value: protects=enabled operator methods and malformed bodies return typed private refusals with protocol headers;
// fails_when=framework defaults bypass the dispatcher or media failures lose status/correlation;
// why_new=off/auth tests did not exercise the authenticated wrong-method and media branches;
// seam=none; no_claim=the public proxy boundary (separate real Caddy check).
test('enabled operator method and media refusals retain no-store, Allow and request correlation',async t=>{
 const f=fixture(t),logs=[];t.mock.method(console,'info',line=>logs.push(JSON.parse(line)));
 const probes=[
  [request('POST',full,'worker:matrix',{},'/install'),405,'METHOD_NOT_ALLOWED'],
  [request('GET',full,null,undefined,'/missing'),404,'ADMIN_API_NOT_FOUND'],
  [request('GET',full,null,undefined,'/deleted-workspaces?since=2026-02-31T00%3A00%3A00Z'),400,'INVALID_FIELD'],
  [request('PUT',read,'worker:matrix',{},'/workspaces/ws/entitlement'),403,'ADMIN_API_READ_ONLY'],
  [request('PUT',full,'',{},'/workspaces/ws/entitlement'),400,'X_ACTOR_MISSING'],
  [new Request('http://localhost/api/admin/v1/workspaces/ws/entitlement',{method:'PUT',headers:{Authorization:`Bearer ${full}`,'X-Actor':'worker:matrix','Content-Type':'text/plain'},body:'{}'}),415,'UNSUPPORTED_MEDIA_TYPE'],
  [new Request('http://localhost/api/admin/v1/workspaces/ws/entitlement',{method:'PUT',headers:{Authorization:`Bearer ${full}`,'X-Actor':'worker:matrix','Content-Type':'application/json'},body:'{'}),400,'INVALID_JSON'],
 ];
 for(const [req,status,code] of probes){const response=await f.handler.handleAdminRequest(req,{env});const body=await response.json();assert.equal(response.status,status);assert.equal(body.code,code);assert.equal(response.headers.get('cache-control'),'no-store');assert.match(response.headers.get('content-type'),/application\/problem\+json/);assert.equal(body.request_id,logs.at(-1).request_id);if(status===405)assert.equal(response.headers.get('allow'),'GET, HEAD, OPTIONS');}
 const options=await f.handler.handleAdminRequest(request('OPTIONS',read,null,undefined,'/workspaces/ws/owner'),{env});assert.equal(options.status,204);assert.equal(options.headers.get('allow'),'POST, OPTIONS');assert.equal(await options.text(),'');
 assert.equal(f.db.select().from(f.schema.workspaces).get().entitlementGeneration,0);
});

// Value: protects=overlapping desired-state requests converge to the greatest generation in either completion order;
// fails_when=body-read completion order lets a lower generation overwrite a higher one;
// why_new=prior monotonic cases ran requests sequentially;
// seam=none; no_claim=multi-process writer scheduling (deployment is a single app process).
test('concurrent entitlement bodies converge in both generation completion orders',async t=>{
 const f=fixture(t);t.mock.method(console,'info',()=>{});
 for(const order of [[0,1],[1,0]]){
  const start=f.db.select().from(f.schema.workspaces).get().entitlementGeneration;
  const controllers=[];
  const pending=[start+1,start+2].map((generation,index)=>{
   const stream=new ReadableStream({start(controller){controllers[index]=controller;}});
   return f.handler.handleAdminRequest(new Request('http://localhost/api/admin/v1/workspaces/ws/entitlement',{method:'PUT',headers:{Authorization:`Bearer ${full}`,'X-Actor':'worker:ordering','Content-Type':'application/json'},body:stream,duplex:'half'}),{env});
  });
  for(const index of order){controllers[index].enqueue(new TextEncoder().encode(JSON.stringify(desired(start+index+1,{member_limit:index+1}))));controllers[index].close();assert.equal((await pending[index]).status,200);}
  const stored=f.db.select().from(f.schema.workspaces).get();assert.equal(stored.entitlementGeneration,start+2);assert.equal(stored.memberLimit,2);
 }
});

test('two thousand workspaces reconcile in four bounded chunks and account summaries remain bounded',async t=>{
 const f=fixture(t);t.mock.method(console,'info',()=>{});
 const ids=['ws',...Array.from({length:1999},(_,n)=>`bulk-${String(n).padStart(4,'0')}`)];
 f.db.transaction(tx=>{for(const id of ids.slice(1)){tx.insert(f.schema.workspaces).values({id,name:'Bulk fixture',slug:id,ownerId:'owner',inviteCode:`invite-${id}`}).run();tx.insert(f.schema.workspaceMembers).values({workspaceId:id,userId:'owner',role:'owner'}).run();}});
 for(let offset=0;offset<ids.length;offset+=500){const response=await f.handler.handleAdminRequest(request('PUT',full,'worker:bulk',{items:ids.slice(offset,offset+500).map(workspace_id=>({workspace_id,...desired(1)}))},'/entitlements'),{env});assert.equal(response.status,200);const body=await response.json();assert.equal(body.items.length,500);assert.equal(body.has_errors,false);assert.ok(body.items.every(item=>item.applied));}
 const summary=await (await f.handler.handleAdminRequest(request('GET',read,null,undefined,'/accounts/owner'),{env})).json();assert.equal(summary.owned_workspace_count,2000);assert.equal(summary.owned_workspaces.length,100);assert.equal(summary.owned_workspaces_truncated,true);
 const visited=[];let cursor=null;do{const body=await (await f.handler.handleAdminRequest(request('GET',read,null,undefined,`/workspaces?limit=100${cursor?`&cursor=${cursor}`:''}`),{env})).json();visited.push(...body.items.map(row=>row.id));cursor=body.next_cursor;}while(cursor);
 assert.equal(visited.length,2000);assert.equal(new Set(visited).size,2000);
});

// Value: protects=an automated delete cannot commit after reopen, generation advance or handover;
// fails_when=preconditions are checked outside the deleting transaction or silently ignored;
// seam=real migrated SQLite and HTTP handler; no_claim=external payment admission safety.
test("conditional deletion fences stale generations, closures and owners and retains retry evidence", async (t) => {
  const f = fixture(t);
  const call = async (method, route, body) => f.handler.handleAdminRequest(request(method, full, "worker:fixture", body, route), { env });
  const closed = await (await call("PUT", "/workspaces/ws/entitlement", desired(10, { rooms_closed: true }))).json();
  const condition = { entitlement_generation: 10, rooms_closed_at: closed.workspace.rooms_closed_at, owner_id: "owner" };
  await call("PUT", "/workspaces/ws/entitlement", desired(11));
  const beforeEffects = f.effects.length;
  const refused = await call("DELETE", "/workspaces/ws", { reason: "Expired disposable fixture", if_match: condition });
  assert.equal(refused.status, 412);
  assert.equal((await refused.json()).code, "WORKSPACE_CHANGED");
  assert.ok(f.db.select().from(f.schema.workspaces).get());
  assert.equal(f.db.select().from(f.schema.deletedWorkspaces).all().length, 0);
  assert.equal(f.effects.length, beforeEffects);
  const next = await (await call("PUT", "/workspaces/ws/entitlement", desired(12, { rooms_closed: true }))).json();
  const current = { ...condition, entitlement_generation: 12, rooms_closed_at: next.workspace.rooms_closed_at };
  assert.equal((await call("DELETE", "/workspaces/ws", { reason: "Fixture", if_match: { ...current, rooms_closed_at: "2000-01-01T00:00:00.000Z" } })).status, 412);
  await call("POST", "/workspaces/ws/owner", { user_id: "successor" });
  assert.equal((await call("DELETE", "/workspaces/ws", { reason: "Fixture", if_match: current })).status, 412);
  for (const bad of [null, {}, { ...current, extra: true }, { ...current, entitlement_generation: 1.5 }, { ...current, rooms_closed_at: null }]) {
    assert.equal((await call("DELETE", "/workspaces/ws", { reason: "Fixture", if_match: bad })).status, 400);
  }
  const body = { reason: "Expired disposable fixture", if_match: { ...current, owner_id: "successor" } };
  const removed = await call("DELETE", "/workspaces/ws", body);
  assert.equal(removed.status, 200);
  const tombstone = await removed.json();
  assert.equal(f.db.select().from(f.schema.workspaces).all().length, 0);
  assert.deepEqual(await (await call("DELETE", "/workspaces/ws", body)).json(), tombstone);
});
