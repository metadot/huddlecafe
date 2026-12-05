import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import ts from "typescript";

const root = process.cwd();

// Exercise the source with Node's test runner, without adding a test framework.
function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  const requireDependency = (name) =>
    Object.hasOwn(dependencies, name) ? dependencies[name] : require(name);
  new Function("require", "module", "exports", outputText)(requireDependency, sourceModule, sourceModule.exports);
  return sourceModule.exports;
}

const schema = loadSource("src/lib/db/schema.ts");
const { ensureTenantOffice } = loadSource("src/lib/db/tenancy.ts", { "./schema": schema });

/** A migrated database with two users and two workspaces, owned by the first. */
function tenancyDatabase(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-tenancy-"));
  const previousMode = process.env.NODE_ENV;
  const previousPath = process.env.DATABASE_PATH;
  process.env.NODE_ENV = "development";
  process.env.DATABASE_PATH = path.join(directory, "test.db");
  // Development mode makes the db module apply migrations; restore it right away.
  const { db } = loadSource("src/lib/db/index.ts", { "./schema": schema });
  if (previousMode === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousMode;
  t.after(() => {
    db.$client.close();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });

  db.insert(schema.users).values([
    { id: "olivia", email: "olivia@example.com", name: "Olivia" },
    { id: "sam", email: "sam@example.com", name: "Sam" },
  ]).run();
  db.insert(schema.workspaces).values([
    { id: "ws", name: "Team", slug: "team", inviteCode: "code-ws", ownerId: "olivia" },
    { id: "ws2", name: "Other", slug: "other", inviteCode: "code-ws2", ownerId: "olivia" },
  ]).run();
  db.insert(schema.offices).values([
    { id: "common", workspaceId: "ws", name: "Common Room", sortOrder: 0 },
    { id: "theater", workspaceId: "ws", name: "Theater", sortOrder: 4 },
  ]).run();
  return db;
}

const officesOf = (db, userId) =>
  db.select().from(schema.offices).where(eq(schema.offices.ownerId, userId)).all();

test("a tenant gets one open personal office, placed after the existing rooms", (t) => {
  const db = tenancyDatabase(t);
  const id = db.transaction((tx) => ensureTenantOffice(tx, { workspaceId: "ws", userId: "sam", name: "Sam" }));

  const [office] = officesOf(db, "sam");
  assert.equal(office.id, id);
  assert.equal(office.workspaceId, "ws");
  assert.equal(office.doorState, "open");
  // A three-letter name is a person, not a typo; the hand-named room rule
  // (4-29 characters) does not apply to rooms named after their tenant.
  assert.equal(office.name, "Sam");
  // After the highest existing sort order, not after the count of rooms.
  assert.equal(office.sortOrder, 5);
});

test("running it again returns the same office instead of making another", (t) => {
  const db = tenancyDatabase(t);
  const first = db.transaction((tx) => ensureTenantOffice(tx, { workspaceId: "ws", userId: "sam", name: "Sam" }));
  // A rename in between must not mint a second room.
  const second = db.transaction((tx) => ensureTenantOffice(tx, { workspaceId: "ws", userId: "sam", name: "Samuel" }));

  assert.equal(second, first);
  assert.equal(officesOf(db, "sam").length, 1);
  assert.equal(officesOf(db, "sam")[0].name, "Sam", "an existing office keeps its name");
});

test("the same person is a tenant with a separate office in each workspace", (t) => {
  const db = tenancyDatabase(t);
  const inWs = db.transaction((tx) => ensureTenantOffice(tx, { workspaceId: "ws", userId: "sam", name: "Sam" }));
  const inWs2 = db.transaction((tx) => ensureTenantOffice(tx, { workspaceId: "ws2", userId: "sam", name: "Sam" }));

  assert.notEqual(inWs, inWs2);
  const offices = officesOf(db, "sam").map((o) => o.workspaceId).sort();
  assert.deepEqual(offices, ["ws", "ws2"]);
  // The first room in an empty workspace starts at zero.
  const [inEmpty] = db.select().from(schema.offices)
    .where(and(eq(schema.offices.workspaceId, "ws2"), eq(schema.offices.ownerId, "sam"))).all();
  assert.equal(inEmpty.sortOrder, 0);
});

test("shared rooms are untouched and stay ownerless", (t) => {
  const db = tenancyDatabase(t);
  db.transaction((tx) => ensureTenantOffice(tx, { workspaceId: "ws", userId: "sam", name: "Sam" }));

  const shared = db.select().from(schema.offices)
    .where(eq(schema.offices.workspaceId, "ws")).all()
    .filter((o) => o.ownerId === null).map((o) => o.id).sort();
  assert.deepEqual(shared, ["common", "theater"]);
});
