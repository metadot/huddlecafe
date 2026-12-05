import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { removeUpload } from "@/lib/upload-removal";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { readCapped } from "@/lib/http";
import { chatImageDimensions, sniffChatImage } from "@/lib/chat-images";
import { AVATAR_MAX_BYTES, AVATAR_MAX_SIDE, avatarAddress, avatarDirectory, avatarPath, avatarVersion } from "@/lib/avatars";

const fail = (status: number, error: string) => NextResponse.json({ error }, { status });
/** Room for the multipart boundaries around the file. */
const ENVELOPE_BYTES = 64 * 1024;

/**
 * Set your own profile picture. A route handler rather than a server action,
 * like chat images, because it carries a file. The bytes decide the type
 * (never SVG), and the account points at a new address each time.
 */
export async function POST(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return fail(401, "Your session expired. Sign in again.");

  const raw = await readCapped(request, AVATAR_MAX_BYTES + ENVELOPE_BYTES).catch(() => undefined);
  if (raw === null) return fail(413, "Pictures can be up to 2 MB.");
  if (!raw) return fail(400, "The upload could not be read.");

  let form: FormData;
  try {
    form = await new Response(raw, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return fail(400, "The upload could not be read.");
  }
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) return fail(400, "The upload could not be read.");
  if (file.size > AVATAR_MAX_BYTES) return fail(413, "Pictures can be up to 2 MB.");

  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = sniffChatImage(bytes);
  if (!mime) return fail(415, "Use a PNG, JPEG, GIF or WebP picture.");
  const size = chatImageDimensions(bytes, mime);
  if (!size || size.width > AVATAR_MAX_SIDE || size.height > AVATAR_MAX_SIDE) {
    return fail(415, "That picture is too large. Try a smaller one.");
  }

  const version = nanoid(10);
  const target = avatarPath(user.id, version);
  if (!target) return fail(400, "The upload could not be read.");
  try {
    await mkdir(avatarDirectory(), { recursive: true });
    // Written aside and renamed, so a reader never sees half a picture.
    await writeFile(`${target}.part`, bytes);
    await rename(`${target}.part`, target);
  } catch (error) {
    await unlink(`${target}.part`).catch(() => {});
    console.error("Failed to store a profile picture:", error);
    return fail(503, "The picture could not be saved. Please try again.");
  }

  const avatarUrl = avatarAddress(user.id, version);
  let replaced: string | null;
  try {
    replaced = swapAvatar(user.id, avatarUrl);
  } catch (error) {
    // Not the account's picture, so not served; nor kept.
    await unlink(target).catch(() => {});
    console.error("Failed to store a profile picture:", error);
    return fail(503, "The picture could not be saved. Please try again.");
  }
  await discard(user.id, replaced);
  await sweep(user.id);
  return NextResponse.json({ avatarUrl }, { status: 201 });
}

/**
 * Point the account at a new picture (or none) and say which stored one it
 * replaced, in one transaction: of two saves at once, each then deletes
 * exactly the picture it took the place of, never the other's.
 */
function swapAvatar(userId: string, avatarUrl: string | null): string | null {
  return db.transaction((tx) => {
    const before = tx.select({ avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, userId)).get();
    tx.update(users).set({ avatarUrl }).where(eq(users.id, userId)).run();
    return avatarVersion(userId, before?.avatarUrl);
  });
}

/** Old enough that no save is still on its way to pointing the account at it. */
const ORPHAN_AGE_MS = 10 * 60_000;

/**
 * Delete this person's stored pictures the account does not name, left by a
 * save that died between writing and the swap (or before deleting the one it
 * replaced). Only old ones: a fresh file may be another save in flight.
 */
async function sweep(userId: string) {
  // After the swap has committed: a failure here is logged, never reported
  // as the save or removal failing. The next one sweeps again.
  let keep: string | null;
  let names: string[];
  try {
    keep = avatarVersion(userId, db.select({ avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, userId)).get()?.avatarUrl);
    names = await readdir(avatarDirectory());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Failed to sweep old profile pictures:", error);
    return;
  }
  const cutoff = Date.now() - ORPHAN_AGE_MS;
  await Promise.all(names
    .filter((name) => name.startsWith(`${userId}.`) && name !== `${userId}.${keep}`)
    .map(async (name) => {
      const file = path.join(avatarDirectory(), name);
      try {
        // A `.part` left by a crashed save was never named by the database: deleted at once.
        if ((await stat(file)).mtimeMs < cutoff) await (name.endsWith(".part") ? unlink(file) : removeUpload(file));
      } catch {
        // Gone already, or not ours to remove: the next save looks again.
      }
    }));
}

/** Delete a picture the account no longer points at; it is not served either way. */
async function discard(userId: string, version: string | null) {
  const file = version ? avatarPath(userId, version) : null;
  if (!file) return;
  // Held while a backup runs, since the copied database may still name it (src/lib/upload-removal.ts).
  await removeUpload(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") console.error("Failed to delete a replaced profile picture:", error);
  });
}

/** Remove your picture: the account falls back to Gravatar, then initials. */
export async function DELETE() {
  const user = await getCurrentUser();
  if (!user) return fail(401, "Your session expired. Sign in again.");
  let removed: string | null;
  try {
    removed = swapAvatar(user.id, null);
  } catch (error) {
    console.error("Failed to remove a profile picture:", error);
    return fail(503, "The picture could not be removed. Please try again.");
  }
  await discard(user.id, removed);
  await sweep(user.id);
  return new NextResponse(null, { status: 204 });
}
