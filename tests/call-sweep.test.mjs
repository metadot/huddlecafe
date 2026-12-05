import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { loader } from "./support/source-loader.mjs";

const schema = loader({})("src/lib/db/schema.ts");
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t) {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  sqlite.pragma("foreign_keys = ON");
  t.after(() => sqlite.close());
  const db = drizzle(sqlite, { schema });
  db.insert(schema.users).values([
    { id: "owner", name: "Owner", email: "owner@example.com" },
    { id: "member", name: "Member", email: "member@example.com" },
  ]).run();
  db.insert(schema.workspaces).values([
    { id: "workspace", name: "Team", slug: "team", inviteCode: "team-code", ownerId: "owner" },
    { id: "unrelated", name: "Other", slug: "other", inviteCode: "other-code", ownerId: "owner" },
  ]).run();
  db.insert(schema.workspaceMembers).values([
    { workspaceId: "workspace", userId: "owner", role: "owner" },
    { workspaceId: "workspace", userId: "member", role: "user", tenancy: "visitor" },
    { workspaceId: "unrelated", userId: "owner", role: "owner" },
  ]).run();
  db.insert(schema.offices).values([
    { id: "room", workspaceId: "workspace", name: "Room" },
    { id: "other", workspaceId: "unrelated", name: "Other" },
  ]).run();
  const api = { rooms: [{ name: "office-room" }], listError: null, removeError: null, removeAttempts: [], listed: [], removed: [], clients: 0, participants: [], beforeList: null, fail: false, configured: true };
  const dependencies = {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "./server": { getLiveKitServerConfig: () => api.configured ? { host: "http://localhost:7880", apiKey: "test", apiSecret: "test" } : null },
    "livekit-server-sdk": { RoomServiceClient: class {
      constructor() { api.clients++; }
      async listRooms() { if (api.listError) throw api.listError; return api.rooms; }
      async listParticipants(room) {
        api.listed.push(room);
        if (api.beforeList) await api.beforeList(room);
        if (api.fail) throw typeof api.fail === "object" ? api.fail : new Error("LiveKit unavailable");
        return api.participants;
      }
      async removeParticipant(room, identity) { api.removeAttempts.push([room, identity]); if (api.removeError) throw api.removeError; api.removed.push([room, identity]); }
    } },
  };
  const load = () => loader(dependencies)("src/lib/livekit/eviction.ts");
  const deactivate = () => db.update(schema.users).set({ status: "deactivated", deactivatedAt: new Date(0) }).where(eq(schema.users.id, "member")).run();
  t.mock.method(console, "error", () => {});
  return { db, api, load, deactivate };
}

// Value: protects=only live application offices are polled and closed/suspended calls end;
// fails_when=empty or unknown rooms are queried or restrictions ignored; why_new=server sweep discovery;
// seam=SDK mocked; no_claim=LiveKit availability
test("the call sweep checks live office rooms and skips empty or non-office rooms", async (t) => {
  const f = fixture(t);
  f.api.rooms = [];
  assert.equal(await f.load().sweepCallAccess(), true);
  assert.deepEqual(f.api.listed, []);
  f.api.rooms = [{ name: "office-room" }, { name: "office-other" }, { name: "office-missing" }, { name: "recorder" }];
  f.api.participants = [{ identity: "owner" }];
  assert.equal(await f.load().sweepCallAccess(), true);
  assert.deepEqual(f.api.listed.sort(), ["office-missing", "office-other", "office-room"]);
  assert.deepEqual(f.api.removed, []);
  f.db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, "unrelated")).run();
  f.db.update(schema.workspaces).set({ suspendedAt: new Date() }).where(eq(schema.workspaces.id, "workspace")).run();
  assert.equal(await f.load().sweepCallAccess(), true);
  assert.deepEqual(f.api.removed.sort(), [["office-other", "owner"], ["office-room", "owner"]]);
  f.db.delete(schema.users).run();
  const clients = f.api.clients;
  assert.equal(await f.load().sweepCallAccess(), true);
  assert.equal(f.api.clients, clients, "no known users means no LiveKit connection");
});

// Value: protects=a revoked user reconnecting after the two request-time retries is removed without any browser poll;
// fails_when=only the first minute is covered or active users/bot identities are removed; why_new=the retained-token gap;
// seam=none; no_claim=JWT acceptance by a real LiveKit server (SDK boundary mocked)
test("the repeating sweep removes a later reconnect and leaves active and unknown identities alone", async (t) => {
  const f = fixture(t);
  f.deactivate();
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = f.load().startCallAccessSweep();
  t.after(stop);
  await flush();
  t.mock.timers.tick(120_000);
  await flush();
  assert.deepEqual(f.api.removed, []);
  f.api.participants = [{ identity: "member" }, { identity: "member:old-session" }, { identity: "owner" }, { identity: "recorder:bot" }];
  t.mock.timers.tick(60_000);
  await flush();
  assert.deepEqual(f.api.removed, [["office-room", "member"], ["office-room", "member:old-session"]]);
  assert.ok(f.api.listed.every((room) => room === "office-room"), "empty offices are never polled");
});

// Value: protects=reactivation during a slow room read cancels revocation; fails_when=stale target selection evicts a
// person whose call rights returned; why_new=the sweep crosses an async SDK boundary; seam=none; no_claim=remote removal races
test("the sweep rechecks call rights after LiveKit answers", async (t) => {
  const f = fixture(t);
  f.deactivate();
  f.api.participants = [{ identity: "member" }];
  f.api.beforeList = async () => {
    f.db.update(schema.users).set({ status: "active", deactivatedAt: null }).where(eq(schema.users.id, "member")).run();
  };
  assert.equal(await f.load().sweepCallAccess(), true);
  assert.deepEqual(f.api.removed, []);
});

// Value: protects=database and LiveKit failures cause no speculative removal and later cycles recover;
// fails_when=read failure is treated as denial or a failed run wedges the worker; why_new=background worker error paths;
// seam=none; no_claim=provider outages beyond one cycle
test("the sweep survives database and LiveKit failures", async (t) => {
  const f = fixture(t);
  f.deactivate();
  f.api.participants = [{ identity: "member" }];
  const eviction = f.load();
  f.api.fail = true;
  assert.equal(await eviction.sweepCallAccess(), false);
  assert.deepEqual(f.api.removed, []);
  f.api.fail = false;
  const original = f.db.select;
  f.db.select = () => { throw new Error("database unavailable"); };
  const listed = f.api.listed.length;
  assert.equal(await eviction.sweepCallAccess(), false);
  assert.equal(f.api.listed.length, listed, "database failure makes no LiveKit request");
  f.db.select = original;
  f.api.beforeList = async () => { f.db.select = () => { throw new Error("late database failure"); }; };
  assert.equal(await eviction.sweepCallAccess(), false);
  assert.deepEqual(f.api.removed, [], "a failed authority recheck never evicts");
  f.db.select = original;
  f.api.beforeList = null;
  f.api.configured = false;
  assert.equal(await eviction.sweepCallAccess(), false);
  f.api.configured = true;
  assert.equal(await eviction.sweepCallAccess(), true);
  assert.deepEqual(f.api.removed, [["office-room", "member"]]);
});

// Value: protects=instrumentation/HMR copies start one worker and slow runs cannot overlap;
// fails_when=duplicate modules start intervals or a minute tick starts another pending read;
// why_new=Next bundles can load multiple copies; seam=none; no_claim=multiple server processes
test("the call sweep starts once across module copies and never overlaps", async (t) => {
  const f = fixture(t);
  f.deactivate();
  t.mock.timers.enable({ apis: ["setInterval"] });
  let release;
  f.api.beforeList = () => new Promise((resolve) => { release = resolve; });
  const stop = f.load().startCallAccessSweep();
  t.after(stop);
  const stopDuplicate = f.load().startCallAccessSweep();
  stopDuplicate();
  await flush();
  t.mock.timers.tick(60_000);
  assert.equal(f.api.listed.length, 1);
  f.api.beforeList = null;
  release();
  await flush();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(f.api.listed.length, 2);
  stop();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(f.api.listed.length, 2);
});

// Value: protects=revocation survives lost membership history and process restart; fails_when=targets rely on
// current workspace_members rows; why_new=round2 security finding; seam=SDK mocked; no_claim=real JWT acceptance
test("membership removal before or after deactivation cannot erase revocation, including after restart", async (t) => {
  for (const first of ["remove", "deactivate"]) await t.test(first, async (t) => {
    const f = fixture(t);
    const remove = () => f.db.delete(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, "member")).run();
    if (first === "remove") { remove(); f.deactivate(); } else { f.deactivate(); remove(); }
    f.api.participants = [{ identity: "member" }, { identity: "owner" }];
    t.mock.timers.enable({ apis: ["setInterval"] });
    let stop = f.load().startCallAccessSweep();
    t.after(() => stop());
    await flush();
    assert.deepEqual(f.api.removed, [["office-room", "member"]]);
    stop();
    f.api.removed = [];
    stop = f.load().startCallAccessSweep();
    await flush();
    assert.deepEqual(f.api.removed, [["office-room", "member"]], "restart still finds the former member's call");
    f.api.removed = [];
    t.mock.timers.tick(180_000); await flush();
    assert.deepEqual(f.api.removed, [["office-room", "member"]], "later reconnect stays covered");
  });
});

// Value: protects=large live-room sets are bounded and a failed room does not skip later batches;
// fails_when=more than50 SDK reads overlap or failure truncates traversal; why_new=batching boundary;
// seam=SDK mocked; no_claim=real provider throughput
test("the sweep bounds SDK reads to eight and continues later discovery batches after a room fails", async (t) => {
  const f = fixture(t);
  f.deactivate();
  const rooms = Array.from({ length:51 }, (_, n) => ({ id:`batch-${n}`, workspaceId:"workspace", name:`Room ${n}` }));
  f.db.insert(schema.offices).values(rooms).run();
  f.api.rooms = rooms.map(({id}) => ({name:`office-${id}`}));
  let pending=0, peak=0;
  const releases=[];
  f.api.beforeList = async (room) => {
    if (room === "office-batch-0") throw new Error("one room unavailable");
    pending++; peak=Math.max(peak,pending);
    await new Promise(resolve => releases.push(resolve));
    pending--;
  };
  const result = f.load().sweepCallAccess();
  await flush();
  assert.ok(pending <= 8);
  while (f.api.listed.length < 51 || pending) {
    assert.ok(peak <= 8);
    releases.splice(0).forEach(release => release()); await flush();
  }
  assert.equal(f.api.listed.length,51);
  assert.equal(await result,false);
  assert.ok(peak<=8);
});

// Value: protects=missing rooms/participants settle safely while real SDK failures remain retryable;
// fails_when=404 is failure or a failed removal reports success; why_new=provider-specific outcomes;
// seam=SDK mocked; no_claim=real LiveKit connectivity
test("the sweep handles missing participants and retries discovery or removal failures", async (t) => {
  const f=fixture(t);
  f.deactivate();
  f.api.participants=[{identity:"member"}];
  const sweep=f.load().sweepCallAccess;
  f.api.listError=new Error("discovery failed");
  assert.equal(await sweep(),false);
  assert.deepEqual(f.api.removeAttempts,[]);
  f.api.listError=null;
  f.api.fail={status:404};
  assert.equal(await sweep(),true);
  assert.deepEqual(f.api.removeAttempts,[]);
  f.api.fail=false;
  f.api.removeError={status:404};
  assert.equal(await sweep(),true);
  assert.equal(f.api.removeAttempts.length,1);
  f.api.removeError=new Error("remove failed");
  assert.equal(await sweep(),false);
  f.api.removeError=null;
  assert.equal(await sweep(),true);
  assert.deepEqual(f.api.removed,[["office-room","member"]]);
});

// Value: protects=global deactivation still applies when tenant removal also deletes the personal office;
// fails_when=missing office rows suppress participant checks; why_new=scoped review found the real tenant path;
// seam=SDK mocked; no_claim=authority over active users in orphaned rooms from another application database
test("deactivation survives personal-office deletion and an empty office table", async (t) => {
  for (const empty of [false,true]) await t.test(`empty offices=${empty}`, async (t) => {
    const f=fixture(t);
    f.db.update(schema.workspaceMembers).set({tenancy:"tenant"}).where(eq(schema.workspaceMembers.userId,"member")).run();
    f.db.insert(schema.offices).values({id:"personal",workspaceId:"workspace",ownerId:"member",name:"Member"}).run();
    f.deactivate();
    f.db.delete(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId,"member")).run();
    f.db.delete(schema.offices).where(eq(schema.offices.id,"personal")).run();
    if(empty) f.db.delete(schema.offices).run();
    f.api.rooms=[{name:"office-personal"}];
    f.api.participants=[{identity:"member"},{identity:"member:old-session"},{identity:"owner"},{identity:"recorder:bot"}];
    assert.equal(await f.load().sweepCallAccess(),true);
    assert.deepEqual(f.api.removed,[["office-personal","member"],["office-personal","member:old-session"]]);
    f.api.removed=[];
    t.mock.timers.enable({apis:["setInterval"]});
    const stop=f.load().startCallAccessSweep(); t.after(stop); await flush();
    assert.equal(f.api.removed.length,2,"a new process copy still discovers orphaned rooms");
  });
});
