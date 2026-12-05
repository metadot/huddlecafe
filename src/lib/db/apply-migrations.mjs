import { readMigrationFiles } from "drizzle-orm/migrator";
import { confirmWorkspaceHistory } from "./workspace-history.mjs";

const MIGRATIONS_TABLE = "__drizzle_migrations";

/** When the newest applied migration was created, or undefined on a new database. */
export function lastAppliedMigrationAt(sqlite) {
  const table = sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${MIGRATIONS_TABLE}'`)
    .get();
  if (!table) return undefined;
  const last = sqlite
    .prepare(`SELECT created_at FROM "${MIGRATIONS_TABLE}" ORDER BY created_at DESC LIMIT 1`)
    .get();
  return last ? Number(last.created_at) : undefined;
}

/** Drizzle's rule: a migration is pending when it is newer than the last applied one. */
export function isPending(lastAppliedAt, createdAt) {
  return lastAppliedAt === undefined || lastAppliedAt < createdAt;
}

/**
 * Current foreign-key violations, each identified by its table, the columns
 * of the broken reference with the values they hold, and the row's
 * primary-key values. Both row IDs and foreign-key numbers can change when a
 * table is rebuilt; column names don't. The values make a row that a
 * migration points at a different missing parent count as a new violation.
 * Rows in WITHOUT ROWID tables can't be identified, so each gets a unique key:
 * any such violation after migrating counts as new and fails the migration.
 */
// Increases across scans, so unidentifiable violations never match an earlier scan.
let unidentifiedSeq = 0;

function violationKeys(sqlite) {
  const keys = new Set();
  const primaryKeys = new Map();
  const referenceColumns = new Map();
  for (const { table, rowid, parent, fkid } of sqlite.pragma("foreign_key_check")) {
    if (!referenceColumns.has(table)) {
      const byId = new Map();
      for (const { id, from } of sqlite.pragma(`foreign_key_list("${table}")`)) {
        byId.set(id, [...(byId.get(id) ?? []), from]);
      }
      referenceColumns.set(table, byId);
    }
    const from = referenceColumns.get(table).get(fkid);
    const reference = `${table}(${(from ?? [`#${fkid}`]).join(", ")}) -> ${parent}`;
    if (rowid === null) {
      keys.add(`${reference} unidentified #${unidentifiedSeq++}`);
      continue;
    }
    const target = from
      ? JSON.stringify(Object.values(sqlite
        .prepare(`SELECT ${from.map((name) => `"${name}"`).join(", ")} FROM "${table}" WHERE rowid = ?`)
        .get(rowid)))
      : "?";
    if (!primaryKeys.has(table)) {
      primaryKeys.set(
        table,
        sqlite
          .pragma(`table_info("${table}")`)
          .filter((column) => column.pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map((column) => column.name)
      );
    }
    const columns = primaryKeys.get(table);
    const identity =
      columns.length > 0
        ? JSON.stringify(
            Object.values(
              sqlite
                .prepare(
                  `SELECT ${columns.map((name) => `"${name}"`).join(", ")} FROM "${table}" WHERE rowid = ?`
                )
                .get(rowid)
            )
          )
        : `rowid ${rowid}`;
    keys.add(`${reference} ${identity} = ${target}`);
  }
  return keys;
}

/**
 * Apply committed migrations with foreign keys off, and check them before
 * committing.
 *
 * This follows drizzle's own migrator (same history table, same "newer than
 * the last applied migration" rule) with two differences:
 * - Foreign keys are off while migrating. Drizzle runs migrations inside a
 *   transaction, where SQLite ignores the `PRAGMA foreign_keys=OFF` that
 *   drizzle-kit writes into table rebuilds, so a rebuild's `DROP TABLE` of a
 *   parent table would cascade-delete its child rows.
 * - `foreign_key_check` runs inside the transaction, so a migration that
 *   introduces dangling references is rolled back, history entry included.
 *
 * Used by the production entrypoint and both development migration paths.
 */
export function applyMigrations(sqlite, migrationsFolder) {
  const migrations = readMigrationFiles({ migrationsFolder });
  const wasOn = sqlite.pragma("foreign_keys", { simple: true }) === 1;
  sqlite.pragma("foreign_keys = OFF");
  try {
    sqlite.exec(
      `CREATE TABLE IF NOT EXISTS "${MIGRATIONS_TABLE}" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`
    );
    const record = sqlite.prepare(
      `INSERT INTO "${MIGRATIONS_TABLE}" ("hash", "created_at") VALUES (?, ?)`
    );

    // IMMEDIATE takes the write lock up front, so two runners (say, `make
    // migrate` while the dev server auto-migrates) can't both decide the same
    // migration is pending.
    sqlite
      .transaction(() => {
        const lastAt = lastAppliedMigrationAt(sqlite);
        const pending = migrations.filter((migration) => isPending(lastAt, migration.folderMillis));
        // Nothing to apply: skip the foreign-key scans too.
        if (pending.length === 0) return;

        const before = violationKeys(sqlite);
        for (const migration of pending) {
          for (const statement of migration.sql) {
            if (statement.trim()) sqlite.exec(statement);
          }
          record.run(migration.hash, migration.folderMillis);
        }

        // Only violations the migrations introduced fail them; an old orphan
        // row elsewhere doesn't block every deploy.
        const introduced = [...violationKeys(sqlite)].filter((key) => !before.has(key));
        if (introduced.length > 0) {
          throw new Error(
            `Migrations introduced ${introduced.length} foreign key violation(s): ${introduced
              .slice(0, 5)
              .join("; ")}`
          );
        }
      })
      .immediate();
  } finally {
    sqlite.pragma(`foreign_keys = ${wasOn ? "ON" : "OFF"}`);
  }
  confirmWorkspaceHistory(sqlite);
}
