import { appendFile, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { chatImageDirectory } from "./chat-images";

/**
 * Deleting an uploaded file (a chat image, a replaced profile picture or wallpaper) while `huddlecafe backup` runs.
 *
 * The backup's snapshot (scripts/snapshot.mjs) hard-links the data directory's files before it copies the database
 * and again after. A file uploaded after the first pass and deleted before the second would be in neither, though
 * the copied database can still name it, and a restore would show it missing. So while a snapshot's stage
 * (`backup-stage-*`, beside the database) exists, a removal is not done: its path goes on a pending list in the data
 * directory, and the next removal after the backup, or the next start, does it.
 *
 * Only files the database pointed at need this. A `.part` file, or one whose database write failed, is never named
 * by a copied database and is unlinked at once by its caller.
 *
 * Found in review: the list is only ever trusted for upload files (a chat image in uploads/, a picture in
 * uploads/avatars/ or uploads/wallpapers/), never any other path, whatever it holds; a stage older than STALE_STAGE_MS is a backup that was
 * killed, not one running; a list claimed by a removal that crashed is picked up again; and a removal that failed
 * stays on the list.
 */

/** The pending list, beside the database; snapshot.mjs leaves it (and its claimed copies, CLAIMED) out of every archive. */
export const PENDING_REMOVALS = "removals-pending.txt";
/** A list a removal claimed (renamed with its pid and time); snapshot.mjs matches the same names. */
export const CLAIMED = /^removals-pending\.txt\.\d+\.\d+$/;
/**
 * A snapshot takes minutes; a stage older than this was left by a backup that was killed (found in review: far past
 * any real one, since a stage's age is the only sign of life it has).
 */
export const STALE_STAGE_MS = 24 * 60 * 60 * 1000;

function dataDirectory(): string {
  return path.dirname(chatImageDirectory());
}

/** True for a path this list may delete: an upload file in its place, nothing else. */
export function removable(file: string): boolean {
  const uploads = path.resolve(chatImageDirectory());
  const resolved = path.resolve(file);
  const dir = path.dirname(resolved);
  const name = path.basename(resolved);
  if (dir === uploads) return /^[A-Za-z0-9_-]{10,64}$/.test(name);
  if (dir === path.join(uploads, "avatars") || dir === path.join(uploads, "wallpapers")) return /^[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]{1,32}$/.test(name);
  return false;
}

async function backupRunning(dir: string, now = Date.now()): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    // Found in review: only a data directory that is not there means no backup; any other error holds the removal.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  for (const name of names.filter((entry) => entry.startsWith("backup-stage-"))) {
    try {
      if (now - (await stat(path.join(dir, name))).mtimeMs < STALE_STAGE_MS) return true;
    } catch {
      // Gone already.
    }
  }
  return false;
}

async function unlinkQuietly(file: string): Promise<void> {
  await unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

/** Removals held while a backup ran; once none runs, done. A removal that fails stays on the list. */
let flushing: Promise<void> | null = null;
export function flushPendingRemovals(): Promise<void> {
  // One at a time (found in review: an upload's sweep removes up to 100 files, each of which flushed again).
  flushing ??= flushOnce().finally(() => { flushing = null; });
  return flushing;
}

async function flushOnce(): Promise<void> {
  const dir = dataDirectory();
  if (await backupRunning(dir)) return;
  const list = path.join(dir, PENDING_REMOVALS);
  // Claimed by a rename, so a removal appended meanwhile starts a new list rather than being lost.
  const claimed = `${list}.${process.pid}.${Date.now()}`;
  try {
    await rename(list, claimed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // This claim, and any a crashed removal left behind.
  // Found in review: only names this code makes (the list, a dot, a pid, a dot, a time), never another file.
  const lists = (await readdir(dir)).filter((name) => CLAIMED.test(name)).map((name) => path.join(dir, name));
  for (const file of lists) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    const failed: string[] = [];
    for (const line of new Set(text.split("\n").map((entry) => entry.trim()).filter(Boolean))) {
      if (!removable(line)) continue;
      await unlinkQuietly(line).catch(() => failed.push(line));
    }
    if (failed.length) await appendFile(list, failed.map((entry) => `${entry}\n`).join(""));
    await unlink(file).catch(() => {});
  }
}

/** Delete an uploaded file the database pointed at, or hold the removal while a backup runs (see above). */
export async function removeUpload(file: string): Promise<void> {
  if (!removable(file)) throw new Error("not an upload file");
  const dir = dataDirectory();
  if (await backupRunning(dir)) {
    await appendFile(path.join(dir, PENDING_REMOVALS), `${path.resolve(file)}\n`);
    return;
  }
  await flushPendingRemovals().catch((error) => console.error("Failed to finish removals held during a backup:", error));
  await unlinkQuietly(file);
}
