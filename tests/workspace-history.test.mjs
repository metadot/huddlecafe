import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { loader } from "./support/source-loader.mjs";
import { onboardingFixture } from "./support/onboarding-fixture.mjs";
const env = { ADMIN_API_TOKEN: "f".repeat(40), ADMIN_API_READ_TOKEN: "r".repeat(40) };
const get = (handler, route) => handler.handleAdminRequest(new Request(`http://localhost/api/admin/v1${route}`, { headers: { Authorization: `Bearer ${env.ADMIN_API_READ_TOKEN}` } }), { env });

// Value: protects=private history is a read-only replay source, including vanished resources;
// fails_when=history depends on live workspace rows or GET repairs storage.
test("history replay includes workspace facts without writing on GET", async (t) => {
  const f = onboardingFixture(t);
  const handler = f.load()("src/lib/admin-api/handler.ts");
  const before = f.sqlite.prepare("SELECT total_changes() AS n").get().n;
  const response = await get(handler, "/workspace-history?limit=1");
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.ok(page.epoch);
  assert.ok(page.high_watermark);
  assert.equal(page.items[0].workspace_id, "ws");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(f.sqlite.prepare("SELECT total_changes() AS n").get().n, before);
});

async function fixture(t) {
  const { withWorkspaceHistory, workspaceHistoryClient } = await import("../src/lib/db/workspace-history.mjs");
  const sqlite = workspaceHistoryClient(new Database(":memory:"));
  t.after(() => sqlite.close());
  let clock = 1000;
  sqlite.function("unixepoch", { varargs: true }, () => clock / 1000);
  sqlite.pragma("foreign_keys = ON");
  applyMigrations(sqlite, "drizzle");
  const schema = loader({})("src/lib/db/schema.ts");
  const db = withWorkspaceHistory(drizzle(workspaceHistoryClient(sqlite), { schema }), sqlite, { now: () => clock });
  const load = loader({ "@/lib/db": { db }, "@/lib/db/schema": schema, "@/lib/livekit/workspace-effects": { scheduleWorkspaceCallEnforcement() {} } });
  const tick = (n = 10) => { clock += n; return clock; };
  const user = (id) => db.transaction(tx => tx.insert(schema.users).values({ id, name: id, email: `${id}@example.com`, createdAt: new Date(clock) }).run());
  const workspace = (id, creator) => db.transaction(tx => {
    tx.insert(schema.workspaces).values({ id, slug: id, name: id, ownerId: creator, createdBy: creator, inviteCode: id, createdAt: new Date(clock) }).run();
    tx.insert(schema.workspaceMembers).values({ workspaceId: id, userId: creator, role: "owner" }).run();
  });
  return { sqlite, db, schema, load, tick, user, workspace, handler: load("src/lib/admin-api/handler.ts"), time: () => clock };
}

// Value: protects=creation/deletion between polls consumes durable immutable creator evidence;
// fails_when=cascades erase history or creator facts are taken from current ownership.
test("vanished workspaces retain creator chronology, creation counts and rollback safety", async t => {
  const f = await fixture(t);
  f.user("creator"); f.user("new-owner"); f.tick(); f.workspace("first", "creator");
  const checkpoint = (await (await get(f.handler, "/workspace-history")).json()).checkpoint;
  const initial = await (await get(f.handler, `/workspace-history/first?at=creation&cursor=${encodeURIComponent(checkpoint)}`)).json();
  assert.equal(initial.active_member_count, 1);
  assert.equal(initial.creator_history_complete, true);
  assert.equal(initial.first_workspace_id, "first");
  f.tick();
  f.db.transaction(tx => tx.update(f.schema.workspaces).set({ ownerId: "new-owner" }).run());
  f.db.transaction(tx => tx.delete(f.schema.users).run());
  f.tick();
  const page = await (await get(f.handler, "/workspace-history")).json();
  assert.ok(page.items.some(e => e.kind === "deleted" && e.workspace_id === "first" && e.created_by === "creator"));
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM workspaces").get().n, 0);
  assert.equal(page.items.filter(e => e.workspace_id === "first").at(-1).kind, "deleted");
  const before = f.sqlite.prepare("SELECT count(*) AS n FROM workspace_history_events").get().n;
  assert.throws(() => f.db.transaction(tx => {
    tx.insert(f.schema.users).values({ id: "rolled", name: "Rolled", email: "rolled@example.com" }).run();
    tx.insert(f.schema.workspaces).values({ id: "rolled", slug: "rolled", name: "Rolled", ownerId: "rolled", createdBy: "rolled", inviteCode: "rolled" }).run();
    throw Error("rollback");
  }), /rollback/);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM workspace_history_events").get().n, before);
});

// Value: protects=UTC snapshots use final committed transaction counts and refuse uncertain boundaries;
// fails_when=row-trigger time or an intermediate count is presented as committed truth.
test("historical counts cover status and membership changes with explicit commit uncertainty", async t => {
  const f = await fixture(t);
  f.user("owner"); f.user("visitor"); f.tick(); f.workspace("team", "owner");
  const creation = f.time(); f.tick();
  const checkpoint = (await (await get(f.handler, "/workspace-history")).json()).checkpoint;
  const snapshot = async at => get(f.handler, `/workspace-history/team?at=${encodeURIComponent(new Date(at).toISOString())}&cursor=${encodeURIComponent(checkpoint)}`);
  assert.equal((await snapshot(creation)).status, 409);
  assert.equal((await (await snapshot(creation + 1)).json()).active_member_count, 1);
  f.db.transaction(tx => tx.insert(f.schema.workspaceMembers).values({ workspaceId: "team", userId: "visitor", role: "user", tenancy: "visitor" }).run());
  const joined = f.time(); f.tick();
  assert.equal((await (await snapshot(joined + 1)).json()).active_member_count, 2);
  f.db.transaction(tx => tx.update(f.schema.users).set({ status: "deactivated" }).run());
  const deactivated = f.time(); f.tick();
  assert.equal((await (await snapshot(deactivated + 1)).json()).active_member_count, 0);
  assert.equal((await (await snapshot(joined + 1)).json()).active_member_count, 2);
  f.sqlite.prepare("UPDATE users SET status='active' WHERE id='visitor'").run();
  f.tick();
  assert.equal((await snapshot(f.time())).status, 409, "external untracked commits cannot supply exact evidence");
});

// Value: protects=stable pagination and restore detection even if a sequence number is reused;
// fails_when=cursors use sequence alone or a moving upper bound leaks later events into a bootstrap.
test("replay pins its upper bound and detects restored or replaced anchors", async t => {
  const f = await fixture(t);
  f.user("owner"); f.tick(); f.workspace("one", "owner");
  const first = await (await get(f.handler, "/workspace-history?limit=1")).json();
  f.tick(); f.workspace("two", "owner");
  const tail = await (await get(f.handler, `/workspace-history?cursor=${encodeURIComponent(first.checkpoint)}&until=${encodeURIComponent(first.high_watermark)}`)).json();
  assert.ok(tail.items.every(e => e.workspace_id !== "two"));
  const later = await (await get(f.handler, `/workspace-history?cursor=${encodeURIComponent(tail.checkpoint)}`)).json();
  assert.ok(later.items.some(e => e.workspace_id === "two"));
  const anchor = later.items.at(-1);
  f.sqlite.prepare("UPDATE workspace_history_events SET event_id=? WHERE sequence=?").run("0".repeat(32), anchor.sequence);
  const lost = await get(f.handler, `/workspace-history?cursor=${encodeURIComponent(later.checkpoint)}`);
  assert.equal(lost.status, 409);
  assert.equal((await lost.json()).code, "HISTORY_DIVERGED");
});

// Value: protects=both sides of a membership move and resumed evidence after clock failure;
// fails_when=only the destination is journaled or a regressed clock is treated as exact.
test("membership moves and clock regression preserve conservative count evidence", async t => {
  const f = await fixture(t);
  f.user("owner"); f.user("visitor"); f.tick(); f.workspace("left", "owner"); f.tick(); f.workspace("right", "owner"); f.tick();
  f.db.transaction(() => f.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,tenancy,joined_at) VALUES('left','visitor','user','visitor',1)").run());
  f.tick();
  f.db.transaction(() => f.sqlite.prepare("UPDATE workspace_members SET workspace_id='right' WHERE workspace_id='left' AND user_id='visitor'").run());
  const moved = f.time(); f.tick();
  const checkpoint = (await (await get(f.handler, "/workspace-history")).json()).checkpoint;
  const snapshot = (id, at) => get(f.handler, `/workspace-history/${id}?at=${encodeURIComponent(new Date(at).toISOString())}&cursor=${encodeURIComponent(checkpoint)}`);
  assert.equal((await (await snapshot("left", moved + 1)).json()).active_member_count, 1);
  assert.equal((await (await snapshot("right", moved + 1)).json()).active_member_count, 2);
  f.tick(-15);
  f.db.transaction(() => f.sqlite.prepare("UPDATE users SET status='deactivated' WHERE id='visitor'").run());
  assert.equal((await snapshot("right", moved + 1)).status, 409);
  f.tick(100);
  f.db.transaction(() => f.sqlite.prepare("UPDATE users SET status='active' WHERE id='visitor'").run());
  const repaired = f.time(); f.tick();
  assert.equal((await (await snapshot("right", repaired + 1)).json()).active_member_count, 2);
});

// Value: protects=a failed observation after COMMIT cannot report the business write as rolled back;
// fails_when=an observer failure throws after commit or an unknown commit interval becomes a count.
test("postcommit observation failure retains the mutation and refuses unsupported time boundaries", async t => {
  const f = await fixture(t);
  f.user("owner"); f.tick();
  f.sqlite.exec("CREATE TRIGGER fail_observation BEFORE UPDATE OF observed_commit_at_ms ON workspace_history_batches BEGIN SELECT RAISE(ABORT,'fixture observation refusal'); END");
  t.mock.method(console, "error", () => {});
  assert.doesNotThrow(() => f.workspace("team", "owner"));
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM workspaces").get().n, 1);
  assert.equal(f.sqlite.prepare("SELECT observed_commit_at_ms AS at FROM workspace_history_batches").get().at, null);
  f.tick();
  const checkpoint = (await (await get(f.handler, "/workspace-history")).json()).checkpoint;
  const response = await get(f.handler, `/workspace-history/team?at=${encodeURIComponent(new Date(f.time()).toISOString())}&cursor=${encodeURIComponent(checkpoint)}`);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "HISTORY_BOUNDARY_UNCERTAIN");
  const created = await get(f.handler, `/workspace-history/team?at=creation&cursor=${encodeURIComponent(checkpoint)}`);
  assert.equal((await created.json()).active_member_count, 1, "a visible committed creation still has its complete transaction count");
});

// Value: protects=new routes preserve disabled/bearer/method/read-only boundaries and cursor continuity;
// fails_when=unauthenticated history leaks or a snapshot validates a different checkpoint epoch.
test("history routes require bearer and anchored snapshot requests and never repair on reads", async t => {
  const f = await fixture(t);
  f.user("owner"); f.tick(); f.workspace("team", "owner"); f.tick();
  const route = "/workspace-history/team?at=creation";
  assert.equal((await get(f.handler, route)).status, 400);
  const page = await (await get(f.handler, "/workspace-history")).json();
  const complete = route + `&cursor=${encodeURIComponent(page.checkpoint)}`;
  const before = f.sqlite.prepare("SELECT total_changes() AS n").get().n;
  const head = await f.handler.handleAdminRequest(new Request(`http://localhost/api/admin/v1${complete}`, { method: "HEAD", headers: { Authorization: `Bearer ${env.ADMIN_API_READ_TOKEN}` } }), { env });
  assert.equal(head.status, 200); assert.equal(await head.text(), "");
  assert.equal((await f.handler.handleAdminRequest(new Request(`http://localhost/api/admin/v1${complete}`), { env })).status, 401);
  assert.equal((await f.handler.handleAdminRequest(new Request(`http://localhost/api/admin/v1${complete}`), { env: {} })).status, 404);
  assert.equal(f.sqlite.prepare("SELECT total_changes() AS n FROM workspace_history_state").get().n, before);
  f.sqlite.prepare("UPDATE workspace_history_state SET epoch=?").run("0".repeat(32));
  const stale = await get(f.handler, complete);
  assert.equal(stale.status, 409); assert.equal((await stale.json()).code, "HISTORY_DIVERGED");
});

// Value: protects=upgrading an existing install never fabricates earlier creator/count evidence;
// fails_when=current membership is backdated or old tombstones acquire invented creators.
test("migration supplies honest legacy baselines and retains existing deletion evidence", async t => {
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const folder = mkdtempSync(path.join(tmpdir(), "huddle-history-baseline-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(path.join(folder, "meta"));
  const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8"));
  journal.entries = journal.entries.filter(entry => entry.idx <= 33);
  writeFileSync(path.join(folder, "meta/_journal.json"), JSON.stringify(journal));
  for (const entry of journal.entries) copyFileSync(`drizzle/${entry.tag}.sql`, path.join(folder, `${entry.tag}.sql`));
  const sqlite = new Database(":memory:"); t.after(() => sqlite.close()); sqlite.pragma("foreign_keys = ON");
  sqlite.function("unixepoch", { varargs: true }, () => 2);
  applyMigrations(sqlite, folder);
  const schema = loader({})("src/lib/db/schema.ts");
  const db = drizzle(sqlite, { schema });
  db.insert(schema.users).values({ id: "legacy", name: "Legacy", email: "legacy@example.com", createdAt: new Date(0) }).run();
  db.insert(schema.workspaces).values({ id: "kept", slug: "kept", name: "Kept", ownerId: "legacy", createdBy: "legacy", inviteCode: "kept", createdAt: new Date(0) }).run();
  db.insert(schema.workspaceMembers).values({ workspaceId: "kept", userId: "legacy", role: "owner" }).run();
  db.insert(schema.deletedWorkspaces).values({ id: "gone", deletedAt: new Date(1000) }).run();
  applyMigrations(sqlite, "drizzle");
  const handler = loader({ "@/lib/db": { db }, "@/lib/db/schema": schema })("src/lib/admin-api/handler.ts");
  const page = await (await get(handler, "/workspace-history")).json();
  const route = (id, at) => `/workspace-history/${id}?at=${encodeURIComponent(at)}&cursor=${encodeURIComponent(page.checkpoint)}`;
  assert.equal((await get(handler, route("kept", "creation"))).status, 409);
  assert.equal((await get(handler, route("kept", "1970-01-01T00:00:01.000Z"))).status, 409);
  const kept = await (await get(handler, route("kept", "1970-01-01T00:00:02.001Z"))).json();
  assert.equal(kept.active_member_count, 1); assert.equal(kept.lifecycle_complete, false); assert.equal(kept.creator_history_complete, false);
  assert.equal(kept.first_workspace_id, null);
  const { withWorkspaceHistory, workspaceHistoryClient } = await import("../src/lib/db/workspace-history.mjs");
  const tracked = withWorkspaceHistory(drizzle(workspaceHistoryClient(sqlite), { schema }), sqlite, { now: () => 3000 });
  tracked.transaction(tx => {
    tx.insert(schema.workspaces).values({ id: "new", name: "New", slug: "new", ownerId: "legacy", createdBy: "legacy", inviteCode: "new" }).run();
    tx.insert(schema.workspaceMembers).values({ workspaceId: "new", userId: "legacy", role: "owner" }).run();
  });
  const later = await (await get(handler, "/workspace-history")).json();
  const current = await (await get(handler, `/workspace-history/new?at=creation&cursor=${encodeURIComponent(later.checkpoint)}`)).json();
  assert.equal(current.creator_history_complete, false);
  assert.equal(current.first_workspace_id, null, "a first observed post-upgrade workspace is not a proved first-ever workspace");
  assert.equal(sqlite.prepare("SELECT first_workspace_id FROM workspace_history_creators WHERE creator_id='legacy'").get().first_workspace_id, null);

  const gone = await (await get(handler, route("gone", "1970-01-01T00:00:02.001Z"))).json();
  assert.equal(gone.deleted, true); assert.equal(gone.created_by, null); assert.equal(gone.created_at, null);
  assert.equal(sqlite.pragma("foreign_key_check").length, 0);
});

// Value: protects=another supported writer's commit while waiting for a lock is not clock rollback;
// fails_when=capture time is sampled before acquiring the transaction's write lock;
// seam=controlled pause immediately before the worker's real lock operation, two real connections.
test("capture clocks start after writer lock acquisition", async t => {
  const { Worker } = await import("node:worker_threads");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { withWorkspaceHistory, workspaceHistoryClient } = await import("../src/lib/db/workspace-history.mjs");
  const folder = mkdtempSync(path.join(tmpdir(), "huddle-history-lock-"));
  const file = path.join(folder, "fixture.db");
  const sqlite = new Database(file); sqlite.pragma("journal_mode=WAL"); sqlite.pragma("busy_timeout=5000"); sqlite.pragma("foreign_keys=ON");
  applyMigrations(sqlite, "drizzle");
  const schema = loader({})("src/lib/db/schema.ts");
  const db = withWorkspaceHistory(drizzle(workspaceHistoryClient(sqlite), { schema }), sqlite);
  db.transaction(tx => {
    tx.insert(schema.users).values([{ id: "owner", name: "Owner", email: "owner@example.com" }, { id: "visitor", name: "Visitor", email: "visitor@example.com" }]).run();
    tx.insert(schema.workspaces).values({ id: "team", name: "Team", slug: "team", ownerId: "owner", createdBy: "owner", inviteCode: "team" }).run();
    tx.insert(schema.workspaceMembers).values([{ workspaceId: "team", userId: "owner", role: "owner" }, { workspaceId: "team", userId: "visitor", role: "user" }]).run();
  });
  const barrier = new SharedArrayBuffer(12), flags = new Int32Array(barrier);
  const worker = new Worker(new URL("./support/history-contention-worker.mjs", import.meta.url), { workerData: { file, barrier } });
  const completed = new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });
  t.after(async () => { await worker.terminate(); sqlite.close(); rmSync(folder, { recursive: true, force: true }); });
  assert.notEqual(Atomics.wait(flags, 0, 0, 5000), "timed-out");
  // The other call has begun, but cannot acquire its lock yet. Commit a newer
  // supported transaction before releasing its lock-acquisition operation.
  db.transaction(tx => {
    tx.update(schema.users).set({ status: "deactivated" }).where(eq(schema.users.id, "visitor")).run();
  });
  Atomics.store(flags, 1, 1); Atomics.notify(flags, 1);
  const evidence = await completed;
  assert.equal(evidence.clock_valid, 1, "writer scheduling/lock delay is not a wall-clock regression");
  assert.equal(sqlite.prepare("SELECT active_batch_id FROM workspace_history_state").get().active_batch_id, null);
});

// Value: protects=lost postcommit observations cannot erase a known newer clock boundary;
// fails_when=only observed timestamps contribute to the clock-validity watermark.
test("unobserved committed evidence still fences a later clock rollback", async t => {
  const f = await fixture(t);
  f.user("owner"); f.user("visitor"); f.tick(); f.workspace("team", "owner");
  const checkpoint = (await (await get(f.handler, "/workspace-history")).json()).checkpoint;
  f.tick(990);
  f.sqlite.exec("CREATE TRIGGER fail_observation BEFORE UPDATE OF observed_commit_at_ms ON workspace_history_batches BEGIN SELECT RAISE(ABORT,'fixture observation refusal'); END");
  t.mock.method(console, "error", () => {});
  f.db.transaction(tx => tx.insert(f.schema.workspaceMembers).values({ workspaceId: "team", userId: "visitor", role: "user" }).run());
  f.sqlite.exec("DROP TRIGGER fail_observation");
  f.tick(-500);
  f.db.transaction(() => f.sqlite.prepare("UPDATE users SET status='deactivated' WHERE id='visitor'").run());
  f.tick(500);
  const response = await get(f.handler, `/workspace-history/team?at=1970-01-01T00:00:01.750Z&cursor=${encodeURIComponent(checkpoint)}`);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "HISTORY_GAP");
});

// Value: protects=ordinary read transactions stay usable on a read-only connection and do not write;
// fails_when=history capture acquires a writer lock before discovering a mutation.
test("read-only application transactions never initialize history capture", async t => {
  const f = await fixture(t); f.user("owner");
  const changes = f.sqlite.prepare("SELECT total_changes() AS n").get().n;
  f.sqlite.pragma("query_only=ON");
  try {
    assert.equal(f.db.transaction(tx => tx.select().from(f.schema.users).all()).length, 1);
    assert.equal(f.sqlite.prepare("SELECT total_changes() AS n").get().n, changes);
  } finally { f.sqlite.pragma("query_only=OFF"); }
});

// Value: protects=nested global transactions are savepoints, not independent visible commits;
// fails_when=an inner scope publishes an observation before its outer transaction commits.
test("nested global transactions inherit outer commit evidence", async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { withWorkspaceHistory, workspaceHistoryClient } = await import("../src/lib/db/workspace-history.mjs");
  const folder = mkdtempSync(path.join(tmpdir(), "huddle-history-nested-"));
  const file = path.join(folder, "fixture.db");
  const sqlite = new Database(file); sqlite.pragma("journal_mode=WAL"); sqlite.pragma("foreign_keys=ON");
  let active = false;
  sqlite.function("unixepoch", { varargs: true }, () => active ? 2 : 1);
  applyMigrations(sqlite, "drizzle");
  const reader = new Database(file);
  t.after(() => { reader.close(); sqlite.close(); rmSync(folder, { recursive: true, force: true }); });
  const schema = loader({})("src/lib/db/schema.ts");
  const db = withWorkspaceHistory(drizzle(workspaceHistoryClient(sqlite), { schema }), sqlite, { now: () => !active ? 1000 : reader.prepare("SELECT count(*) AS n FROM workspace_members").get().n === 2 ? 3000 : 2000 });
  db.transaction(tx => {
    tx.insert(schema.users).values([{ id: "owner", name: "Owner", email: "owner@example.com" }, { id: "visitor", name: "Visitor", email: "visitor@example.com" }]).run();
    tx.insert(schema.workspaces).values({ id: "team", name: "Team", slug: "team", ownerId: "owner", createdBy: "owner", inviteCode: "team" }).run();
    tx.insert(schema.workspaceMembers).values({ workspaceId: "team", userId: "owner", role: "owner" }).run();
  });
  active = true;
  db.transaction(tx => {
    tx.insert(schema.workspaceMembers).values({ workspaceId: "team", userId: "visitor", role: "user" }).run();
    db.transaction(inner => {
      inner.update(schema.users).set({ status: "deactivated" }).where(eq(schema.users.id, "visitor")).run();
      inner.update(schema.users).set({ status: "active" }).where(eq(schema.users.id, "visitor")).run();
    });
  });
  const handler = loader({ "@/lib/db": { db }, "@/lib/db/schema": schema })("src/lib/admin-api/handler.ts");
  const checkpoint = (await (await get(handler, "/workspace-history")).json()).checkpoint;
  const response = await get(handler, `/workspace-history/team?at=1970-01-01T00:00:02.500Z&cursor=${encodeURIComponent(checkpoint)}`);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "HISTORY_BOUNDARY_UNCERTAIN");
});

// Value: protects=fluent RETURNING statements are observed and rolled-back savepoints do not lose later writes;
// fails_when=native methods escape the decorated statement or a rolled-back capture is reused.
test("fluent write statements and savepoint rollback retain exact group evidence", async t => {
  const f = await fixture(t);
  f.user("owner"); f.user("visitor"); f.user("other"); f.tick(); f.workspace("team", "owner"); f.tick();
  f.db.transaction(tx => {
    assert.throws(() => tx.transaction(inner => {
      inner.insert(f.schema.workspaceMembers).values({ workspaceId: "team", userId: "visitor", role: "user" }).run();
      throw Error("savepoint rollback");
    }), /savepoint rollback/);
    f.tick();
    tx.insert(f.schema.workspaceMembers).values({ workspaceId: "team", userId: "other", role: "user" }).run();
  });
  f.tick();
  const prepared = f.sqlite.defaultSafeIntegers(false).prepare("UPDATE users SET status=? WHERE id=? RETURNING id").bind("deactivated", "other").pluck();
  assert.equal(f.db.transaction(() => prepared.get()), "other");
  const committed = f.time(); f.tick();
  const checkpoint = (await (await get(f.handler, "/workspace-history")).json()).checkpoint;
  const response = await get(f.handler, `/workspace-history/team?at=${encodeURIComponent(new Date(committed + 1).toISOString())}&cursor=${encodeURIComponent(checkpoint)}`);
  assert.equal(response.status, 200); assert.equal((await response.json()).active_member_count, 1);
  assert.ok(f.sqlite.prepare("SELECT batch_id FROM workspace_history_events WHERE workspace_id='team'").all().every(row => row.batch_id !== null));
});
