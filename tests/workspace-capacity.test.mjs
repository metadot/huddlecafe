import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { loader } from "./support/source-loader.mjs";

function fixture(t, cap = 1) {
  delete globalThis[Symbol.for("huddlecafe.call-capacity")];
  t.after(() => delete globalThis[Symbol.for("huddlecafe.call-capacity")]);
  const schema = loader({})("src/lib/db/schema.ts"), sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON"); applyMigrations(sqlite, path.resolve("drizzle")); t.after(() => sqlite.close());
  const db = drizzle(sqlite, { schema });
  for (const id of ["owner", "joined", "new"]) db.insert(schema.users).values({ id, email: `${id}@example.com`, name: id }).run();
  db.insert(schema.workspaces).values({ id: "ws", name: "Fixture", slug: "fixture", ownerId: "owner", inviteCode: "code", maxParticipants: cap }).run();
  for (const id of ["owner", "joined", "new"]) db.insert(schema.workspaceMembers).values({ workspaceId: "ws", userId: id, role: id === "owner" ? "owner" : "user", tenancy: "tenant" }).run();
  for (const id of ["one", "two"]) db.insert(schema.offices).values({ id, name: id, workspaceId: "ws", sortOrder: 0 }).run();
  const provider = { calls: 0, participants: [{ identity: "joined" }], fail: false };
  const service = { listRooms: async () => [{ name: "office-one" }, { name: "office-two" }, { name: "foreign" }], listParticipants: async () => {
    provider.calls++; if (provider.fail) throw new Error("unreachable"); return provider.participants;
  } };
  t.mock.method(console, "error", () => {});
  const capacity = loader({ "@/lib/db": { db }, "@/lib/db/schema": schema,
    "@/lib/livekit/eviction": { createRoomService: () => service },
    "@/lib/livekit/server": { getLiveKitServerConfig: () => ({ host: "http://localhost", apiKey: "fixture", apiSecret: "fixture" }) },
  })("src/lib/livekit/capacity.ts");
  return { capacity, provider, db, schema };
}

// Value: protects=a connected person can move/reconnect at capacity without relying on browser polling;
// fails_when=cold/stale identity maps deny them, multiroom sessions double-count or a new person bypasses the cap;
// why_new=new admission contract; seam=real migrated DB, controlled LiveKit/clock; no_claim=strict reservations (5s overshoot accepted).
test("cold capacity lookup admits an existing caller and refuses a new caller after deduplication", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.capacity.checkCallCapacity("joined", "office-two", 1000), { allowed: true });
  assert.deepEqual(await f.capacity.checkCallCapacity("new", "office-two", 1001), { allowed: false, retryAfter: 5 });
  f.provider.participants = [];
  assert.deepEqual(await f.capacity.checkCallCapacity("new", "office-two", 7000), { allowed: true });
});

// Value: protects=a room disappearing during a healthy scan cannot disable limits for other occupied rooms;
// fails_when=provider not-found incorrectly turns a complete remaining snapshot into fail-open admission;
// why_new=outage cases did not distinguish ordinary room churn from provider failure;
// seam=none; no_claim=an atomic provider snapshot (the accepted five-second overshoot remains).
test('a disappeared room is empty while occupied rooms still enforce capacity',async t=>{
 const f=fixture(t);
 const capacity=loader({'@/lib/db':{db:f.db},'@/lib/db/schema':f.schema,
  '@/lib/livekit/eviction':{createRoomService:()=>({listRooms:async()=>[{name:'office-one'},{name:'office-two'}],listParticipants:async room=>{if(room==='office-two')throw Object.assign(new Error('room ended'),{status:404,code:'not_found'});return [{identity:'joined'}];}})},
  '@/lib/livekit/server':{getLiveKitServerConfig:()=>({host:'http://localhost',apiKey:'fixture',apiSecret:'fixture'})},
 })('src/lib/livekit/capacity.ts');
 assert.deepEqual(await capacity.checkCallCapacity('new','office-one',1000),{allowed:false,retryAfter:5});
});

test("provider failures admit capacity, are cached briefly, and cannot become a false zero-count denial", async (t) => {
  const f = fixture(t); f.provider.fail = true;
  assert.deepEqual(await f.capacity.checkCallCapacity("new", "office-one", 1000), { allowed: true });
  const calls = f.provider.calls;
  assert.deepEqual(await f.capacity.checkCallCapacity("new", "office-one", 1001), { allowed: true });
  assert.equal(f.provider.calls, calls, "outage does not start one provider scan per join");
});

test("install capacity counts one identity once across rooms and ignores foreign identities", async (t) => {
  const old = process.env.MAX_CONCURRENT_PARTICIPANTS;
  process.env.MAX_CONCURRENT_PARTICIPANTS = "1";
  t.after(() => { if (old === undefined) delete process.env.MAX_CONCURRENT_PARTICIPANTS; else process.env.MAX_CONCURRENT_PARTICIPANTS = old; });
  const f = fixture(t, null);
  f.provider.participants = [{ identity: "joined" }, { identity: "joined:old-session" }, { identity: "recorder:external" }];
  assert.equal((await f.capacity.checkCallCapacity("joined", "office-two", 1000)).allowed, true);
  assert.equal((await f.capacity.checkCallCapacity("new", "office-two", 1001)).allowed, false);
});
