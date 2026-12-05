// A consistent copy of the app's data while the app keeps running, for
// `huddlecafe backup` (spec: backup and restore, snapshot step):
//
//   node scripts/snapshot.mjs --stage <name>
//
// Run in the app container. <name> is a new directory beside the database (the
// same volume). It receives:
// - every other file of the data directory (uploads, push keys), hard-linked,
//   before the database copy and again after it, so a file the copied database
//   names is there whether it was added or deleted meanwhile (an extra file is
//   harmless, a missing one would not be). A file created after the first
//   pass and deleted before the second would be in neither, so the app holds
//   such a deletion while a stage exists and does it after
//   (src/lib/upload-removal.ts);
// - huddlecafe.db, SQLite's online backup (it takes the -wal rows too), then
//   switched out of WAL mode (no -wal or -shm beside it) and checked with
//   quick_check.
// It never stops the app and never changes its files. It prints one JSON line:
// { files: { <relative path>: <sha256> }, bytes }. A failure removes the stage.
//
// Exit codes: 0 done; 1 failed (the stage is removed); 2 usage; 3 no space.
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { sha256File } from "./cli/sha256.mjs";

export const EXIT = { done: 0, failed: 1, usage: 2, noSpace: 3 };

/** Names in the data directory that are not copied: the database itself, its leftovers and other runs' work. */
export function excluded(name) {
  return /^(huddlecafe|dropin)\.db(-wal|-shm|-journal)?$/.test(name)
    || /^failed-.*\.db(-wal|-shm|-journal)?$/.test(name)
    || /\.pre-/.test(name)
    || /^(backup-stage-|pre-restore-|restore-staging)/.test(name)
    || name === "backup.db"
    // Removals the app holds while a backup runs, and the lists it has claimed (src/lib/upload-removal.ts).
    || /^removals-pending\.txt(\.\d+\.\d+)?$/.test(name)
    || name.endsWith(".part");
}

/** Hard-link every file under `from` into `to` that is not there yet; directories are created. */
function linkTree(from, to, top = true) {
  let entries;
  try {
    entries = fs.readdirSync(from, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return; // deleted meanwhile
    throw error;
  }
  for (const entry of entries) {
    if ((top && excluded(entry.name)) || entry.name.endsWith(".part")) continue; // .part: an upload still being written
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(target, { recursive: true });
      linkTree(source, target, false);
    } else if (entry.isFile() && !fs.existsSync(target)) {
      try {
        fs.linkSync(source, target);
      } catch (error) {
        if (error.code !== "ENOENT") throw error; // deleted between the listing and the link
      }
    }
  }
}


/**
 * Found in review: a chat image's row is written before its file (the upload claims its place under the cap first),
 * so the copy can name an upload whose file was not there yet at the second pass. A file that has landed since is
 * linked now; an unsent upload whose file never landed is left out of the copy, as if it had not finished. A sent
 * image always has its file (it was written before it could be sent), so it is never touched.
 *
 * Found in review: the other way round too, a chat image's file whose row the copy no longer has (deleted between the
 * first pass and the copy, its removal held) is dropped from the stage, so a restore never brings a deleted image back.
 */
export function reconcileChatImages(copy, dataDir, stage) {
  const table = copy.prepare("select name from sqlite_master where type = 'table' and name = 'chat_images'").get();
  if (!table) return;
  const unsent = copy.prepare("select id from chat_images where dm_message_id is null and office_message_id is null").all();
  const drop = copy.prepare("delete from chat_images where id = ? and dm_message_id is null and office_message_id is null");
  for (const { id } of unsent) {
    if (!/^[A-Za-z0-9_-]{10,64}$/.test(id)) continue;
    const staged = path.join(stage, "uploads", id);
    if (fs.existsSync(staged)) continue;
    try {
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.linkSync(path.join(dataDir, "uploads", id), staged);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      drop.run(id);
    }
  }
  const known = copy.prepare("select 1 from chat_images where id = ?");
  let staged;
  try {
    staged = fs.readdirSync(path.join(stage, "uploads"), { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of staged) {
    if (entry.isFile() && /^[A-Za-z0-9_-]{10,64}$/.test(entry.name) && !known.get(entry.name)) fs.rmSync(path.join(stage, "uploads", entry.name));
  }
}

async function checksums(root, dir = root, out = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await checksums(root, file, out);
    else if (entry.isFile()) out[path.relative(root, file)] = await sha256File(file);
  }
  return out;
}

/**
 * Snapshot `dataDir` (holding `database`) into `dataDir/<stage>`. `hooks.between`
 * runs after the first link pass, `hooks.afterCopy` after the database copy and
 * before the second, `hooks.afterSecondPass` after the second (tests change files there).
 */
export async function snapshot({ dataDir, database = "huddlecafe.db", stage, hooks = {} }) {
  if (!/^backup-stage-[A-Za-z0-9-]+$/.test(stage ?? "")) throw Object.assign(new Error("--stage takes a name starting backup-stage-"), { exit: EXIT.usage });
  const target = path.join(dataDir, stage);
  fs.mkdirSync(target); // never an existing directory
  try {
    linkTree(dataDir, target);
    await hooks.between?.();
    const db = new Database(path.join(dataDir, database), { fileMustExist: true, readonly: true });
    try {
      // Every page in one step. Copied 100 pages at a time, the backup starts over
      // whenever the app writes, and on a busy install it never finishes. One step
      // holds a read transaction, which in WAL mode never blocks the app's writes.
      await db.backup(path.join(target, "huddlecafe.db"), { progress: () => 0x7fffffff });
    } finally {
      db.close();
    }
    await hooks.afterCopy?.();
    linkTree(dataDir, target);
    await hooks.afterSecondPass?.();
    // The copy keeps the source's WAL mode; a rollback journal leaves no -wal or -shm beside it.
    const copy = new Database(path.join(target, "huddlecafe.db"));
    try {
      reconcileChatImages(copy, dataDir, target);
      copy.pragma("journal_mode = DELETE");
      const check = copy.pragma("quick_check", { simple: true });
      if (check !== "ok") throw new Error(`the copied database fails quick_check: ${check}`);
    } finally {
      copy.close();
    }
    const files = await checksums(target);
    const bytes = Object.keys(files).reduce((sum, name) => sum + fs.statSync(path.join(target, name)).size, 0);
    return { files, bytes };
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

/**
 * What a backup of `dataDir` will hold, measured before any copy (`--measure`): the files the snapshot takes (the
 * same exclusions, a file gone meanwhile skipped), the database as SQLite sees it (its pages, the -wal's committed
 * ones included, which the online backup writes out), and the data volume's free space. Found in review: a
 * measurement that counted the restore and migration asides the archive never holds made backups refuse.
 */
export function measure({ dataDir, database = "huddlecafe.db" }) {
  let files = 0;
  const walk = (dir, top) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if ((top && excluded(entry.name)) || entry.name.endsWith(".part")) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file, false);
      else if (entry.isFile()) {
        try {
          files += fs.statSync(file).size;
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    }
  };
  walk(dataDir, true);
  const db = new Database(path.join(dataDir, database), { fileMustExist: true, readonly: true });
  let dbBytes;
  try {
    dbBytes = db.pragma("page_count", { simple: true }) * db.pragma("page_size", { simple: true });
  } finally {
    db.close();
  }
  const stats = fs.statfsSync(dataDir);
  return { data: files + dbBytes, free: stats.bavail * stats.bsize, db: dbBytes };
}

async function main() {
  const databasePath0 = path.resolve(process.env.DATABASE_PATH || "./data/huddlecafe.db");
  if (process.argv.includes("--measure")) {
    try {
      console.log(JSON.stringify(measure({ dataDir: path.dirname(databasePath0), database: path.basename(databasePath0) })));
    } catch (error) {
      const noSpace = error.code === "ENOSPC" || error.code === "SQLITE_FULL";
      console.error(`error[SNAPSHOT_${noSpace ? "NO_SPACE" : "FAILED"}]: ${noSpace ? "the data volume is full" : error.message}.`);
      process.exitCode = noSpace ? EXIT.noSpace : EXIT.failed;
    }
    return;
  }
  const at = process.argv.indexOf("--stage");
  const stage = at === -1 ? null : process.argv[at + 1];
  const databasePath = path.resolve(process.env.DATABASE_PATH || "./data/huddlecafe.db");
  try {
    const result = await snapshot({ dataDir: path.dirname(databasePath), database: path.basename(databasePath), stage });
    console.log(JSON.stringify(result));
  } catch (error) {
    const noSpace = error.code === "ENOSPC" || error.code === "SQLITE_FULL";
    // Never the file names in the message beyond the stage: they are the operator's data.
    console.error(`error[SNAPSHOT_${noSpace ? "NO_SPACE" : "FAILED"}]: ${noSpace ? "the data volume is full" : error.message}.`);
    process.exitCode = error.exit ?? (noSpace ? EXIT.noSpace : EXIT.failed);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();
