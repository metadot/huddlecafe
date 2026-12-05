import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateProduction } from "../scripts/migrate-production.mjs";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

const root = process.cwd();
const packageVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;

// What a correctly configured app container receives; the domain variables reach only Caddy.
const validStartEnv = {
  NODE_ENV: "production",
  LIVEKIT_API_KEY: "APIq83Jd0aZ1",
  LIVEKIT_API_SECRET: "0f7c2e9d4b1a8c3e6f5d2b9a7c4e1f8d0b3a6c9e2f5d8b1a",
  APP_URL: "https://office.acme.io",
  LIVEKIT_URL: "wss://livekit.acme.io",
  SMTP_HOST: "smtp.resend.com",
  SMTP_FROM: "noreply@acme.io",
  INSTANCE_ADMINS: "ops@acme.io",
};

async function legacyChatFixture(t) {
  const fixture = legacyDatabase(t);
  const journal = JSON.parse(readFileSync(path.join(root, "drizzle/meta/_journal.json"), "utf8"));
  journal.entries = journal.entries.filter((entry) => entry.idx < 4);
  writeFileSync(path.join(fixture.legacyMigrations, "meta/_journal.json"), JSON.stringify(journal));
  await migrateProduction({ dbPath: fixture.dbPath, migrationsFolder: fixture.legacyMigrations });
  const sqlite = new Database(fixture.dbPath);
  sqlite.exec(`
    INSERT INTO users (id,email,name,created_at) VALUES
      ('a','a@example.com','Alex',1),('b','b@example.com','Sam',1),('c','c@example.com','Other',1);
    INSERT INTO workspaces (id,name,invite_code,owner_id,created_at) VALUES ('ws','Team','chat-code','a',1);
    INSERT INTO workspace_members (workspace_id,user_id,role,joined_at) VALUES ('ws','a','owner',1),('ws','b','user',1);
    INSERT INTO offices (id,workspace_id,name,created_at) VALUES ('office','ws','Project room',1);
    INSERT INTO conversations (id,participant1_id,participant2_id,last_message_at,created_at) VALUES
      ('thread-a','a','b',99,1),('thread-b','b','a',1,2),('thread-z','a','c',NULL,1);
    INSERT INTO messages (id,conversation_id,sender_id,content,read_at,created_at) VALUES
      ('z-last','thread-b','b','Latest message',NULL,2),
      ('b-tie','thread-a','a','Already read',5,1),
      ('a-tie','thread-b','b','Unread message',NULL,1);
  `);
  sqlite.close();
  return fixture;
}

// Value: protects=the slug backfill gives every pre-existing workspace a unique, URL-safe
// slug, whatever its name or id, so the unique index builds and the migration commits;
// fails_when=a duplicate name, a name that collides with another row's disambiguated slug,
// a non-slug-safe id, or an unslugifiable name makes CREATE UNIQUE INDEX fail and rolls the
// whole migration back; why_new=0006 is the first migration to derive a key from user text;
// seam=none; no_claim=slugs chosen by the app after this migration
test("the slug backfill survives duplicate names, odd ids and unslugifiable names", async (t) => {
  const { directory, dbPath } = await legacyChatFixture(t);
  const previous = path.join(directory, "before-slugs");
  cpSync(path.join(root, "drizzle"), previous, { recursive: true });
  const journalPath = path.join(previous, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter((entry) => entry.idx < 6);
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrateProduction({ dbPath, migrationsFolder: previous });

  const sqlite = new Database(dbPath);
  t.after(() => sqlite.close());
  // "Foo"/"Foo" both want foo, and the loser's old disambiguation landed on
  // "foo-123", which "Foo 123" already holds.
  const rows = [
    ["0xAAA", "Foo"],
    ["0x123", "Foo"],
    ["0xBBB", "Foo 123"],
    ["0xCCC", "Foo"],
    ["ws_1", "🚀"],
    ["a/b", "Équipe Café"],
    ["0x", "···"],
    ["0xDDD", "Workspace 1"],
    // Ids with runs of hyphens: replace() is non-overlapping, so one collapse
    // pass leaves "--" behind and breaks the separator the disambiguation
    // relies on. The long one also checks the fallback is bounded first.
    ["foo---5", "🙈"],
    [`foo${"-".repeat(200)}9`, "🙈"],
    ["a".repeat(100), "🙈"],
    // A 48-character slug whose 36th character is the hyphen: truncating to 36
    // would leave a trailing one and produce "---" once the suffix is added.
    ["0xF01", `${"a".repeat(35)} ${"b".repeat(12)}`],
    ["0xF02", `${"a".repeat(35)} ${"b".repeat(12)}`],
    // Ids differing only by case: exactly one of them keeps the plain slug.
    ["Crew", "🛟"],
    ["crew", "🛟"],
    // A name that slugifies to another workspace's id would capture every old
    // link to it, because slugs are resolved before ids.
    ["squad", "🛟"],
    ["0xEEE", "Squad"],
  ];
  const insert = sqlite.prepare("INSERT INTO workspaces (id,name,invite_code,owner_id,created_at) VALUES (?,?,?,'a',1)");
  for (const [id, name] of rows) insert.run(id, name, `code-${id}`);
  sqlite.close();

  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });

  const after = new Database(dbPath);
  t.after(() => after.close());
  const slugs = after.prepare("SELECT id,name,slug FROM workspaces").all();
  assert.equal(slugs.length, rows.length + 1, "every workspace survived");
  for (const row of slugs) {
    assert.notEqual(row.slug, "", `${row.id} has a slug`);
    assert.match(row.slug, /^[a-z0-9]+(?:-{1,2}[a-z0-9]+)*$/, `${row.id} slug is URL-safe: ${row.slug}`);
  }
  assert.equal(new Set(slugs.map((row) => row.slug)).size, slugs.length, "slugs are unique");
  for (const row of slugs) {
    assert.ok(row.slug.length <= 48, `${row.id} slug fits the column: ${row.slug}`);
  }
  // The first row with a given name keeps the clean slug.
  assert.equal(slugs.find((row) => row.id === "ws").slug, "team");
  assert.equal(slugs.find((row) => row.id === "0xAAA").slug, "foo");
  assert.equal(slugs.find((row) => row.id === "0xBBB").slug, "foo-123");
  // The id's owner keeps the plain form; the workspace merely named "Squad"
  // gets out of the way so /workspace/squad keeps resolving to the same place.
  assert.equal(slugs.find((row) => row.id === "squad").slug, "squad");
  assert.notEqual(slugs.find((row) => row.id === "0xEEE").slug, "squad");
  // No slug may be exactly another workspace's id: resolveWorkspace tries
  // slugs first, so that slug would answer for the other workspace's old
  // links. The comparison is exact because URL matching is. An id written to
  // spell out the generated "name--<rowid>" form is the documented residue
  // (see the migration) and is deliberately not in this fixture.
  for (const row of slugs) {
    const shadowed = slugs.find((other) => other.id !== row.id && other.id === row.slug);
    assert.equal(shadowed, undefined, `${row.id} slug does not shadow ${shadowed?.id}'s id`);
  }
  // Exactly one of a pair of case-variant ids keeps the plain slug.
  assert.equal(slugs.filter((row) => row.slug === "crew").length, 1);
  assert.equal(
    after.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name='workspaces_slug_unique'").get().n,
    1,
    "the unique index was created, so the migration committed"
  );
});

// Value: protects=lossless duplicate merging, stable delivery order and old DM links; fails_when=upgrade drops IDs/read state or aliases; why_new=old fixtures have no chat rows; seam=none; no_claim=real production data or UI behavior
test("office chat migration preserves duplicate DM history and old links", async (t) => {
  const { dbPath } = await legacyChatFixture(t);
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });
  const sqlite = new Database(dbPath);
  t.after(() => sqlite.close());
  assert.deepEqual(sqlite.prepare("SELECT id,participant1_id,participant2_id,last_message_at,last_message_sequence FROM conversations ORDER BY id").all(), [
    { id: "thread-a", participant1_id: "a", participant2_id: "b", last_message_at: 2, last_message_sequence: 3 },
    { id: "thread-z", participant1_id: "a", participant2_id: "c", last_message_at: null, last_message_sequence: null },
  ]);
  assert.deepEqual(sqlite.prepare("SELECT id,conversation_id,content,read_at FROM messages ORDER BY sequence").all(), [
    { id: "a-tie", conversation_id: "thread-a", content: "Unread message", read_at: null },
    { id: "b-tie", conversation_id: "thread-a", content: "Already read", read_at: 5 },
    { id: "z-last", conversation_id: "thread-a", content: "Latest message", read_at: null },
  ]);
  assert.deepEqual(sqlite.prepare("SELECT old_id,conversation_id FROM conversation_aliases").all(), [
    { old_id: "thread-b", conversation_id: "thread-a" },
  ]);
  assert.throws(() => sqlite.prepare("INSERT INTO conversations (id,participant1_id,participant2_id,created_at) VALUES ('reverse','b','a',3)").run(), /UNIQUE|CHECK/);
  for (const table of ["office_messages", "office_message_reads", "message_send_keys"]) {
    assert.equal(sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  }
  assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
  assert.deepEqual(sqlite.prepare("SELECT delivery_sequence FROM messages ORDER BY sequence").all().map((m) => m.delivery_sequence), [1, 2, 3]);
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages").get().n, 3);
});

// Value: protects=chat upgrade failure leaves original rows and migration history usable; fails_when=merge or rebuild commits before an FK error; why_new=generic rollback has no duplicate chat rows; seam=none; no_claim=live deployment acceptance
test("office chat migration rolls back a failed merge without losing legacy data", async (t) => {
  const { directory, dbPath } = await legacyChatFixture(t);
  const broken = path.join(directory, "chat-broken");
  cpSync(path.join(root, "drizzle"), broken, { recursive: true });
  const journal = JSON.parse(readFileSync(path.join(broken, "meta/_journal.json"), "utf8"));
  const newest = journal.entries.at(-1);
  const sqlPath = path.join(broken, `${newest.tag}.sql`);
  writeFileSync(sqlPath, readFileSync(sqlPath, "utf8") + "\n--> statement-breakpoint\nINSERT INTO sessions (id,user_id,expires_at,created_at) VALUES ('invalid','missing',1,1);");
  await assert.rejects(migrateProduction({ dbPath, migrationsFolder: broken }), /foreign key/);
  const sqlite = new Database(dbPath);
  t.after(() => sqlite.close());
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM conversations").get().n, 3);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages").get().n, 3);
  assert.equal(sqlite.prepare("SELECT conversation_id FROM messages WHERE id='a-tie'").get().conversation_id, "thread-b");
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get().n, 4);
});

// Value: protects=local ordering backfill preserves interleaved private and office histories, receipts and retry keys;
// fails_when=an upgrade leaks global gaps, resets read state, or loses idempotency records;
// why_new=the legacy merge fixture has only one populated target; seam=none;
// no_claim=actual production data or filesystem outage recovery
test("local delivery migration partitions existing counters without changing chat data", async (t) => {
  const { directory, dbPath } = await legacyChatFixture(t);
  const previous = path.join(directory, "before-local-order");
  cpSync(path.join(root, "drizzle"), previous, { recursive: true });
  const journalPath = path.join(previous, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter((entry) => entry.idx < 5);
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrateProduction({ dbPath, migrationsFolder: previous });
  const sqlite = new Database(dbPath);
  t.after(() => sqlite.close());
  sqlite.exec(`
    INSERT INTO messages (id,conversation_id,sender_id,content,created_at) VALUES
      ('other','thread-z','c','Other target',3),('later','thread-a','a','Later target',4);
    INSERT INTO offices (id,workspace_id,name,created_at) VALUES ('second-office','ws','Second office',1);
    INSERT INTO office_messages (id,office_id,sender_id,content,created_at) VALUES
      ('room-one','office','a','One',1),('room-other','second-office','a','Other',2),('room-two','office','a','Two',3);
    INSERT INTO office_message_reads (user_id,message_id,read_at) VALUES ('b','room-one',5);
    INSERT INTO message_send_keys (sender_id,client_send_id,dm_message_id,office_message_id) VALUES
      ('a','existing-dm-key','later',NULL),('a','existing-office-key',NULL,'room-two');
  `);
  const before = sqlite.prepare("SELECT id,sequence,conversation_id,content,read_at FROM messages ORDER BY sequence").all();
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });
  assert.deepEqual(sqlite.prepare("SELECT id,sequence,conversation_id,content,read_at FROM messages ORDER BY sequence").all(), before);
  assert.deepEqual(sqlite.prepare("SELECT delivery_sequence FROM messages WHERE conversation_id='thread-a' ORDER BY sequence").all().map((m) => m.delivery_sequence), [1, 2, 3, 4]);
  assert.equal(sqlite.prepare("SELECT delivery_sequence FROM messages WHERE id='other'").get().delivery_sequence, 1);
  assert.deepEqual(sqlite.prepare("SELECT delivery_sequence FROM office_messages WHERE office_id='office' ORDER BY sequence").all().map((m) => m.delivery_sequence), [1, 2]);
  assert.equal(sqlite.prepare("SELECT delivery_sequence FROM office_messages WHERE id='room-other'").get().delivery_sequence, 1);
  assert.equal(sqlite.prepare("SELECT read_at FROM office_message_reads WHERE message_id='room-one'").get().read_at, 5);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_send_keys").get().n, 2);
  assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });
  assert.equal(sqlite.prepare("SELECT delivery_sequence FROM messages WHERE id='later'").get().delivery_sequence, 4);
});

function legacyDatabase(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-prod-migrate-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  // Migrate up to 0001 only, like a database deployed before the role change.
  const legacyMigrations = path.join(directory, "drizzle-legacy");
  cpSync(path.join(root, "drizzle"), legacyMigrations, { recursive: true });
  const journalPath = path.join(legacyMigrations, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter((entry) => entry.idx < 2);
  writeFileSync(journalPath, JSON.stringify(journal));

  const dbPath = path.join(directory, "data", "dropin.db");
  return { directory, dbPath, legacyMigrations };
}

// The number of migrations a legacy database has applied (its trimmed journal).
function legacyAppliedCount(legacyMigrations) {
  const journal = JSON.parse(
    readFileSync(path.join(legacyMigrations, "meta", "_journal.json"), "utf8")
  );
  return journal.entries.length;
}

const backups = (dbPath) =>
  readdirSync(path.dirname(dbPath)).filter(
    (name) => name.startsWith("dropin.db.pre-") && !/-(wal|shm)$/.test(name)
  );

// Added after a pre-landing review.
// Value: protects=production takes a consistent copy of the database before applying pending migrations;
// fails_when=the backup step is removed or runs after migrate(); why_new=the entrypoint migrated with no
// copy; seam=none; no_claim=off-server backup retention (local file only)
test("pending migrations are applied after a pre-migration backup", async (t) => {
  const { dbPath, legacyMigrations } = legacyDatabase(t);

  // Deploy the old schema and store a legacy member.
  await migrateProduction({ dbPath, migrationsFolder: legacyMigrations });
  const sqlite = new Database(dbPath);
  sqlite.exec(`
    INSERT INTO users (id, email, name, created_at) VALUES ('u', 'u@example.com', 'U', 1);
    INSERT INTO workspaces (id, name, invite_code, owner_id, created_at) VALUES ('ws', 'W', 'c', 'u', 1);
    INSERT INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES ('ws', 'u', 'member', 1);
  `);
  sqlite.close();
  assert.deepEqual(backups(dbPath), [], "a fresh database has nothing to back up");

  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });

  const [backup] = backups(dbPath);
  assert.ok(backup, "a backup is written before 0002 runs");
  const before = new Database(path.join(path.dirname(dbPath), backup), { readonly: true });
  assert.equal(before.prepare("SELECT role FROM workspace_members").get().role, "member");
  before.close();

  const after = new Database(dbPath, { readonly: true });
  assert.equal(after.prepare("SELECT role FROM workspace_members").get().role, "user");
  after.close();

  // Nothing pending: no further backups on later container starts.
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });
  assert.equal(backups(dbPath).length, 1);
});

// Added after a pre-landing review.
// Value: protects=a brand-new database migrates without writing an empty backup; fails_when=backups are
// taken on every start or for empty databases; why_new=new behavior; seam=none; no_claim=none beyond protects
test("a new database is migrated without a backup", async (t) => {
  const { dbPath } = legacyDatabase(t);
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });
  assert.deepEqual(backups(dbPath), []);
  const journal = JSON.parse(readFileSync(path.join(root, "drizzle", "meta", "_journal.json"), "utf8"));
  const sqlite = new Database(dbPath, { readonly: true });
  assert.equal(
    sqlite.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get().n,
    journal.entries.length
  );
  sqlite.close();
});

// Added after a pre-landing review.
// Value: protects=a crash-looping container writes one backup per release, not one per restart;
// fails_when=backups are named by time only; why_new=restart loops re-ran the backup; seam=none;
// no_claim=Docker restart policy
test("a migration that keeps failing is backed up only once", async (t) => {
  const { directory, dbPath, legacyMigrations } = legacyDatabase(t);
  await migrateProduction({ dbPath, migrationsFolder: legacyMigrations });

  // A copy of the real migrations whose newest migration always fails.
  const broken = path.join(directory, "drizzle-broken");
  cpSync(path.join(root, "drizzle"), broken, { recursive: true });
  const journal = JSON.parse(readFileSync(path.join(broken, "meta", "_journal.json"), "utf8"));
  const newest = journal.entries[journal.entries.length - 1];
  writeFileSync(path.join(broken, `${newest.tag}.sql`), "SELECT * FROM no_such_table;");

  t.mock.method(console, "log", () => {});
  await assert.rejects(migrateProduction({ dbPath, migrationsFolder: broken }));
  await assert.rejects(migrateProduction({ dbPath, migrationsFolder: broken }));
  assert.equal(backups(dbPath).length, 1);
  assert.match(backups(dbPath)[0], new RegExp(`pre-${newest.tag}$`));
});

// Added after a pre-landing review.
// Value: protects=the backup decision follows drizzle's rule (journal entries newer than the last applied
// migration), not row counts; fails_when=an extra applied row hides a pending migration; why_new=count
// heuristic; seam=none; no_claim=none beyond protects
test("pending migrations are detected by timestamp, not by count", async (t) => {
  const { dbPath, legacyMigrations } = legacyDatabase(t);
  await migrateProduction({ dbPath, migrationsFolder: legacyMigrations });
  // An extra applied row (say, from an abandoned branch) older than 0002.
  const sqlite = new Database(dbPath);
  sqlite.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('abandoned', 1)").run();
  sqlite.close();

  t.mock.method(console, "log", () => {});
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });
  assert.equal(backups(dbPath).length, 1, "0002 is still pending, so it is backed up first");
});

/** A copy of the real migrations plus one extra migration with the given SQL. */
function withExtraMigration(directory, tag, sql, offsetMs = 1000) {
  const folder = path.join(directory, `drizzle-${tag}`);
  cpSync(path.join(root, "drizzle"), folder, { recursive: true });
  const journalPath = path.join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const last = journal.entries[journal.entries.length - 1];
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + offsetMs, tag });
  writeFileSync(journalPath, JSON.stringify(journal));
  writeFileSync(path.join(folder, `${tag}.sql`), sql);
  return folder;
}

// Added after a pre-landing review.
// Value: protects=rebuilding a parent table in a migration keeps its child rows; fails_when=migrations
// run with foreign keys on, so DROP TABLE cascade-deletes sessions/memberships; why_new=drizzle's
// in-transaction PRAGMA foreign_keys=OFF is a no-op; seam=none; no_claim=none beyond protects
test("rebuilding a parent table keeps child rows", async (t) => {
  const { directory, dbPath } = legacyDatabase(t);
  t.mock.method(console, "log", () => {});
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });
  const sqlite = new Database(dbPath);
  sqlite.exec(`
    INSERT INTO users (id, email, name, created_at) VALUES ('u', 'u@example.com', 'U', 1);
    INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('s', 'u', 9999999999, 1);
  `);
  const userTable = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get().sql;
  const triggers = sqlite.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all();
  sqlite.close();

  const rebuild = withExtraMigration(directory, "0099_rebuild_users", [
    ...triggers.map(({ name }) => `DROP TRIGGER "${name}";`),
    userTable.replace(/CREATE TABLE\s+["`]?users["`]?/i, 'CREATE TABLE "__new_users"').replaceAll('"users".', '"__new_users".').replaceAll('`users`.', '`__new_users`.').replace(/\busers\./g, '__new_users.'),
    "INSERT INTO `__new_users` SELECT * FROM `users`;",
    "DROP TABLE `users`;",
    "ALTER TABLE `__new_users` RENAME TO `users`;",
    ...triggers.map(({ sql }) => sql),
  ].join("--> statement-breakpoint\n"));
  await migrateProduction({ dbPath, migrationsFolder: rebuild });

  const after = new Database(dbPath, { readonly: true });
  assert.equal(after.prepare("SELECT count(*) AS n FROM sessions").get().n, 1);
  assert.deepEqual(after.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").all().map(row => row.name), triggers.map(row => row.name).sort());
  after.close();
});

// Added after a pre-landing review.
// Value: protects=a migration that leaves dangling references fails loudly instead of booting on bad
// data; fails_when=the foreign key check after migrating is dropped; why_new=foreign keys are now off
// while migrating; seam=none; no_claim=none beyond protects
test("a migration that breaks foreign keys fails", async (t) => {
  const { directory, dbPath } = legacyDatabase(t);
  t.mock.method(console, "log", () => {});
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });
  const orphan = withExtraMigration(
    directory,
    "0099_orphan_session",
    "INSERT INTO `sessions` (`id`, `user_id`, `expires_at`, `created_at`) VALUES ('s', 'nobody', 1, 1);"
  );
  await assert.rejects(migrateProduction({ dbPath, migrationsFolder: orphan }), /foreign key/);

  // Nothing from the failed migration was committed.
  const after = new Database(dbPath, { readonly: true });
  assert.equal(after.prepare("SELECT count(*) AS n FROM sessions").get().n, 0);
  const journal = JSON.parse(readFileSync(path.join(root, "drizzle", "meta", "_journal.json"), "utf8"));
  assert.equal(
    after.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get().n,
    journal.entries.length,
    "the failed migration is not recorded as applied"
  );
  after.close();
});

// Added after a pre-landing review.
// Value: protects=only a completed backup ever appears under the final name, so a later start never
// trusts a half-written copy; fails_when=the backup is written straight to its final name; why_new=
// existence alone was the check; seam=none; no_claim=disk-full behavior
test("a backup that fails to write leaves no final backup behind", async (t) => {
  const { dbPath, legacyMigrations } = legacyDatabase(t);
  t.mock.method(console, "log", () => {});
  await migrateProduction({ dbPath, migrationsFolder: legacyMigrations });
  const journal = JSON.parse(readFileSync(path.join(root, "drizzle", "meta", "_journal.json"), "utf8"));
  const finalPath = `${dbPath}.pre-${journal.entries[journal.entries.length - 1].tag}`;
  // Block the temporary file so the backup write fails.
  mkdirSync(`${finalPath}.partial`);

  await assert.rejects(migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") }));
  assert.equal(existsSync(finalPath), false, "no backup is published");
  const sqlite = new Database(dbPath, { readonly: true });
  assert.equal(sqlite.prepare("SELECT role FROM workspace_members LIMIT 1").get(), undefined);
  assert.equal(
    sqlite.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get().n,
    legacyAppliedCount(legacyMigrations),
    "the migration did not run without its backup"
  );
  sqlite.close();
});

// Added after a pre-landing review.
// Value: protects=applyMigrations leaves the connection's foreign-key setting as it found it, after
// success and after a rollback; fails_when=the pragma isn't restored, so the dev app keeps running
// without enforcement on that connection; why_new=checked only on a fresh connection; seam=none;
// no_claim=none beyond protects
test("migrating restores the connection's foreign key setting", (t) => {
  const { directory, dbPath } = legacyDatabase(t);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  t.after(() => sqlite.close());

  assert.equal(sqlite.pragma("foreign_keys", { simple: true }), 1);
  applyMigrations(sqlite, path.join(root, "drizzle"));
  assert.equal(sqlite.pragma("foreign_keys", { simple: true }), 1, "back on after success");

  const orphan = withExtraMigration(
    directory,
    "0099_orphan_session",
    "INSERT INTO `sessions` (`id`, `user_id`, `expires_at`, `created_at`) VALUES ('s', 'nobody', 1, 1);"
  );
  assert.throws(() => applyMigrations(sqlite, orphan), /foreign key/);
  assert.equal(sqlite.pragma("foreign_keys", { simple: true }), 1, "back on after a rollback");

  sqlite.pragma("foreign_keys = OFF");
  applyMigrations(sqlite, path.join(root, "drizzle"));
  assert.equal(sqlite.pragma("foreign_keys", { simple: true }), 0, "an off setting stays off");
});

// Added after a pre-landing review.
// Value: protects=an up-to-date database starts without a full foreign-key scan, so an old unrelated
// violation can't block boot; fails_when=the check runs even with nothing pending; why_new=the check
// ran on every start; seam=none; no_claim=none beyond protects
test("an up-to-date database skips the foreign key check", (t) => {
  const { dbPath } = legacyDatabase(t);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  t.after(() => sqlite.close());
  applyMigrations(sqlite, path.join(root, "drizzle"));

  // A pre-existing violation, unrelated to any migration.
  sqlite.pragma("foreign_keys = OFF");
  sqlite.prepare("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('s', 'nobody', 1, 1)").run();
  sqlite.pragma("foreign_keys = ON");

  assert.doesNotThrow(() => applyMigrations(sqlite, path.join(root, "drizzle")));
});

// Added after a pre-landing review.
// Value: protects=a half-written backup left by an interrupted start doesn't block every later start;
// fails_when=the stale .partial file is reused as the backup target; why_new=only the failing write
// was tested, not the next start; seam=none; no_claim=disk-full behavior
test("a stale partial backup from an interrupted start is replaced", async (t) => {
  const { dbPath, legacyMigrations } = legacyDatabase(t);
  t.mock.method(console, "log", () => {});
  await migrateProduction({ dbPath, migrationsFolder: legacyMigrations });
  const journal = JSON.parse(readFileSync(path.join(root, "drizzle", "meta", "_journal.json"), "utf8"));
  const finalPath = `${dbPath}.pre-${journal.entries[journal.entries.length - 1].tag}`;
  writeFileSync(`${finalPath}.partial`, "SQLite format 3\u0000garbage");

  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });
  assert.equal(existsSync(finalPath), true);
  const backup = new Database(finalPath, { readonly: true });
  assert.equal(
    backup.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get().n,
    legacyAppliedCount(legacyMigrations)
  );
  backup.close();
});

// Added after a pre-landing review.
// Value: protects=an old, unrelated foreign-key violation doesn't block migrations; only violations a
// migration introduces roll it back; fails_when=the check fails on any violation; why_new=a single old
// orphan row would crash-loop every deploy; seam=none; no_claim=none beyond protects
test("pre-existing foreign key violations don't block a migration", (t) => {
  const { directory, dbPath } = legacyDatabase(t);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  t.after(() => sqlite.close());
  applyMigrations(sqlite, path.join(root, "drizzle"));
  sqlite.pragma("foreign_keys = OFF");
  sqlite.prepare("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('old', 'gone', 1, 1)").run();
  sqlite.pragma("foreign_keys = ON");

  const harmless = withExtraMigration(directory, "0099_add_index", "CREATE INDEX `sessions_user_id_idx` ON `sessions` (`user_id`);");
  assert.doesNotThrow(() => applyMigrations(sqlite, harmless));

  const orphan = withExtraMigration(
    directory,
    "0100_orphan_session",
    "INSERT INTO `sessions` (`id`, `user_id`, `expires_at`, `created_at`) VALUES ('new', 'nobody', 1, 1);",
    2000
  );
  assert.throws(() => applyMigrations(sqlite, orphan), /foreign key/);
});

// Added after a pre-landing review.
// Value: protects=a migration that swaps an old orphan row for a new one still fails; fails_when=
// violations are compared by count only; why_new=the count comparison missed replacements; seam=none;
// no_claim=none beyond protects
test("a migration that replaces an old orphan with a new one fails", (t) => {
  const { directory, dbPath } = legacyDatabase(t);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  t.after(() => sqlite.close());
  applyMigrations(sqlite, path.join(root, "drizzle"));
  sqlite.pragma("foreign_keys = OFF");
  sqlite.prepare("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('old', 'gone', 1, 1)").run();
  sqlite.pragma("foreign_keys = ON");

  const swap = withExtraMigration(
    directory,
    "0099_swap_orphan",
    [
      "DELETE FROM `sessions` WHERE `id` = 'old';",
      "INSERT INTO `sessions` (`id`, `user_id`, `expires_at`, `created_at`) VALUES ('new', 'nobody', 1, 1);",
    ].join("--> statement-breakpoint\n")
  );
  assert.throws(() => applyMigrations(sqlite, swap), /foreign key/);
  assert.equal(sqlite.prepare("SELECT id FROM sessions").get().id, "old", "rolled back");
});

// Found in review.
// Value: protects=a migration that points an already-orphaned row at a different missing parent still
// fails; fails_when=violations are keyed by row and column only, so the old key matches; why_new=keys
// stopped using foreign-key numbers so table rebuilds keep old orphans; seam=none; no_claim=none beyond
// protects
test("a migration that re-points an old orphan at another missing parent fails", (t) => {
  const { directory, dbPath } = legacyDatabase(t);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  t.after(() => sqlite.close());
  applyMigrations(sqlite, path.join(root, "drizzle"));
  sqlite.pragma("foreign_keys = OFF");
  sqlite.prepare("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ('old', 'gone', 1, 1)").run();
  sqlite.pragma("foreign_keys = ON");

  const repoint = withExtraMigration(directory, "0099_repoint_orphan", "UPDATE `sessions` SET `user_id` = 'nobody' WHERE `id` = 'old';");
  assert.throws(() => applyMigrations(sqlite, repoint), /foreign key/);
  assert.equal(sqlite.prepare("SELECT user_id FROM sessions").get().user_id, "gone", "rolled back");
});

// Added after a pre-landing review.
// Value: protects=violations in WITHOUT ROWID tables (no row ID to identify them) always fail the
// migration; fails_when=they collapse into one key that matches the "before" scan; why_new=the identity
// fallback assumed a row ID; seam=none; no_claim=none beyond protects
test("violations in a table without row IDs always fail the migration", (t) => {
  const { directory, dbPath } = legacyDatabase(t);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  t.after(() => sqlite.close());
  applyMigrations(sqlite, path.join(root, "drizzle"));
  // A WITHOUT ROWID table that already holds one orphan.
  sqlite.pragma("foreign_keys = OFF");
  sqlite.exec(
    "CREATE TABLE `tags` (`id` text PRIMARY KEY NOT NULL, `user_id` text NOT NULL REFERENCES `users`(`id`)) WITHOUT ROWID;" +
      "INSERT INTO `tags` (`id`, `user_id`) VALUES ('t1', 'gone');"
  );
  sqlite.pragma("foreign_keys = ON");

  const more = withExtraMigration(
    directory,
    "0099_more_tags",
    "INSERT INTO `tags` (`id`, `user_id`) VALUES ('t2', 'nobody');"
  );
  assert.throws(() => applyMigrations(sqlite, more), /foreign key/);
});

// Added by a coverage audit.
// Value: protects=the container entrypoint runs migrations when started directly, also through a
// symlinked path; fails_when=the main-module guard compares unresolved paths and silently skips;
// why_new=tests only imported migrateProduction; seam=none; no_claim=the Docker image itself
test("running the script directly migrates, even through a symlink", (t) => {
  const { directory, dbPath } = legacyDatabase(t);
  const link = path.join(directory, "migrate-link.mjs");
  symlinkSync(path.join(root, "scripts", "migrate-production.mjs"), link);
  const result = spawnSync(process.execPath, [link], {
    cwd: root,
    env: { ...process.env, ...validStartEnv, DATABASE_PATH: dbPath, APP_COMMIT: "abc1234" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "", "a real configuration starts without warnings");
  assert.match(result.stdout, /Database migrations applied/);
  // DX12: the bug form asks for a version or commit, and the start log is where an operator finds it.
  assert.ok(result.stdout.split("\n").includes(`Huddle Cafe ${packageVersion} (commit abc1234)`), result.stdout);
  // Who runs the install, counted and never named, and the policy in force.
  assert.ok(result.stdout.split("\n").includes("instance admins: 1 (env, 0 with an account), 0 (stored)"), result.stdout);
  assert.match(result.stdout, /^workspace creation: (everyone|admins)$/m);
  assert.ok(!result.stdout.includes("ops@acme.io"), "addresses stay out of the log");
  const sqlite = new Database(dbPath, { readonly: true });
  assert.ok(sqlite.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get().n > 0);
  sqlite.close();
});

// Added by a coverage audit.
// Value: protects=each start puts a lost settings row back closed, and a summary it cannot read is a warning
// that never stops the start; fails_when=the start skips the repair, or the summary's try/catch goes and a
// hand-edited schema crash-loops the container; why_new=the direct-run test sees a healthy database only;
// seam=none; no_claim=what the health check then says (tests/health.test.mjs)
test("each start recreates a lost settings row, and an unreadable summary only warns", async (t) => {
  const { dbPath } = legacyDatabase(t);
  t.mock.method(console, "log", () => {});
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });

  let sqlite = new Database(dbPath);
  sqlite.exec("DELETE FROM instance_settings; ALTER TABLE users RENAME COLUMN instance_admin_source TO hand_edited;");
  sqlite.close();
  const errors = [];
  t.mock.method(console, "error", (line) => errors.push(String(line)));
  await migrateProduction({ dbPath, migrationsFolder: path.join(root, "drizzle") });

  sqlite = new Database(dbPath, { readonly: true });
  const row = sqlite.prepare("SELECT signup_policy, workspace_creation, recreated_at FROM instance_settings").all();
  sqlite.close();
  assert.equal(row.length, 1, "the row is back");
  assert.equal(row[0].signup_policy, "invite_only");
  assert.equal(row[0].workspace_creation, "admins");
  assert.ok(row[0].recreated_at > 0, "marked recreated, so the health check says degraded");
  assert.ok(errors.some((line) => line.startsWith("error[INSTANCE_SETTINGS_RECREATED]")), errors.join("\n"));
  assert.ok(errors.some((line) => line.startsWith("warning[INSTANCE_SUMMARY]: could not summarise")), errors.join("\n"));
});

// Value: protects=a container started with the example's credentials never opens (or
// creates, or backs up) the database; fails_when=the entrypoint checks after opening the
// database, or not at all; why_new=E8 start mode; seam=none; no_claim=the pre-up check,
// which tests/production-env.test.mjs covers
test("at start, a placeholder credential is refused before the database is opened", (t) => {
  const { directory } = legacyDatabase(t);
  const result = spawnSync(process.execPath, [path.join(root, "scripts", "migrate-production.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      ...validStartEnv,
      DATABASE_PATH: path.join(directory, "data", "huddlecafe.db"),
      GATE_PASSWORD: "replace-with-a-long-random-passphrase",
      LIVEKIT_API_SECRET: "secretsecretsecretsecretsecretsecret",
      SMTP_HOST: "smtp.example.net",
    },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /^error\[PROD_ENV_PLACEHOLDER\]: LIVEKIT_API_SECRET /m);
  assert.match(result.stderr, /^warning\[PROD_ENV_PLACEHOLDER\]: SMTP_HOST still holds an example value; the app starts, but what it configures will not work until it is set\.$/m);
  assert.match(result.stderr, /^Fix: /m);
  assert.ok(!result.stderr.includes("replace-with-a-long-random-passphrase"), "no value is printed");
  assert.ok(!result.stderr.includes("secretsecret"), "no value is printed");
  assert.equal(existsSync(path.join(directory, "data")), false, "nothing was opened or created");
});

// Value: protects=a populated pre-tenancy database gains personal offices and tenancy
// without losing members or rooms, and every existing member becomes a tenant;
// fails_when=the workspace_members rebuild selects a tenancy column the old table does
// not have ("no such column: tenancy"), which is what the generated migration did, or
// the owner_id foreign key lacks ON DELETE CASCADE so removing a user is blocked;
// why_new=0009 is the first migration to add a column it must also backfill during a
// table rebuild; seam=none; no_claim=office assignment done by the app after migration
test("tenancy migration keeps existing members and rooms, and makes everyone a tenant", async (t) => {
  const fixture = legacyDatabase(t);
  const journal = JSON.parse(readFileSync(path.join(root, "drizzle/meta/_journal.json"), "utf8"));
  journal.entries = journal.entries.filter((entry) => entry.idx < 9);
  writeFileSync(path.join(fixture.legacyMigrations, "meta/_journal.json"), JSON.stringify(journal));
  await migrateProduction({ dbPath: fixture.dbPath, migrationsFolder: fixture.legacyMigrations });

  let sqlite = new Database(fixture.dbPath);
  sqlite.exec(`
    INSERT INTO users (id,email,name,created_at) VALUES
      ('u-own','own@example.com','Owner',1),
      ('u-adm','adm@example.com','Admin',1),
      ('u-usr','usr@example.com','Member',1);
    INSERT INTO workspaces (id,name,slug,invite_code,owner_id,created_at)
      VALUES ('ws','Team','team','code','u-own',1);
    INSERT INTO workspace_members (workspace_id,user_id,role,joined_at) VALUES
      ('ws','u-own','owner',1),('ws','u-adm','admin',1),('ws','u-usr','user',1);
    INSERT INTO offices (id,workspace_id,name,created_at) VALUES
      ('o-lobby','ws','Lobby',1),('o-focus','ws','Focus Room',1);
  `);
  sqlite.close();

  await migrateProduction({ dbPath: fixture.dbPath, migrationsFolder: path.join(root, "drizzle") });

  sqlite = new Database(fixture.dbPath);
  t.after(() => sqlite.close());

  // Nobody is lost in the table rebuild, and roles survive it.
  const members = sqlite.prepare("SELECT user_id, role, tenancy FROM workspace_members ORDER BY user_id").all();
  assert.deepEqual(members, [
    { user_id: "u-adm", role: "admin", tenancy: "tenant" },
    { user_id: "u-own", role: "owner", tenancy: "tenant" },
    { user_id: "u-usr", role: "user", tenancy: "tenant" },
  ]);

  // Pre-existing rooms stay shared: they belong to nobody and stay open.
  const shared = sqlite.prepare("SELECT id, door_state FROM offices WHERE owner_id IS NULL ORDER BY id").all();
  assert.deepEqual(shared, [
    { id: "o-focus", door_state: "open" },
    { id: "o-lobby", door_state: "open" },
  ]);

  // Every member became a tenant, and every tenant is guaranteed a room, so the
  // migration gives each one a personal office named after them. Without this a
  // deployed workspace would be full of tenants with nowhere to sit.
  const personal = sqlite.prepare(
    "SELECT owner_id, name, door_state, sort_order FROM offices WHERE owner_id IS NOT NULL ORDER BY sort_order"
  ).all();
  assert.deepEqual(personal, [
    // After the highest existing sort order (both shared rooms are 0), in join
    // order; everyone joined at the same moment here, so by user id.
    { owner_id: "u-adm", name: "Admin", door_state: "open", sort_order: 1 },
    { owner_id: "u-own", name: "Owner", door_state: "open", sort_order: 2 },
    { owner_id: "u-usr", name: "Member", door_state: "open", sort_order: 3 },
  ]);
  const ids = sqlite.prepare("SELECT id FROM offices WHERE owner_id IS NOT NULL").all().map((r) => r.id);
  assert.equal(new Set(ids).size, 3, "backfilled offices get distinct ids");

  // A privileged member cannot be demoted to visitor.
  assert.throws(
    () => sqlite.exec("UPDATE workspace_members SET tenancy='visitor' WHERE user_id='u-adm'"),
    /CHECK constraint failed/
  );
  // An ordinary member can be.
  sqlite.exec("UPDATE workspace_members SET tenancy='visitor' WHERE user_id='u-usr'");

  // One office per tenant: u-adm already has theirs, so a second is refused,
  // while any number of shared rooms can coexist.
  assert.throws(
    () => sqlite.exec("UPDATE offices SET owner_id='u-adm' WHERE id='o-focus'"),
    /UNIQUE constraint failed/
  );
  sqlite.exec("INSERT INTO offices (id,workspace_id,name,created_at) VALUES ('o-extra','ws','Theater',1)");

  // An office belongs to its tenant: removing that person takes their room
  // with them rather than blocking the delete or leaving a dangling owner.
  // Deliberately not the workspace owner, whose removal would cascade the
  // whole workspace and tell us nothing about owner_id.
  sqlite.exec("PRAGMA foreign_keys=ON");
  sqlite.exec("DELETE FROM users WHERE id='u-adm'");
  assert.equal(sqlite.prepare("SELECT COUNT(*) c FROM offices WHERE owner_id='u-adm'").get().c, 0,
    "the tenant's own room goes with them");
  assert.deepEqual(
    sqlite.prepare("SELECT id FROM offices WHERE owner_id IS NULL ORDER BY id").all().map((r) => r.id),
    ["o-extra", "o-focus", "o-lobby"],
    "shared rooms are untouched"
  );
});
