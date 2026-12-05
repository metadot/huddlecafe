import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { eq } from "drizzle-orm";
import { loader } from "./support/source-loader.mjs";

function fixture(t) {
  const schema = loader({})("src/lib/db/schema.ts"), sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON"); applyMigrations(sqlite, path.resolve("drizzle")); t.after(() => sqlite.close());
  const db = drizzle(sqlite, { schema });
  for (const id of ["owner", "admin", "member", "outside"]) db.insert(schema.users).values({ id, email: `${id}@example.com`, name: id }).run();
  db.insert(schema.workspaces).values({ id: "ws", name: "Fixture", slug: "fixture", ownerId: "owner", inviteCode: "must-stay-private", noticeText: "Operator notice", noticeLinkUrl: "https://example.com/settings", noticeLinkLabel: "Open" }).run();
  for (const [id, role] of [["owner", "owner"], ["admin", "admin"], ["member", "user"]]) db.insert(schema.workspaceMembers).values({ workspaceId: "ws", userId: id, role, tenancy: role === "user" ? "visitor" : "tenant" }).run();
  db.insert(schema.offices).values({ id: "room", name: "Room", workspaceId: "ws" }).run();
  const presentation = loader({ "@/lib/db": { db }, "@/lib/db/schema": schema })("src/lib/workspace-state.ts");
  return { db, schema, module: presentation, load: loader({ "@/lib/db": { db }, "@/lib/db/schema": schema }) };
}

// Value: protects=minimal state metadata is available only to active members, with operator notices filtered by role;
// fails_when=an outsider sees a name/reason, a member receives the owner's billing link, or suspension exposes a roster;
// why_new=new presentation boundary; seam=real migrated SQLite; no_claim=server rendering/streaming (browser checks).
test("workspace presentation is member gated and role filtered, including suspended metadata", (t) => {
  const f = fixture(t);
  assert.equal(f.module.memberWorkspaceState("outside", "ws"), null);
  assert.equal(f.module.memberWorkspaceState("owner", "missing"), null);
  const owner = f.module.memberWorkspaceState("owner", "ws"), admin = f.module.memberWorkspaceState("admin", "ws"), member = f.module.memberWorkspaceState("member", "ws");
  assert.equal(owner.notice.link_url, "https://example.com/settings"); assert.equal(admin.notice.link_url, null); assert.equal(member.notice, null);
  assert.equal(JSON.stringify(owner).includes("must-stay-private"), false);
  f.db.update(f.schema.workspaces).set({ suspendedAt: new Date(), suspendedReason: "Operator review" }).run();
  const state = f.module.memberWorkspaceState("owner", "ws");
  assert.equal(state.status, "suspended"); assert.equal(state.reason, "Operator review"); assert.equal(state.notice, null); assert.equal(state.settingsLinkLabel, null);
  assert.equal("members" in state, false); assert.equal("offices" in state, false);
  f.db.update(f.schema.users).set({ status: "deactivated" }).where(eq(f.schema.users.id, "owner")).run();
  assert.equal(f.module.memberWorkspaceState("owner", "ws"), null);
});

test("room state envelopes omit unknown/nonmember rooms and retain independent workspace status", (t) => {
  const f = fixture(t);
  f.db.update(f.schema.workspaces).set({ roomsClosedAt: new Date() }).run();
  const state = f.module.memberStatesForRooms("member", ["office-room", "office-unknown", "external"]);
  assert.deepEqual(Object.keys(state), ["office-room"]); assert.equal(state["office-room"].status, "closed");
  assert.deepEqual(f.module.memberStatesForRooms("outside", ["office-room"]), {});
});

test('real state route conceals outsiders and returns only minimal suspended-member state', async t => {
  const f=fixture(t); let current='owner';
  const load=loader({ '@/lib/db':{db:f.db}, '@/lib/db/schema':f.schema, '@/lib/auth':{getCurrentUser:async()=>current?{id:current}:null} });
  const route=load('src/app/api/workspaces/[workspaceId]/state/route.ts');
  const call=id=>route.GET(new Request(`http://localhost/api/workspaces/${id}/state`),{params:Promise.resolve({workspaceId:id})});
  f.db.update(f.schema.workspaces).set({suspendedAt:new Date(),suspendedReason:'Operator review'}).run();
  let response=await call('ws');assert.equal(response.status,200);let body=await response.json();assert.equal(body.state.status,'suspended');assert.ok(!JSON.stringify(body).includes('must-stay-private'));assert.equal(body.state.notice,null);
  current='outside';response=await call('ws');assert.equal(response.status,404);body=await response.json();assert.ok(!JSON.stringify(body).includes('Fixture'));
  current=null;assert.equal((await call('ws')).status,401);
  current='owner';assert.equal((await call('unknown')).status,404);
});

test('page guard redirects suspension before descendant reads and conceals nonmembers', async t => {
  const f=fixture(t), navigation={redirect:target=>{throw new Error(`redirect:${target}`);},notFound:()=>{throw new Error('404');}};
  let reads=0,current='owner';
  const load=loader({ '@/lib/db':{db:f.db}, '@/lib/db/schema':f.schema,'@/lib/auth':{getCurrentUser:async()=>({id:current})},'next/navigation':navigation,'@/actions/workspaces':{resolveWorkspace:async()=>{reads++;return{success:true};}} });
  const guard=load('src/lib/workspace-pages.ts').resolveWorkspaceForPage;
  assert.equal((await guard('fixture')).success,true);assert.equal(reads,1);
  f.db.update(f.schema.workspaces).set({suspendedAt:new Date()}).run();
  await assert.rejects(guard('fixture'),/redirect:\/workspace\/fixture\/suspended/);assert.equal(reads,1);
  current='outside';await assert.rejects(guard('fixture'),/^Error: 404$/);assert.equal(reads,1);
});

test('minimal presentation resolves a slug before a colliding legacy workspace id',t=>{
 const f=fixture(t);f.db.insert(f.schema.workspaces).values({id:'another',slug:'ws',name:'Another private workspace',ownerId:'outside',inviteCode:'other-invite'}).run();
 f.db.insert(f.schema.workspaceMembers).values({workspaceId:'another',userId:'outside',role:'owner'}).run();
 assert.equal(f.module.memberWorkspaceStateForSegment('owner','ws'),null,'a matching legacy id must not override the canonical slug boundary');
 assert.equal(f.module.memberWorkspaceStateForSegment('outside','ws').id,'another');
});
