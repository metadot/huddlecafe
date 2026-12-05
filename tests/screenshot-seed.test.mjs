import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { eq, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "../src/lib/db/schema.ts";
import { seedDevelopmentData } from "../src/lib/db/seed.ts";
import { SCREENSHOT_PEOPLE, SCREENSHOT_SEATS, screenshotSeats, seedScreenshotData } from "../src/lib/db/screenshot-seed.ts";

const root = process.cwd();

function database(t, mode) {
  const previousMode = process.env.NODE_ENV;
  process.env.NODE_ENV = mode;
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: path.join(root, "drizzle") });
  t.after(() => {
    sqlite.close();
    if (previousMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousMode;
  });
  return db;
}

const fictional = (db) => db.select().from(schema.users).where(like(schema.users.id, "shot-%")).all();
const counts = (db) => ({
  users: db.select().from(schema.users).all().length,
  members: db.select().from(schema.workspaceMembers).all().length,
  offices: db.select().from(schema.offices).all().length,
});

// Value: protects=the screenshot people never land in a staging or production database;
// fails_when=seedScreenshotData skips the NODE_ENV check the main seed has; why_new=new seed;
// seam=none
test("the screenshot seed refuses outside NODE_ENV=development and writes nothing", (t) => {
  const db = database(t, "production");
  for (const mode of ["production", "test"]) {
    process.env.NODE_ENV = mode;
    assert.throws(() => seedScreenshotData(db), /NODE_ENV=development/);
  }
  assert.equal(db.select().from(schema.users).all().length, 0);
});

// Value: protects=the hero screenshot has what DS6 asks for: 8 to 12 invented people, each with a
// sign, doors in all three states and people to sit in shared rooms; fails_when=the people list
// shrinks, loses a door state, or a seat names a personal office; why_new=new seed; seam=none
test("the screenshot seed adds 8 to 12 fictional tenants with signs and every door state", (t) => {
  const db = database(t, "development");
  const { workspaceId } = seedDevelopmentData(db);
  seedScreenshotData(db);
  assert.equal(db.select().from(schema.workspaces).where(eq(schema.workspaces.id,workspaceId)).get().firstTeamPending,false,"screenshot membership writers preserve seeded first-team ineligibility");
  const people = fictional(db);
  assert.ok(people.length >= 8 && people.length <= 12, `${people.length} people`);
  assert.equal(people.length, SCREENSHOT_PEOPLE.length);
  for (const person of people) assert.match(person.email, /@huddlecafe\.local$/);

  const offices = people.map((person) =>
    db.select().from(schema.offices).where(eq(schema.offices.ownerId, person.id)).get());
  for (const office of offices) {
    assert.equal(office.workspaceId, workspaceId);
    assert.ok(office.placeWord, `${office.name} has a sign`);
  }
  assert.deepEqual(new Set(offices.map((office) => office.doorState)), new Set(["open", "ask", "closed"]));

  const members = db.select().from(schema.workspaceMembers)
    .where(eq(schema.workspaceMembers.workspaceId, workspaceId)).all();
  for (const person of people) {
    const member = members.find((row) => row.userId === person.id);
    assert.equal(member?.role, "user");
    assert.equal(member?.tenancy, "tenant");
  }

  assert.ok(SCREENSHOT_SEATS.length >= 2, "a few people sit in shared rooms");
  for (const seat of SCREENSHOT_SEATS) {
    assert.ok(people.some((person) => person.id === seat.userId), `${seat.userId} is seeded`);
    const room = db.select().from(schema.offices).where(eq(schema.offices.id, seat.officeId)).get();
    assert.ok(room, `${seat.officeId} exists`);
    assert.equal(room.ownerId, null, `${seat.officeId} is a shared room`);
  }
});

// Value: protects=running the screenshot seed again adds nothing and keeps hand edits;
// fails_when=it inserts a second account or office, or rewrites a door or sign on every run;
// why_new=new seed; seam=none
test("the screenshot seed is idempotent and keeps edits", (t) => {
  const db = database(t, "development");
  seedDevelopmentData(db);
  seedScreenshotData(db);
  const before = counts(db);
  const [first] = SCREENSHOT_PEOPLE;
  db.update(schema.offices).set({ doorState: "closed", placeWord: "Garage" })
    .where(eq(schema.offices.ownerId, first.id)).run();
  db.update(schema.users).set({ name: "Renamed", statusText: null }).where(eq(schema.users.id, first.id)).run();

  seedScreenshotData(db);
  assert.deepEqual(counts(db), before);
  const office = db.select().from(schema.offices).where(eq(schema.offices.ownerId, first.id)).get();
  assert.equal(office.doorState, "closed");
  assert.equal(office.placeWord, "Garage");
  const user = db.select().from(schema.users).where(eq(schema.users.id, first.id)).get();
  assert.equal(user.name, "Renamed");
  assert.equal(user.statusText, null);
});

function runScript(directory, env) {
  return spawnSync(process.execPath, [
    "--import", import.meta.resolve("tsx"), path.join(root, "scripts/seed-screenshot.mts"),
  ], { cwd: directory, env, encoding: "utf8" });
}

function temporaryDirectory(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-screenshot-seed-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("the screenshot seed command refuses outside development before creating a database", (t) => {
  const directory = temporaryDirectory(t);
  const databasePath = path.join(directory, "must-not-exist.db");
  const result = runScript(directory, { ...process.env, NODE_ENV: "production", DATABASE_PATH: databasePath });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /NODE_ENV=development/);
  assert.equal(existsSync(databasePath), false);
});

test("the screenshot seed command migrates, seeds and can run twice", (t) => {
  const directory = temporaryDirectory(t);
  cpSync(path.join(root, "drizzle"), path.join(directory, "drizzle"), { recursive: true });
  writeFileSync(path.join(directory, ".env.local"), "DATABASE_PATH=./custom/screenshot.db\n");
  const env = { ...process.env };
  delete env.NODE_ENV;
  delete env.DATABASE_PATH;
  delete env.__NEXT_PROCESSED_ENV;
  for (let run = 0; run < 2; run++) {
    const result = runScript(directory, env);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
  const sqlite = new Database(path.join(directory, "custom/screenshot.db"), { readonly: true });
  try {
    const db = drizzle(sqlite, { schema });
    assert.equal(fictional(db).length, SCREENSHOT_PEOPLE.length);
    // The development seed's three people, plus the fictional ones.
    assert.equal(db.select().from(schema.users).all().length, 3 + SCREENSHOT_PEOPLE.length);
    assert.equal(db.select().from(schema.offices).all().length, 6 + SCREENSHOT_PEOPLE.length);
  } finally {
    sqlite.close();
  }
});

// Value: protects=the screenshot workflow follows replacement seed identities after deletion;
// fails_when=it expects the retired fixed workspace or prints retired shared-room targets.
test("screenshot seeding follows the replacement development workspace", t => {
  const db = database(t, "development");
  const first = seedDevelopmentData(db);
  db.delete(schema.workspaces).where(eq(schema.workspaces.id, first.workspaceId)).run();
  const replacement = seedDevelopmentData(db);
  const result = seedScreenshotData(db);
  assert.equal(result.workspaceId, replacement.workspaceId);
  for (const seat of screenshotSeats(replacement.workspaceId)) {
    assert.equal(db.select().from(schema.offices).where(eq(schema.offices.id, seat.officeId)).get()?.workspaceId, replacement.workspaceId);
  }
  assert.equal(fictional(db).length, SCREENSHOT_PEOPLE.length);
  const repeated = seedScreenshotData(db);
  assert.equal(repeated.added, 0);
});
