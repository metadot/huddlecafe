import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyMigrations,
  isPending,
  lastAppliedMigrationAt,
} from "../src/lib/db/apply-migrations.mjs";
import { adoptLegacyDatabase } from "../src/lib/db/legacy-database.mjs";
import { ensureInstanceSettings, instanceSummary } from "../src/lib/instance.mjs";
import { startCheck } from "./check-production-env.mjs";

/** The journal entries this database hasn't applied, by the same rule as applyMigrations. */
function pendingMigrations(sqlite, migrationsFolder) {
  const journal = JSON.parse(
    fs.readFileSync(path.join(migrationsFolder, "meta", "_journal.json"), "utf8")
  );
  const lastAt = lastAppliedMigrationAt(sqlite);
  return {
    pending: journal.entries.filter((entry) => isPending(lastAt, entry.when)),
    hasHistory: lastAt !== undefined,
  };
}

/**
 * Apply committed migrations. When an existing database has migrations
 * pending, first take a consistent copy next to it (SQLite online backup),
 * named after the newest pending migration, so a bad migration can be rolled
 * back to the moment before the deploy. A container that keeps restarting on
 * a failing migration reuses that one copy instead of filling the disk.
 * A database still named dropin.db is renamed first, so it is the one migrated.
 */
export async function migrateProduction({
  dbPath = process.env.DATABASE_PATH || "./data/huddlecafe.db",
  migrationsFolder = path.join(process.cwd(), "drizzle"),
} = {}) {
  adoptLegacyDatabase(dbPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const sqlite = new Database(dbPath);
  try {
    sqlite.pragma("journal_mode = WAL");

    const { pending, hasHistory } = pendingMigrations(sqlite, migrationsFolder);
    if (pending.length > 0 && hasHistory) {
      const backupPath = `${dbPath}.pre-${pending[pending.length - 1].tag}`;
      if (fs.existsSync(backupPath)) {
        console.log(`Keeping the existing pre-migration backup: ${backupPath}`);
      } else {
        // Write under a temporary name and publish it only once complete, so
        // an interrupted backup is never mistaken for a usable one.
        const partialPath = `${backupPath}.partial`;
        // A leftover from an interrupted start can't be written over.
        fs.rmSync(partialPath, { force: true });
        await sqlite.backup(partialPath);
        fs.renameSync(partialPath, backupPath);
        console.log(`Backed up the database before migrating: ${backupPath}`);
      }
    }

    applyMigrations(sqlite, migrationsFolder);
    console.log(`Database migrations applied: ${dbPath}`);
    // Migration 0025 creates the settings row; only a hand edit removes it.
    ensureInstanceSettings(sqlite);
    // A log line, so a schema it cannot read never stops the start.
    try {
      for (const line of instanceSummary(sqlite)) console.log(line);
    } catch (error) {
      console.error(`warning[INSTANCE_SUMMARY]: could not summarise the instance admins: ${error.message}`);
    }
  } finally {
    sqlite.close();
  }
}

/** The line that says what is running: the bug form asks for a version or commit. */
function startLine() {
  const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return `Huddle Cafe ${version} (commit ${process.env.APP_COMMIT || "unknown"})`;
}

// Run when started directly (the container entrypoint). Compare real paths so
// a symlinked script path still counts.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  console.log(startLine());
  // Before the database is touched: a container with example credentials
  // must not create, back up or migrate anything.
  if (!startCheck()) process.exit(1);
  console.log(`admin api:${process.env.ADMIN_API_TOKEN ? "on" : "off"} (read token:${process.env.ADMIN_API_READ_TOKEN ? "yes" : "no"})`);
  await migrateProduction();
}
