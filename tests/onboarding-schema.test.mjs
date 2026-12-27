import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

function upgradeFixture(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "onboarding-upgrade-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync("drizzle", directory, { recursive: true });
  const journal = JSON.parse(readFileSync(path.join(directory, "meta/_journal.json"), "utf8"));
  const previous = journal.entries.findIndex((entry) => entry.tag === "0028_white_cammi");
  assert.ok(previous >= 0);
  writeFileSync(path.join(directory, "meta/_journal.json"), JSON.stringify({ ...journal, entries: journal.entries.slice(0, previous + 1) }));
  const sqlite = new Database(":memory:");
  t.after(() => sqlite.close());
  applyMigrations(sqlite, directory);
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(`
    INSERT INTO users(id,email,name,created_at) VALUES ('owner','owner@example.com','Owner',1), ('member','member@example.com','Member',1);
    INSERT INTO workspaces(id,name,slug,invite_code,owner_id,access_mode,created_at) VALUES ('public','Public team','public-team','keep-code','owner','public',1),('private','Private team','private-team','private-code','member','invite_only',1);
    INSERT INTO workspace_members(workspace_id,user_id,role,tenancy,joined_at) VALUES ('public','owner','owner','tenant',1),('public','member','user','visitor',1),('private','member','owner','tenant',1);
    INSERT INTO offices(id,workspace_id,name,sort_order,created_at) VALUES ('common','public','Common Room',0,1);
    INSERT INTO office_messages(id,office_id,sender_id,content,delivery_sequence,created_at) VALUES ('message','common','owner','Preserve history',1,1);
    INSERT INTO user_notices(user_id,notice,seen_at) VALUES ('owner','old-notice',1);
    INSERT INTO mail_outbox(id,kind,to_address,subject,text_body,created_at) VALUES ('mail','invite','member@example.com','Invite','Keep queued mail',1);
  `);
  return sqlite;
}

// Value: protects=Public conversion preserves the real office and invite, including cascade guarantees;
// fails_when=a rebuild drops children/triggers or conversion forgets its provenance; seam=real migrations;
// no_claim=rendered notices or first-team membership writers.
test("Public conversion is durable and preserves existing workspace data on replay", (t) => {
  const sqlite = upgradeFixture(t);
  const before = Object.fromEntries(["workspace_members", "offices", "office_messages", "mail_outbox", "user_notices"].map((table) => [table, sqlite.prepare(`SELECT * FROM ${table}`).all()]));
  applyMigrations(sqlite, path.resolve("drizzle"));
  // Added since, and drawn at random for a room from before it (tests/wallpapers.test.mjs).
  const walls = new Map(sqlite.prepare("SELECT id, wallpaper FROM offices").all().map(({ id, wallpaper }) => [id, wallpaper]));
  before.offices = before.offices.map((office) => ({ ...office, wallpaper: walls.get(office.id) }));
  assert.deepEqual(sqlite.prepare("SELECT id,access_mode,public_conversion_version,first_team_pending,invite_code FROM workspaces ORDER BY id").all(), [
    { id: "private", access_mode: "invite_only", public_conversion_version: null, first_team_pending: 0, invite_code: "private-code" },
    { id: "public", access_mode: "invite_only", public_conversion_version: 1, first_team_pending: 0, invite_code: "keep-code" },
  ]);
  for (const table of ["workspace_members", "offices", "office_messages"]) assert.deepEqual(sqlite.prepare(`SELECT * FROM ${table}`).all(), before[table]);
  assert.equal(sqlite.prepare("SELECT text_body FROM mail_outbox WHERE id='mail'").get().text_body, "Keep queued mail");
  assert.equal(sqlite.prepare("SELECT notice FROM user_notices").get().notice, "old-notice");
  assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
  assert.equal(sqlite.pragma("integrity_check", { simple: true }), "ok");
  applyMigrations(sqlite, path.resolve("drizzle"));
  assert.equal(sqlite.prepare("SELECT public_conversion_version FROM workspaces WHERE id='public'").get().public_conversion_version, 1);
  sqlite.prepare("DELETE FROM users WHERE id='owner'").run();
  assert.ok(sqlite.prepare("SELECT 1 FROM deleted_workspaces WHERE id='public'").get());
  assert.ok(sqlite.prepare("SELECT 1 FROM pending_deleted_workspace_rooms WHERE office_id='common'").get());
});

// Value: protects=account/workspace deletion clears private dismissal and invite receipt payloads;
// fails_when=an added nullable FK loses its deletion action; seam=real SQLite foreign keys.
test("new onboarding rows have safe defaults, unique identities and deletion cascades", (t) => {
  const sqlite = upgradeFixture(t);
  applyMigrations(sqlite, path.resolve("drizzle"));
  sqlite.exec(`
    INSERT INTO user_notices(user_id,notice,workspace_id,seen_at) VALUES ('owner','public-conversion:1:public','public',1);
    INSERT INTO invite_receipts(sender_id,workspace_id,operation_id,payload_hash,result_json,created_at,expires_at) VALUES ('owner','public','v1.1.uuid','hash','{}',1,100);
    INSERT INTO refusal_events(id,workspace_id,requester_id,utc_day,attempted_at,expires_at) VALUES ('event','public','member','2026-01-01',1,100);
  `);
  assert.throws(() => sqlite.exec("INSERT INTO refusal_events(id,workspace_id,requester_id,utc_day,attempted_at,expires_at) VALUES ('duplicate','public','member','2026-01-01',1,100)"), /UNIQUE/);
  sqlite.prepare("DELETE FROM workspaces WHERE id='public'").run();
  for (const table of ["invite_receipts", "refusal_events"]) assert.equal(sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  assert.deepEqual(sqlite.prepare("SELECT notice FROM user_notices").all(), [{ notice: "old-notice" }]);
  assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
});

// Value: protects=digest mail cannot bypass its admission policy, or be duplicated as a new outbox row;
// fails_when=trusted metadata is missing or generic mail loses backwards-compatible defaults.
test("digest mail requires notification metadata and retains a separate durable clock", (t) => {
  const sqlite = upgradeFixture(t);
  applyMigrations(sqlite, path.resolve("drizzle"));
  assert.equal(sqlite.prepare("SELECT delivery_policy FROM mail_outbox WHERE id='mail'").get().delivery_policy, "standard");
  assert.ok(sqlite.prepare("SELECT 1 FROM digest_meta WHERE id=1").get());
  assert.throws(() => sqlite.exec("INSERT INTO mail_outbox(id,kind,to_address,subject,text_body,delivery_policy,created_at) VALUES ('unsafe','notification','a@example.com','x','x','owner_refusals',1)"), /CHECK/);
  sqlite.exec("INSERT INTO digest_notifications(id,owner_id,next_eligible_at,expires_at,created_at) VALUES ('digest','owner',1,100,1)");
  sqlite.exec("INSERT INTO mail_outbox(id,kind,to_address,subject,text_body,delivery_policy,digest_id,created_at) VALUES ('safe','notification','a@example.com','x','x','owner_refusals','digest',1)");
  assert.throws(() => sqlite.exec("INSERT INTO mail_outbox(id,kind,to_address,subject,text_body,delivery_policy,digest_id,created_at) VALUES ('second','notification','a@example.com','x','x','owner_refusals','digest',1)"), /UNIQUE/);
  sqlite.prepare("DELETE FROM digest_notifications WHERE id='digest'").run();
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM mail_outbox WHERE id='safe'").get().n, 0);
  assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
});
