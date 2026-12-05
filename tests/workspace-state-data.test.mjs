import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { loader } from "./support/source-loader.mjs";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

function fixture(t) {
  const schema = loader({})("src/lib/db/schema.ts");
  const sqlite = new Database(":memory:"); sqlite.pragma("foreign_keys = ON"); applyMigrations(sqlite, path.resolve("drizzle")); t.after(() => sqlite.close());
  const db = drizzle(sqlite, { schema });
  for (const id of ["a", "b", "outsider"]) db.insert(schema.users).values({ id, email: `${id}@example.com`, name: id }).run();
  db.insert(schema.workspaces).values({ id: "ws", name: "Fixture", slug: "fixture", ownerId: "a", inviteCode: "invite", uploadQuotaMb: 1 }).run();
  db.insert(schema.workspaceMembers).values([{ workspaceId: "ws", userId: "a", role: "owner" }, { workspaceId: "ws", userId: "b", role: "user", tenancy: "visitor" }]).run();
  for (const id of ["room", "second"]) db.insert(schema.offices).values({ id, name: id, workspaceId: "ws" }).run();
  const load = loader({ "@/lib/db": { db }, "@/lib/db/schema": schema, "@/lib/auth": { getCurrentUser: async () => db.select().from(schema.users).where(eq(schema.users.id, "a")).get() },
    "@/lib/push/send": { notifyDirectMessage: async () => {} }, "next/cache": { revalidatePath() {} }, "next/server": { after() {} } });
  return { db, schema, sqlite, load };
}

// Value: protects=attached bytes share one transactional workspace pool and a refused send leaves no partial data;
// fails_when=DM/room split the pool, replay is charged twice, or failure leaves a thread/message/key;
// why_new=workspace quota enforcement; seam=real migrated SQLite and actions; no_claim=physical disk or unsent-upload quota.
test("room and DM attachments share quota; exact limit and replay pass; excess preserves unattached bytes", async (t) => {
  const f = fixture(t), office = f.load("src/actions/office-messages.ts"), dm = f.load("src/actions/messages.ts");
  f.db.insert(f.schema.chatImages).values([{ id: "first-image", uploaderId: "a", mime: "image/png", size: 1_048_576, width: 1, height: 1 },
    { id: "extra-image", uploaderId: "a", mime: "image/png", size: 1, width: 1, height: 1 }]).run();
  const sent = await office.sendOfficeMessage("room", "At the limit", "send-one", ["first-image"]); assert.equal(sent.success, true);
  assert.equal((await office.sendOfficeMessage("room", "At the limit", "send-one", ["first-image"])).success, true);
  const refused = await dm.sendDirectMessage("b", "One byte too many", "send-two", ["extra-image"], "ws");
  assert.equal(refused.code, "UPLOAD_QUOTA_EXCEEDED");
  assert.equal(f.db.select().from(f.schema.conversations).all().length, 0);
  assert.equal(f.db.select().from(f.schema.messageSendKeys).all().length, 1);
  assert.equal(f.db.select().from(f.schema.chatImages).where(eq(f.schema.chatImages.id, "extra-image")).get().dmMessageId, null);
  await office.deleteOfficeMessage("room", sent.data.id);
  assert.equal((await dm.sendDirectMessage("b", "Retained bytes still count", "send-three", ["extra-image"], "ws")).code, "UPLOAD_QUOTA_EXCEEDED");
  f.db.update(f.schema.workspaces).set({ uploadQuotaMb: 2 }).run();
  assert.equal((await dm.sendDirectMessage("b", "Now fits", "send-four", ["extra-image"], "ws")).success, true);
});

// Value: protects=activity is real authorized call evidence, throttled across process restarts and unique by UTC day;
// fails_when=two rooms count as one shared call, unknown users count, or a restarted throttle rewrites within an hour;
// why_new=activity recording; seam=real migrated SQLite/provider observations; no_claim=proof of inactivity.
test("activity records authorized room observations with a persistent hourly guard and one UTC call-day", () => {
  const cleanups = [];
  const t = { after(fn) { cleanups.push(fn); } };
  const f = fixture(t);
  try {
    const { recordRoomActivity } = f.load("src/lib/workspace-activity.ts");
    const now = new Date("2026-11-17T23:59:00Z");
    recordRoomActivity(new Map([["office-room", [{ identity: "a" }]], ["office-second", [{ identity: "b" }, { identity: "outsider" }]]]), now);
    assert.equal(f.db.select().from(f.schema.workspaceCallDays).all().length, 0);
    recordRoomActivity(new Map([["office-room", [{ identity: "a" }, { identity: "a:old" }, { identity: "b" }]]]), now);
    assert.deepEqual(f.db.select().from(f.schema.workspaceCallDays).all().map((row) => row.day), ["2026-11-17"]);
    const fresh = loader({ "@/lib/db": { db: f.db }, "@/lib/db/schema": f.schema })("src/lib/workspace-activity.ts");
    fresh.recordRoomActivity(new Map([["office-room", [{ identity: "a" }, { identity: "b" }]]]), new Date(now.getTime() + 120_000));
    assert.equal(f.db.select().from(f.schema.workspaces).get().lastActiveAt.toISOString(), now.toISOString());
    assert.deepEqual(f.db.select().from(f.schema.workspaceCallDays).all().map((row) => row.day).sort(), ["2026-11-17", "2026-11-18"]);
  } finally { cleanups.reverse().forEach((fn) => fn()); }
});
