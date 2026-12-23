import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "../src/lib/db/schema.ts";
import { seedDevelopmentData } from "../src/lib/db/seed.ts";
import { seedFakePeople } from "../src/lib/db/fake-people-seed.ts";

function database(t) {
  const previousMode = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
  t.after(() => {
    sqlite.close();
    if (previousMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousMode;
  });
  return db;
}

const rows = (db, table) => db.select().from(table).all();

// Value: protects=the crowd never lands in a staging or production database; fails_when=the
// NODE_ENV check goes; why_new=new seed; seam=none
test("the crowd is refused outside development and writes nothing", (t) => {
  const db = database(t);
  seedDevelopmentData(db);
  const before = rows(db, schema.users).length;
  for (const mode of ["production", "test"]) {
    process.env.NODE_ENV = mode;
    assert.throws(() => seedFakePeople(db, { count: 50, viewerId: "dev-admin" }), /NODE_ENV=development/);
  }
  assert.equal(rows(db, schema.users).length, before);
});

// Value: protects=each press adds 50 people the app accepts as tenants, and talk that reads in
// order; fails_when=a second press collides, a message is dated before the one above it, a thread
// loses its last message, or nothing is left unread; why_new=new seed; seam=none;
// no_claim=what the messages say
test("each run adds 50 tenants, room chat and private messages in order", (t) => {
  const db = database(t);
  const { workspaceId, workspaceSlug } = seedDevelopmentData(db);
  for (const run of [1, 2]) {
    const result = seedFakePeople(db, { count: 50, viewerId: "dev-admin" });
    assert.equal(result.people, 50);
    assert.equal(result.workspaceSlug, workspaceSlug);
    const fake = rows(db, schema.users).filter((user) => user.id.startsWith("fake-"));
    assert.equal(fake.length, 50 * run);
    for (const user of fake) assert.match(user.email, /^[a-z0-9.]+@huddlecafe\.local$/);
    for (const user of fake) {
      assert.ok(rows(db, schema.workspaceMembers).some((row) => row.userId === user.id && row.workspaceId === workspaceId && row.tenancy === "tenant"));
      assert.equal(rows(db, schema.offices).filter((office) => office.ownerId === user.id).length, 1);
    }
  }

  const roomTalk = rows(db, schema.officeMessages);
  const shared = rows(db, schema.offices).filter((office) => office.ownerId === null);
  const threads = rows(db, schema.conversations);
  const privateTalk = rows(db, schema.messages);
  assert.equal(threads.length, 24);
  const inOrder = (list, label) => {
    assert.ok(list.length > 0, `${label} has messages`);
    const sorted = [...list].sort((a, b) => a.sequence - b.sequence);
    assert.deepEqual(sorted.map((row) => row.deliverySequence), sorted.map((_, index) => index + 1), label);
    for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i].createdAt >= sorted[i - 1].createdAt, `${label} goes forward in time`);
    return sorted.at(-1);
  };
  for (const room of shared) inOrder(roomTalk.filter((row) => row.officeId === room.id), room.name);
  for (const thread of threads) {
    assert.ok([thread.participant1Id, thread.participant2Id].includes("dev-admin"));
    const last = inOrder(privateTalk.filter((row) => row.conversationId === thread.id), thread.id);
    assert.equal(thread.lastMessageSequence, last.sequence);
    assert.deepEqual(thread.lastMessageAt, last.createdAt);
  }
  const unread = privateTalk.filter((row) => row.readAt === null);
  assert.equal(unread.length, 8, "some threads wait for an answer");
  assert.ok(unread.every((row) => row.senderId !== "dev-admin"));
});

// Value: protects=someone outside the development workspace gets no private threads in it;
// fails_when=the membership check goes; why_new=new seed; seam=none
test("someone outside the workspace gets a crowd but no private messages", (t) => {
  const db = database(t);
  seedDevelopmentData(db);
  db.insert(schema.users).values({ id: "outsider", email: "outsider@example.com", name: "Outsider" }).run();
  assert.equal(seedFakePeople(db, { count: 5, viewerId: "outsider" }).people, 5);
  assert.equal(rows(db, schema.conversations).length, 0);
});
