import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { eq, like } from "drizzle-orm";
import type { db as database } from "@/lib/db";
import { offices } from "@/lib/db/schema";
import { chatImageDirectory } from "@/lib/chat-images";
import { removeUpload } from "@/lib/upload-removal";
import { parseWallpaper } from "@/lib/wallpapers";

/**
 * Pictures people upload for a room's wall, on the data volume beside the chat
 * images. The room (`offices.wallpaper`) alone says which file is shown; every
 * upload gets its own, so two saves at once never write the same one.
 */

/** On the same data volume as the database, so a backup has them. */
export function wallpaperDirectory(): string {
  return path.join(chatImageDirectory(), "wallpapers");
}

const OFFICE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** One stored picture on disk, or null for anything that must never become a path. */
export function wallpaperPath(officeId: string, version: string): string | null {
  return OFFICE_ID.test(officeId) && parseWallpaper(`upload:${version}`)
    ? path.join(wallpaperDirectory(), `${officeId}.${version}`)
    : null;
}

/** Its small copy for the floor, beside it. A room hung before there was one has none. */
export function wallpaperCardPath(officeId: string, version: string): string | null {
  const file = wallpaperPath(officeId, version);
  return file && `${file}_c`;
}

/** The upload a stored value names, if it names one. */
export function wallpaperVersion(value: string | null | undefined): string | null {
  const wallpaper = parseWallpaper(value);
  return wallpaper?.kind === "upload" ? wallpaper.version : null;
}

type Store = Pick<typeof database, "select" | "update">;

/**
 * Hang a wallpaper and say which upload it replaced. Run it in the transaction
 * that checked the person may: of two saves at once, each then deletes exactly
 * the picture it took the place of.
 */
export function swapWallpaper(tx: Store, officeId: string, value: string | null): string | null {
  const before = tx.select({ wallpaper: offices.wallpaper }).from(offices).where(eq(offices.id, officeId)).get();
  tx.update(offices).set({ wallpaper: value }).where(eq(offices.id, officeId)).run();
  return wallpaperVersion(before?.wallpaper);
}

/** Delete a picture its room no longer names. Held while a backup runs (src/lib/upload-removal.ts). */
export async function discardWallpaper(officeId: string, version: string | null): Promise<void> {
  if (!version) return;
  for (const file of [wallpaperPath(officeId, version), wallpaperCardPath(officeId, version)]) {
    if (file) await removeUpload(file).catch((error) => console.error("Failed to delete a replaced wallpaper:", error));
  }
}

/** Old enough that no save is still on its way to naming it. */
const ORPHAN_AGE_MS = 10 * 60_000;

/**
 * Delete stored pictures no room names: one a save left behind when it died
 * half way, or one whose room is gone. Only old ones, since a fresh file may
 * be another save in flight. A failure is logged, never the save's failure.
 */
export async function sweepWallpapers(store: Pick<Store, "select">): Promise<void> {
  try {
    const names = await readdir(wallpaperDirectory());
    const kept = new Set(store.select({ id: offices.id, wallpaper: offices.wallpaper }).from(offices)
      .where(like(offices.wallpaper, "upload:%")).all()
      .flatMap((room) => {
        const name = `${room.id}.${wallpaperVersion(room.wallpaper)}`;
        return [name, `${name}_c`];
      }));
    const cutoff = Date.now() - ORPHAN_AGE_MS;
    await Promise.all(names.filter((name) => !kept.has(name)).map(async (name) => {
      const file = path.join(wallpaperDirectory(), name);
      try {
        // A `.part` was never named by any database, so no backup needs it.
        if ((await stat(file)).mtimeMs < cutoff) await (name.endsWith(".part") ? unlink(file) : removeUpload(file));
      } catch {
        // Gone already, or not ours to remove: the next upload looks again.
      }
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Failed to sweep old wallpapers:", error);
  }
}
