import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

// The schema for instance settings, account status, workspace state and the
// mail outbox. Nothing reads these yet; these tests pin what the migrations
// leave behind on a new install and on an upgraded one.

const MIGRATIONS = path.resolve("drizzle");
const journal = JSON.parse(readFileSync(path.join(MIGRATIONS, "meta/_journal.json"), "utf8"));
// The last migration before this change; an upgraded install stops here.
const BEFORE = journal.entries.findIndex((entry) => entry.tag === "0023_tranquil_tony_stark");

/** A copy of drizzle/ whose journal ends at `lastIndex`, as an older release shipped it. */
function migrationsUpTo(t, lastIndex) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-migrations-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(MIGRATIONS, directory, { recursive: true });
  writeFileSync(path.join(directory, "meta/_journal.json"),
    JSON.stringify({ ...journal, entries: journal.entries.slice(0, lastIndex + 1) }));
  return directory;
}

function freshDatabase(t) {
  const sqlite = new Database(":memory:");
  t.after(() => sqlite.close());
  applyMigrations(sqlite, MIGRATIONS);
  sqlite.pragma("foreign_keys = ON");
  return sqlite;
}

const now = Math.floor(Date.now() / 1000);

/** An install on the release before this change, with a workspace, rooms, messages and pictures. */
function upgradedDatabase(t) {
  const sqlite = new Database(":memory:");
  t.after(() => sqlite.close());
  applyMigrations(sqlite, migrationsUpTo(t, BEFORE));
  sqlite.pragma("foreign_keys = ON");
  const run = (sql, ...params) => sqlite.prepare(sql).run(...params);
  run("INSERT INTO users (id, email, name, created_at) VALUES ('a', 'a@example.com', 'Alex', ?), ('b', 'b@example.com', 'Sam', ?)", now, now);
  run("INSERT INTO workspaces (id, name, slug, invite_code, owner_id, created_at) VALUES ('ws', 'Team', 'team', 'code1', 'a', ?), ('bare', 'Bare', 'bare', 'code2', 'b', ?)", now, now);
  run("INSERT INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES ('ws', 'a', 'owner', ?), ('ws', 'b', 'user', ?), ('bare', 'b', 'owner', ?)", now, now, now);
  // A personal office named like the shared room must not become the default.
  run("INSERT INTO offices (id, workspace_id, owner_id, name, sort_order, created_at) VALUES ('mine', 'ws', 'a', 'Common Room', 0, ?)", now);
  run("INSERT INTO offices (id, workspace_id, name, sort_order, created_at) VALUES ('common', 'ws', 'Common Room', 1, ?), ('theater', 'ws', 'Theater', 2, ?)", now, now);
  run("INSERT INTO office_messages (id, office_id, sender_id, content, delivery_sequence, created_at) VALUES ('om', 'common', 'a', 'hi', 1, ?)", now);
  run("INSERT INTO conversations (id, workspace_id, participant1_id, participant2_id, created_at) VALUES ('scoped', 'ws', 'a', 'b', ?), ('global', NULL, 'a', 'b', ?)", now, now);
  run("INSERT INTO messages (id, conversation_id, sender_id, content, delivery_sequence, created_at) VALUES ('dm1', 'scoped', 'a', 'x', 1, ?), ('dm2', 'global', 'a', 'y', 1, ?)", now, now);
  run(`INSERT INTO chat_images (id, uploader_id, mime, size, width, height, office_message_id, dm_message_id, position, created_at) VALUES
    ('in-room', 'a', 'image/png', 1, 1, 1, 'om', NULL, 0, ?),
    ('in-scoped-dm', 'a', 'image/png', 1, 1, 1, NULL, 'dm1', 0, ?),
    ('in-global-dm', 'a', 'image/png', 1, 1, 1, NULL, 'dm2', 0, ?),
    ('unsent', 'a', 'image/png', 1, 1, 1, NULL, NULL, 0, ?)`, now, now, now, now);
  applyMigrations(sqlite, MIGRATIONS);
  return sqlite;
}

// Found in review.
// Value: protects=an install with an old orphaned row still upgrades instead of crash-looping at start;
// fails_when=the rebuild renumbers foreign keys so an existing violation reads as new, or a backfill
// copies a dangling owner or workspace; why_new=0024 is the first rebuild of users and workspaces;
// seam=none; no_claim=repairing the orphan itself
test("an upgrade tolerates rows whose owner, workspace or room is already gone", (t) => {
  const sqlite = new Database(":memory:");
  t.after(() => sqlite.close());
  applyMigrations(sqlite, migrationsUpTo(t, BEFORE));
  // An orphan from long ago: written with foreign keys off, as old releases could.
  sqlite.pragma("foreign_keys = OFF");
  sqlite.prepare("INSERT INTO users (id, email, name, created_at) VALUES ('a', 'a@example.com', 'Alex', ?)").run(now);
  sqlite.prepare("INSERT INTO workspaces (id, name, slug, invite_code, owner_id, created_at) VALUES ('kept', 'Kept', 'kept', 'c1', 'a', ?), ('orphan', 'Orphan', 'orphan', 'c2', 'gone', ?)").run(now, now);
  // A room and a direct-message thread whose workspace is gone, each with a picture.
  sqlite.prepare("INSERT INTO offices (id, workspace_id, name, sort_order, created_at) VALUES ('lost-room', 'gone-ws', 'Common Room', 0, ?)").run(now);
  sqlite.prepare("INSERT INTO office_messages (id, office_id, sender_id, content, delivery_sequence, created_at) VALUES ('om', 'lost-room', 'a', 'hi', 1, ?)").run(now);
  sqlite.prepare("INSERT INTO conversations (id, workspace_id, participant1_id, participant2_id, created_at) VALUES ('lost-thread', 'gone-ws', 'a', 'a', ?)").run(now);
  sqlite.prepare("INSERT INTO messages (id, conversation_id, sender_id, content, delivery_sequence, created_at) VALUES ('dm', 'lost-thread', 'a', 'hi', 1, ?)").run(now);
  sqlite.prepare(`INSERT INTO chat_images (id, uploader_id, mime, size, width, height, office_message_id, dm_message_id, position, created_at) VALUES
    ('room-pic', 'a', 'image/png', 1, 1, 1, 'om', NULL, 0, ?), ('dm-pic', 'a', 'image/png', 1, 1, 1, NULL, 'dm', 0, ?)`).run(now, now);
  const before = sqlite.pragma("foreign_key_check").length;
  assert.equal(before, 3, "three pre-existing violations: the owner, the room and the thread");

  applyMigrations(sqlite, MIGRATIONS);
  const workspaces = Object.fromEntries(sqlite.prepare("SELECT id, created_by FROM workspaces").all().map((w) => [w.id, w.created_by]));
  assert.deepEqual(workspaces, { kept: "a", orphan: null }, "a dangling owner is not copied into created_by");
  const images = Object.fromEntries(sqlite.prepare("SELECT id, workspace_id FROM chat_images").all().map((i) => [i.id, i.workspace_id]));
  assert.deepEqual(images, { "room-pic": null, "dm-pic": null }, "a dangling workspace is not copied into an image");
  assert.equal(sqlite.pragma("foreign_key_check").length, before, "the old violations are still the only ones");
});

// Value: protects=every install has exactly one settings row, invite only by default;
// fails_when=the row is missing or a second one can be written; why_new=instance settings are new;
// seam=none; no_claim=recreating a deleted row at start (a later change)
test("a new install gets one settings row: invite only, admins create workspaces", (t) => {
  const sqlite = freshDatabase(t);
  const rows = sqlite.prepare("SELECT * FROM instance_settings").all();
  assert.equal(rows.length, 1);
  const [settings] = rows;
  assert.equal(settings.id, 1);
  assert.equal(settings.signup_policy, "invite_only");
  assert.equal(settings.workspace_creation, "admins", "nobody has an account yet, so nothing to keep working");
  assert.match(settings.install_id, /^[0-9a-f]{32}$/);
  assert.equal(settings.allowed_domains, "[]");
  assert.equal(settings.recreated_at, null);
  assert.throws(() => sqlite.prepare("INSERT INTO instance_settings (id, install_id, updated_at) VALUES (2, 'x', 0)").run(), /CHECK/);
});

// Value: protects=an upgrade keeps today's behaviour and fills what later changes read;
// fails_when=the data steps miss a column or pick the wrong room; why_new=these columns are new;
// seam=none; no_claim=the Public access mode, converted with the change that removes it
test("an upgraded install keeps letting everyone create workspaces and fills the new columns", (t) => {
  const sqlite = upgradedDatabase(t);
  const settings = sqlite.prepare("SELECT * FROM instance_settings").get();
  assert.equal(settings.workspace_creation, "everyone", "accounts exist, so creation stays open as before");
  assert.equal(settings.signup_policy, "invite_only");

  const workspaces = Object.fromEntries(sqlite.prepare("SELECT * FROM workspaces").all().map((w) => [w.id, w]));
  assert.equal(workspaces.ws.created_by, "a", "the owner is the best record of who created it");
  assert.equal(workspaces.ws.default_office_id, "common", "the shared Common Room, not a personal office of that name");
  assert.equal(workspaces.bare.default_office_id, null, "no shared Common Room, no default");
  assert.equal(workspaces.ws.entitlement_generation, 0);
  for (const column of ["member_limit", "notice_text", "rooms_closed_at", "suspended_at", "max_participants", "upload_quota_mb", "invite_signups_per_day", "last_active_at"]) {
    assert.equal(workspaces.ws[column], null, `${column} starts unset`);
  }

  const users = sqlite.prepare("SELECT status, instance_admin_source, signup_source, deactivated_at FROM users").all();
  assert.deepEqual(users, [
    { status: "active", instance_admin_source: null, signup_source: null, deactivated_at: null },
    { status: "active", instance_admin_source: null, signup_source: null, deactivated_at: null },
  ], "nobody is made an admin by the upgrade");

  const images = Object.fromEntries(sqlite.prepare("SELECT id, workspace_id FROM chat_images").all().map((i) => [i.id, i.workspace_id]));
  assert.deepEqual(images, { "in-room": "ws", "in-scoped-dm": "ws", "in-global-dm": null, unsent: null });
  // drizzle-kit drops ON DELETE from an added column; the migration restores it by hand.
  const reference = sqlite.pragma("foreign_key_list(chat_images)").find((fk) => fk.from === "workspace_id");
  assert.equal(reference?.on_delete, "CASCADE");
});

// Value: protects=the hosted billing side only cancels for workspaces the app really deleted;
// fails_when=a delete, or a cascade from deleting the owner, leaves no tombstone; why_new=the
// trigger is new and drizzle-kit cannot declare it; seam=none; no_claim=listing them over the API
test("deleting a workspace leaves a tombstone, also when its owner's account is deleted", (t) => {
  const sqlite = upgradedDatabase(t);
  const trigger = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'workspaces'").all();
  assert.deepEqual(trigger.map((r) => r.name).sort(), ["workspace_history_created", "workspace_history_deleted", "workspace_history_no_reuse", "workspaces_deleted_room_targets", "workspaces_tombstone"], "history and both deletion guarantees survive every migration");

  sqlite.prepare("DELETE FROM workspaces WHERE id = 'bare'").run();
  sqlite.prepare("DELETE FROM users WHERE id = 'a'").run();
  const tombstones = sqlite.prepare("SELECT id, deleted_at FROM deleted_workspaces ORDER BY id").all();
  assert.deepEqual(tombstones.map((r) => r.id), ["bare", "ws"]);
  for (const { deleted_at } of tombstones) {
    // Seconds, like every other timestamp column: not before the fixture was
    // written, and far below what a millisecond stamp would be.
    assert.ok(Number.isInteger(deleted_at) && deleted_at >= now && deleted_at < 1e11, `stamped in seconds: ${deleted_at}`);
  }
});

// Value: protects=impossible states are refused by the database, not only by the code;
// fails_when=a CHECK is lost in a table rebuild; why_new=the columns are new; seam=none;
// no_claim=the error each code path shows
test("the database refuses impossible account and workspace states", (t) => {
  const sqlite = upgradedDatabase(t);
  const refuses = (sql, ...params) => assert.throws(() => sqlite.prepare(sql).run(...params), /CHECK/, sql);
  refuses("UPDATE users SET status = 'pending' WHERE id = 'a'");
  refuses("UPDATE users SET instance_admin_source = 'upgrade' WHERE id = 'a'");
  refuses("UPDATE users SET signup_source = 'magic' WHERE id = 'a'");
  refuses("UPDATE workspaces SET member_limit = 0 WHERE id = 'ws'");
  refuses("UPDATE workspaces SET max_participants = 0 WHERE id = 'ws'");
  refuses("UPDATE workspaces SET upload_quota_mb = 0 WHERE id = 'ws'");
  refuses("UPDATE workspaces SET invite_signups_per_day = 0 WHERE id = 'ws'");
  refuses("UPDATE workspaces SET notice_text = ? WHERE id = 'ws'", "x".repeat(141));
  sqlite.prepare("UPDATE workspaces SET notice_text = ? WHERE id = 'ws'").run("x".repeat(140));
  refuses("UPDATE instance_settings SET signup_policy = 'everyone'");
  refuses("UPDATE instance_settings SET workspace_creation = 'nobody'");
});

// Value: protects=two dismissals at once both stick and deleting the account removes them;
// fails_when=notices are stored as one rewritten list; why_new=notices are new; seam=none;
// no_claim=the callouts that use them
test("a dismissed notice is one row per person and notice", (t) => {
  const sqlite = upgradedDatabase(t);
  const dismiss = sqlite.prepare("INSERT INTO user_notices (user_id, notice, seen_at) VALUES (?, ?, ?)");
  dismiss.run("a", "instance-admin", now);
  dismiss.run("a", "public-access-removed", now);
  assert.throws(() => dismiss.run("a", "instance-admin", now), /UNIQUE|PRIMARY/);
  sqlite.prepare("DELETE FROM users WHERE id = 'a'").run();
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM user_notices").get().n, 0);
});

// Value: protects=a call day is recorded once per workspace and day; fails_when=the key is
// not unique; why_new=activity is new; seam=none; no_claim=the participants route writing it
test("a workspace's call days are one row per UTC day", (t) => {
  const sqlite = upgradedDatabase(t);
  const record = sqlite.prepare("INSERT OR IGNORE INTO workspace_call_days (workspace_id, day) VALUES (?, ?)");
  record.run("ws", "2026-11-15");
  record.run("ws", "2026-11-15");
  record.run("ws", "2026-11-16");
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM workspace_call_days").get().n, 2);
});

// Added by a coverage audit.
// Value: protects=removing a default room, a creator's account or a sign-up workspace clears the
// reference and keeps the row that held it; fails_when=one of the new references loses ON DELETE
// SET NULL, so deleting the Common Room or an account fails or takes a workspace with it;
// why_new=no test deletes what workspaces.default_office_id, created_by or users.signup_workspace_id
// point at; seam=none; no_claim=what the app does once a default room is gone (nothing reads it yet)
test("deleting a default room, a creator or a sign-up workspace clears the reference, not the row", (t) => {
  const sqlite = upgradedDatabase(t);
  const workspace = (id) => sqlite.prepare("SELECT id, created_by, default_office_id FROM workspaces WHERE id = ?").get(id);

  // An admin deletes the Common Room: the workspace stays, with no default.
  sqlite.prepare("DELETE FROM offices WHERE id = 'common'").run();
  assert.deepEqual(workspace("ws"), { id: "ws", created_by: "a", default_office_id: null });

  // Ownership handed over, then the creator's account deleted: the workspace stays.
  sqlite.prepare("UPDATE workspaces SET owner_id = 'b' WHERE id = 'ws'").run();
  sqlite.prepare("DELETE FROM users WHERE id = 'a'").run();
  assert.deepEqual(workspace("ws"), { id: "ws", created_by: null, default_office_id: null });

  // The workspace whose invite created an account goes: the account stays, its call days go.
  sqlite.prepare("UPDATE users SET signup_workspace_id = 'bare' WHERE id = 'b'").run();
  sqlite.prepare("INSERT INTO workspace_call_days (workspace_id, day) VALUES ('bare', '2026-11-15'), ('ws', '2026-11-15')").run();
  sqlite.prepare("DELETE FROM workspaces WHERE id = 'bare'").run();
  assert.equal(sqlite.prepare("SELECT signup_workspace_id FROM users WHERE id = 'b'").get().signup_workspace_id, null);
  assert.deepEqual(sqlite.prepare("SELECT workspace_id FROM workspace_call_days").all(), [{ workspace_id: "ws" }]);
});
