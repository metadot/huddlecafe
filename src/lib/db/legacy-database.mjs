import fs from "node:fs";
import path from "node:path";

/** What the database file was called before the product was renamed. */
export const LEGACY_DATABASE_NAME = "dropin.db";

/**
 * Keep an install from before the rename on its own data: when the configured
 * database does not exist but a dropin.db does beside it, move dropin.db and
 * its -wal and -shm files to the configured name. Call it before anything
 * opens the database, which would otherwise create an empty one. It never
 * replaces an existing file, and leaves dropin.db.pre-* backups where they are.
 * Two processes may start at once: the one that loses a move to the other
 * carries on without an error. Returns whether this call moved the database.
 *
 * @param {string} dbPath
 * @param {(line: string) => void} [log]
 * @param {Pick<typeof fs, "existsSync" | "renameSync">} [files]
 * @returns {boolean}
 */
export function adoptLegacyDatabase(dbPath, log = console.log, files = fs) {
  if (dbPath === ":memory:") return false;
  const legacyPath = path.join(path.dirname(dbPath), LEGACY_DATABASE_NAME);
  if (path.resolve(legacyPath) === path.resolve(dbPath)) return false;
  if (files.existsSync(dbPath) || !files.existsSync(legacyPath)) return false;

  // Move a file, or report false when another process moved it first: its
  // source is gone and the target (or, for a sidecar, the database itself,
  // since SQLite deletes a checkpointed WAL) is already there.
  const move = (from, to) => {
    try {
      files.renameSync(from, to);
      return true;
    } catch (error) {
      if (error?.code === "ENOENT" && (files.existsSync(to) || files.existsSync(dbPath))) return false;
      throw error;
    }
  };

  // The sidecars first and the database last: until the main file moves, the
  // next start still sees dropin.db and finishes an interrupted move.
  const moved = [];
  for (const suffix of ["-wal", "-shm"]) {
    if (!files.existsSync(`${legacyPath}${suffix}`)) continue;
    if (move(`${legacyPath}${suffix}`, `${dbPath}${suffix}`)) moved.push(suffix);
  }
  // Checked again, since another process may have finished while the sidecars moved.
  if (files.existsSync(dbPath) || !move(legacyPath, dbPath)) return false;
  log(`Renamed the database ${legacyPath} to ${dbPath}${moved.length > 0 ? ` (with its ${moved.join(" and ")} files)` : ""}.`);
  return true;
}
