import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

function fixture(t) {
  const db = new Database(":memory:"); db.pragma("foreign_keys = ON"); applyMigrations(db, path.resolve("drizzle")); t.after(() => db.close());
  db.exec(`INSERT INTO users(id,email,name,created_at) VALUES('owner','owner@example.com','Owner',1),('guest','guest@example.com','Guest',1);
    INSERT INTO workspaces(id,name,slug,owner_id,invite_code,created_at) VALUES('ws','Fixture','fixture','owner','invite',1);
    INSERT INTO offices(id,name,workspace_id,owner_id,sort_order,door_state,created_at)
      VALUES('personal','Owner','ws','owner',0,'open',1),('shared','Common Room','ws',NULL,1,'open',1);`);
  return db;
}

// Value: protects=call cleanup survives room/workspace and owner cascades, even when no users remain;
// fails_when=foreign-key cascades erase the targets or a first provider404 can settle them before retained JWT expiry;
// why_new=durable deletion recovery; seam=real migrated SQLite with foreign keys; no_claim=remote provider delivery.
for (const kind of ["workspace", "owner"]) test(`deleting a ${kind} durably captures every room and the former owner through cascade ordering`, (t) => {
  const db = fixture(t), before = Math.floor(Date.now() / 1000);
  db.prepare(`DELETE FROM ${kind === "owner" ? "users" : "workspaces"} WHERE id=?`).run(kind === "owner" ? "owner" : "ws");
  const targets = db.prepare("SELECT * FROM pending_deleted_workspace_rooms ORDER BY office_id").all();
  assert.deepEqual(targets.map((row) => row.office_id), ["personal", "shared"]);
  assert.ok(targets.every((row) => row.workspace_id === "ws" && row.deleted_owner_id === "owner" && row.retain_until >= before + 3900));
  assert.equal(db.prepare("SELECT count(*) n FROM deleted_workspaces WHERE id='ws'").get().n, 1);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.equal(db.prepare("PRAGMA foreign_key_list(pending_deleted_workspace_rooms)").all().length, 0);
});

test("rolled-back deletion leaves neither recovery work nor a tombstone", (t) => {
  const db = fixture(t);
  db.exec("BEGIN IMMEDIATE; DELETE FROM users WHERE id='owner'; ROLLBACK;");
  assert.equal(db.prepare("SELECT count(*) n FROM pending_deleted_workspace_rooms").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM deleted_workspaces").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM offices").get().n, 2);
});

// Value: protects=retained JWT targets survive an empty first pass, provider errors and a restarted module;
// fails_when=a target disappears early or unknown identities are removed; seam=real DB, controlled SDK; no_claim=network.
test('deleted-room worker revokes the former owner with an empty users table and retains targets until a successful expired pass', async t => {
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const { loader } = await import('./support/source-loader.mjs');
  const sqlite = fixture(t), schema = loader({})('src/lib/db/schema.ts');
  const db = drizzle(sqlite, { schema });
  sqlite.exec("DELETE FROM users;");
  let participants = [], failure = false; const removed = [];
  const stubs = { '@/lib/db':{ db }, '@/lib/db/schema':schema,
    '@/lib/livekit/server':{getLiveKitServerConfig:() => ({ host:'http://provider.test',apiKey:'fixture',apiSecret:'fixture' })},
    '@/lib/livekit/eviction':{ createRoomService:() => ({ listParticipants:async () => { if(failure) throw new Error('provider'); return participants; } }), removeParticipantIfPresent:async (_service,room,identity) => removed.push([room,identity]) } };
  const load = () => loader(stubs)('src/lib/livekit/workspace-effects.ts');
  assert.equal(await load().enforceWorkspaceCalls('ws'),true);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM pending_deleted_workspace_rooms').get().n,2,'empty discovery does not settle retained JWT targets');
  participants = [{identity:'owner:retained-tab'}, {identity:'recorder:bot'}];
  assert.equal(await load().enforceWorkspaceCalls('ws'),true);
  assert.deepEqual(removed.sort((a,b)=>a[0].localeCompare(b[0])),[['office-personal','owner:retained-tab'],['office-shared','owner:retained-tab']]);
  const deadline = sqlite.prepare('SELECT max(retain_until) n FROM pending_deleted_workspace_rooms').get().n;
  failure = true; t.mock.method(console,'error',() => {});
  assert.equal(await load().enforceWorkspaceCalls('ws',new Date((deadline+1)*1000)),false);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM pending_deleted_workspace_rooms').get().n,2);
  failure = false; participants = [];
  assert.equal(await load().enforceWorkspaceCalls('ws',new Date((deadline+1)*1000)),true);
  assert.equal(sqlite.prepare('SELECT count(*) n FROM pending_deleted_workspace_rooms').get().n,0);
});

test('workspace call enforcement rechecks reopening after its provider await', async t => {
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const { loader } = await import('./support/source-loader.mjs');
  const sqlite = fixture(t), schema = loader({})('src/lib/db/schema.ts');
  sqlite.exec("INSERT INTO workspace_members(workspace_id,user_id,role,tenancy,joined_at) VALUES('ws','owner','owner','tenant',1); UPDATE workspaces SET rooms_closed_at=1;");
  const db = drizzle(sqlite, { schema }), removed = [];
  const worker = loader({ '@/lib/db':{db}, '@/lib/db/schema':schema,
    '@/lib/livekit/server':{getLiveKitServerConfig:() => ({host:'http://provider.test',apiKey:'fixture',apiSecret:'fixture'})},
    '@/lib/livekit/eviction':{createRoomService:() => ({listParticipants:async () => { sqlite.exec('UPDATE workspaces SET rooms_closed_at=NULL'); return [{identity:'owner:tab'}]; }}),removeParticipantIfPresent:async (...args) => removed.push(args)} })('src/lib/livekit/workspace-effects.ts');
  assert.equal(await worker.enforceWorkspaceCalls('ws'),true); assert.deepEqual(removed,[]);
});

test('restart recovery advances past a full queue instead of repeatedly starving later workspaces',async t=>{
 const {drizzle}=await import('drizzle-orm/better-sqlite3');const {loader}=await import('./support/source-loader.mjs');
 const sqlite=fixture(t),schema=loader({})('src/lib/db/schema.ts'),db=drizzle(sqlite,{schema});
 const insert=sqlite.prepare('INSERT INTO pending_deleted_workspace_rooms(office_id,workspace_id,deleted_owner_id,created_at,retain_until) VALUES(?,?,?,1,9999999999)');
 sqlite.transaction(()=>{for(let n=0;n<1025;n++)insert.run(`r${n}`,`w${String(n).padStart(4,'0')}`,'owner');})();
 const queueKey=Symbol.for('huddlecafe.workspace-call-effects');delete globalThis[queueKey];t.after(()=>delete globalThis[queueKey]);
 const releases=[],seen=new Set();const stubs={'@/lib/db':{db},'@/lib/db/schema':schema,'@/lib/livekit/room-operations':{roomOperation:fn=>fn()},'@/lib/livekit/server':{getLiveKitServerConfig:()=>({})},'@/lib/livekit/eviction':{createRoomService:()=>({listParticipants:async room=>{seen.add(room);await new Promise(resolve=>releases.push(resolve));return[];}})}};
 t.mock.method(console,'error',()=>{});t.mock.timers.enable({apis:['setInterval']});
 const worker=loader(stubs)('src/lib/livekit/workspace-effects.ts');const stop=worker.startDeletedRoomRecovery();t.after(stop);
 const flush=()=>new Promise(setImmediate);await flush();assert.equal(seen.size,4);
 releases.splice(0).forEach(resolve=>resolve());await flush();
 t.mock.timers.tick(60000);await flush();
 for(let n=0;n<400&&releases.length;n++){releases.splice(0).forEach(resolve=>resolve());await flush();}
 assert.ok(seen.has('office-r1024'),'the next recovery scan must admit the workspace beyond the original queue boundary');
});
