import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import ts from "typescript";
import { adoptLegacyDatabase } from "../src/lib/db/legacy-database.mjs";
import { migrateProduction } from "../scripts/migrate-production.mjs";

const root = process.cwd();

function temporaryDirectory(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-db-rename-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function recorder() {
  const lines = [];
  const log = (line) => lines.push(line);
  return { lines, log };
}

const read = (file) => readFileSync(file, "utf8");

// Value: protects=an install from before the rename keeps its data, WAL frames included;
// fails_when=the sidecars are left behind (losing what was not yet checkpointed) or the
// move runs again on the next start; why_new=owner decision 23; seam=none; no_claim=none
test("an old dropin.db and its WAL files move to the new name, once", (t) => {
  const directory = temporaryDirectory(t);
  for (const suffix of ["", "-wal", "-shm"]) writeFileSync(path.join(directory, `dropin.db${suffix}`), `old${suffix}`);
  const dbPath = path.join(directory, "huddlecafe.db");
  const { lines, log } = recorder();

  assert.equal(adoptLegacyDatabase(dbPath, log), true);
  for (const suffix of ["", "-wal", "-shm"]) {
    assert.equal(read(`${dbPath}${suffix}`), `old${suffix}`);
    assert.equal(existsSync(path.join(directory, `dropin.db${suffix}`)), false);
  }
  assert.equal(lines.length, 1, "one line says it happened");
  assert.match(lines[0], /dropin\.db.*huddlecafe\.db \(with its -wal and -shm files\)\.$/);

  assert.equal(adoptLegacyDatabase(dbPath, log), false);
  assert.equal(lines.length, 1, "the second start has nothing to say");
});

test("an existing database under the new name is never overwritten", (t) => {
  const directory = temporaryDirectory(t);
  const dbPath = path.join(directory, "huddlecafe.db");
  writeFileSync(dbPath, "current");
  writeFileSync(`${dbPath}-wal`, "current-wal");
  for (const suffix of ["", "-wal", "-shm"]) writeFileSync(path.join(directory, `dropin.db${suffix}`), `old${suffix}`);
  const { lines, log } = recorder();

  assert.equal(adoptLegacyDatabase(dbPath, log), false);
  assert.equal(read(dbPath), "current");
  assert.equal(read(`${dbPath}-wal`), "current-wal");
  assert.equal(existsSync(`${dbPath}-shm`), false);
  for (const suffix of ["", "-wal", "-shm"]) assert.equal(read(path.join(directory, `dropin.db${suffix}`)), `old${suffix}`);
  assert.deepEqual(lines, []);
});

test("nothing happens when neither database exists", (t) => {
  const directory = temporaryDirectory(t);
  const { lines, log } = recorder();
  assert.equal(adoptLegacyDatabase(path.join(directory, "huddlecafe.db"), log), false);
  assert.equal(adoptLegacyDatabase(path.join(directory, "missing", "huddlecafe.db"), log), false);
  assert.deepEqual(readdirSync(directory), []);
  assert.deepEqual(lines, []);
});

test("a database configured as dropin.db, or in memory, is left alone", (t) => {
  const directory = temporaryDirectory(t);
  const dbPath = path.join(directory, "dropin.db");
  writeFileSync(dbPath, "configured");
  const { lines, log } = recorder();
  assert.equal(adoptLegacyDatabase(dbPath, log), false);
  assert.equal(adoptLegacyDatabase(":memory:", log), false);
  assert.equal(read(dbPath), "configured");
  assert.deepEqual(lines, []);
});

test("pre-migration backups keep their old names", (t) => {
  const directory = temporaryDirectory(t);
  writeFileSync(path.join(directory, "dropin.db"), "old");
  writeFileSync(path.join(directory, "dropin.db.pre-0012_tidy_room"), "backup");
  const { lines, log } = recorder();
  assert.equal(adoptLegacyDatabase(path.join(directory, "huddlecafe.db"), log), true);
  assert.match(lines[0], /huddlecafe\.db\.$/, "no sidecars were there, so none are claimed");
  assert.equal(read(path.join(directory, "dropin.db.pre-0012_tidy_room")), "backup");
  assert.deepEqual(readdirSync(directory).sort(), ["dropin.db.pre-0012_tidy_room", "huddlecafe.db"]);
});

// A file system on which another process finishes the same adoption just before
// this one renames `racedFile`, so the rename finds its source gone.
function racingFiles(directory, racedFile) {
  let raced = false;
  return {
    existsSync,
    renameSync(from, to) {
      if (!raced && from === path.join(directory, racedFile)) {
        raced = true;
        for (const suffix of ["-wal", "-shm", ""]) {
          const source = path.join(directory, `dropin.db${suffix}`);
          if (existsSync(source)) renameSync(source, path.join(directory, `huddlecafe.db${suffix}`));
        }
      }
      renameSync(from, to);
    },
  };
}

// Value: protects=two processes starting together on an old install (the app and a
// migrate, or two replicas) both come up on the adopted database instead of the loser
// crashing; fails_when=a rename whose source another process already moved throws ENOENT,
// or the loser claims the move; why_new=found in review; seam=the helper's
// default-parameter file system; no_claim=SQLite's own locking
for (const racedFile of ["dropin.db", "dropin.db-wal", "dropin.db-shm"]) {
  test(`losing the race to adopt the old database at ${racedFile} is not an error`, (t) => {
    const directory = temporaryDirectory(t);
    for (const suffix of ["", "-wal", "-shm"]) writeFileSync(path.join(directory, `dropin.db${suffix}`), `old${suffix}`);
    const dbPath = path.join(directory, "huddlecafe.db");
    const { lines, log } = recorder();

    assert.equal(adoptLegacyDatabase(dbPath, log, racingFiles(directory, racedFile)), false,
      "the other process moved the database, so this one did not");
    for (const suffix of ["", "-wal", "-shm"]) assert.equal(read(`${dbPath}${suffix}`), `old${suffix}`);
    assert.deepEqual(readdirSync(directory).sort(), ["huddlecafe.db", "huddlecafe.db-shm", "huddlecafe.db-wal"]);
    assert.deepEqual(lines, [], "the process that moved it says so, not this one");
  });
}

test("a database that appears under the new name mid-move is still never overwritten", (t) => {
  const directory = temporaryDirectory(t);
  for (const suffix of ["", "-wal"]) writeFileSync(path.join(directory, `dropin.db${suffix}`), `old${suffix}`);
  const dbPath = path.join(directory, "huddlecafe.db");
  const files = {
    existsSync,
    renameSync(from, to) {
      renameSync(from, to);
      if (to === `${dbPath}-wal`) writeFileSync(dbPath, "current");
    },
  };
  const { lines, log } = recorder();
  assert.equal(adoptLegacyDatabase(dbPath, log, files), false);
  assert.equal(read(dbPath), "current");
  assert.equal(read(path.join(directory, "dropin.db")), "old", "the old database is left where it was");
  assert.deepEqual(lines, []);
});

test("a rename that fails for another reason still throws", (t) => {
  const directory = temporaryDirectory(t);
  writeFileSync(path.join(directory, "dropin.db"), "old");
  const dbPath = path.join(directory, "huddlecafe.db");
  const files = {
    existsSync,
    renameSync() { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); },
  };
  assert.throws(() => adoptLegacyDatabase(dbPath, () => {}, files), /EACCES/);
  assert.equal(read(path.join(directory, "dropin.db")), "old");
});

// Value: protects=production keeps every row on the first start after the rename, including
// a write that was still only in the WAL; fails_when=the entrypoint opens the new name before
// adopting the old file (an empty database is created and the old one orphaned) or moves the
// main file without its WAL; why_new=owner decision 23; seam=none; no_claim=Docker volumes
test("the production entrypoint adopts the old database before it opens anything", async (t) => {
  const source = temporaryDirectory(t);
  const legacyPath = path.join(source, "dropin.db");
  await migrateProduction({ dbPath: legacyPath });
  const writer = new Database(legacyPath);
  writer.pragma("wal_autocheckpoint = 0");
  writer.prepare("INSERT INTO users (id,email,name,created_at) VALUES ('u1','ada@acme.io','Ada',1)").run();
  // Copy the files while the writer holds them, so the row exists only in the WAL copy.
  const data = path.join(temporaryDirectory(t), "data");
  mkdirSync(data);
  for (const suffix of ["", "-wal", "-shm"]) copyFileSync(`${legacyPath}${suffix}`, path.join(data, `dropin.db${suffix}`));
  writer.close();

  const dbPath = path.join(data, "huddlecafe.db");
  await migrateProduction({ dbPath });

  assert.equal(existsSync(path.join(data, "dropin.db")), false);
  const sqlite = new Database(dbPath, { readonly: true });
  t.after(() => sqlite.close());
  assert.equal(sqlite.prepare("SELECT name FROM users WHERE id = 'u1'").get()?.name, "Ada");
});

test("the development migrate command adopts the old database too", (t) => {
  const directory = temporaryDirectory(t);
  cpSync(path.join(root, "drizzle"), path.join(directory, "drizzle"), { recursive: true });
  mkdirSync(path.join(directory, "data"));
  const legacy = new Database(path.join(directory, "data/dropin.db"));
  legacy.exec("CREATE TABLE kept (note TEXT); INSERT INTO kept VALUES ('from before the rename');");
  legacy.close();

  const env = { ...process.env };
  delete env.NODE_ENV;
  delete env.DATABASE_PATH;
  delete env.__NEXT_PROCESSED_ENV;
  const result = spawnSync(process.execPath, [
    "--import", import.meta.resolve("tsx"), path.join(root, "src/lib/db/migrate.ts"),
  ], { cwd: directory, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /dropin\.db.*huddlecafe\.db/);

  assert.equal(existsSync(path.join(directory, "data/dropin.db")), false);
  const sqlite = new Database(path.join(directory, "data/huddlecafe.db"), { readonly: true });
  t.after(() => sqlite.close());
  assert.equal(sqlite.prepare("SELECT note FROM kept").get().note, "from before the rename");
});

// Value: protects=the dev server's own auto-migration cannot open a fresh empty database
// beside an old one; fails_when=src/lib/db/index.ts opens the database before adopting the
// old file; why_new=`pnpm dev` without `make dev` reaches the database through index.ts
// alone; seam=stubbed better-sqlite3 and the helper; no_claim=Next's module loading
test("the app adopts the old database before it opens the configured one", (t) => {
  const filename = path.join(root, "src/lib/db/index.ts");
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const events = [];
  class FakeDatabase {
    constructor(file) { events.push(`open ${file}`); }
    pragma() {}
  }
  const dependencies = {
    "better-sqlite3": FakeDatabase,
    "drizzle-orm/better-sqlite3": { drizzle: () => ({}) },
    "./schema": {},
    "./apply-migrations.mjs": { applyMigrations: () => {} },
    "./legacy-database.mjs": { adoptLegacyDatabase: (file) => { events.push(`adopt ${file}`); return false; } },
    "./workspace-history.mjs": { withWorkspaceHistory: (db) => db, workspaceHistoryClient: (sqlite) => sqlite, confirmWorkspaceHistory() {} },
  };
  const previous = { DATABASE_PATH: process.env.DATABASE_PATH, NEXT_PHASE: process.env.NEXT_PHASE };
  const directory = temporaryDirectory(t);
  process.env.DATABASE_PATH = path.join(directory, "huddlecafe.db");
  delete process.env.NEXT_PHASE;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const sourceRequire = createRequire(filename);
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : sourceRequire(name)),
    sourceModule,
    sourceModule.exports
  );
  assert.deepEqual(events, [`adopt ${process.env.DATABASE_PATH}`, `open ${process.env.DATABASE_PATH}`]);
});

// Value: protects=`make seed-screenshots` on a checkout from before the rename seeds the
// developer's own database instead of a fresh empty one beside it; fails_when=the script
// defaults to dropin.db or opens the new name before adopting the old file; why_new=found in
// review; seam=none; no_claim=the screenshot people themselves
test("the screenshot seed adopts the old database before it opens the configured one", (t) => {
  const directory = temporaryDirectory(t);
  cpSync(path.join(root, "drizzle"), path.join(directory, "drizzle"), { recursive: true });
  mkdirSync(path.join(directory, "data"));
  const legacy = new Database(path.join(directory, "data/dropin.db"));
  legacy.exec("CREATE TABLE kept (note TEXT); INSERT INTO kept VALUES ('from before the rename');");
  legacy.close();

  const env = { ...process.env };
  delete env.NODE_ENV;
  delete env.DATABASE_PATH;
  delete env.__NEXT_PROCESSED_ENV;
  const result = spawnSync(process.execPath, [
    "--import", import.meta.resolve("tsx"), path.join(root, "scripts/seed-screenshot.mts"),
  ], { cwd: directory, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /dropin\.db.*huddlecafe\.db/);

  assert.equal(existsSync(path.join(directory, "data/dropin.db")), false);
  const sqlite = new Database(path.join(directory, "data/huddlecafe.db"), { readonly: true });
  t.after(() => sqlite.close());
  assert.equal(sqlite.prepare("SELECT note FROM kept").get().note, "from before the rename");
});

test("make db-reload-dev deletes an old dropin.db too, so the reload cannot bring it back", (t) => {
  const directory = temporaryDirectory(t);
  mkdirSync(path.join(directory, "data"));
  for (const suffix of ["", "-wal", "-shm"]) writeFileSync(path.join(directory, `data/dropin.db${suffix}`), "stale");
  writeFileSync(path.join(directory, "data/dropin.db.pre-0012_tidy_room"), "backup");
  const env = { ...process.env };
  delete env.NODE_ENV;
  delete env.DATABASE_PATH;
  delete env.__NEXT_PROCESSED_ENV;
  const result = spawnSync(process.execPath, [path.join(root, "scripts/dev.mjs"), "db-reset"], {
    cwd: directory, env, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Deleted data\/huddlecafe\.db \(3 file\(s\)\)/);
  assert.deepEqual(readdirSync(path.join(directory, "data")), ["dropin.db.pre-0012_tidy_room"]);
});

test("every default database path names huddlecafe.db", () => {
  for (const file of [
    "src/lib/db/index.ts",
    "src/lib/db/migrate.ts",
    "drizzle.config.ts",
    "scripts/dev.mjs",
    "scripts/migrate-production.mjs",
    "src/lib/push/config.ts",
    "src/lib/chat-images.ts",
    "scripts/seed-screenshot.mts",
  ]) {
    const text = read(path.join(root, file));
    assert.match(text, /DATABASE_PATH \|\| "\.\/data\/huddlecafe\.db"/, file);
    assert.doesNotMatch(text, /"\.\/data\/dropin\.db"/, file);
  }
  assert.match(read(path.join(root, ".env.example")), /^DATABASE_PATH=\.\/data\/huddlecafe\.db$/m);
  assert.match(read(path.join(root, "docker-compose.production.yml")), /^      DATABASE_PATH: \/app\/data\/huddlecafe\.db$/m);
});
