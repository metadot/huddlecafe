import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { removeUpload } from "@/lib/upload-removal";
import { NextRequest, NextResponse } from "next/server";
import { and, count, eq, inArray, isNull, lt } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { chatImages } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { readCapped } from "@/lib/http";
import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_MAX_PIXELS,
  CHAT_IMAGE_UNSENT_LIMIT,
  CHAT_IMAGE_UNSENT_TTL_MS,
  chatImageDimensions,
  chatImageDirectory,
  chatImagePath,
  sniffChatImage,
} from "@/lib/chat-images";

const fail = (status: number, error: string) => NextResponse.json({ error }, { status });
/** Room for the multipart boundaries around the file. */
const ENVELOPE_BYTES = 64 * 1024;

/**
 * Forget uploads nobody sent within a day: rows first, then their files,
 * including a `.part` left by a crash between writing and renaming.
 */
async function sweepUnsent(): Promise<void> {
  const stale = db.select({ id: chatImages.id }).from(chatImages).where(and(
    isNull(chatImages.dmMessageId), isNull(chatImages.officeMessageId),
    lt(chatImages.createdAt, new Date(Date.now() - CHAT_IMAGE_UNSENT_TTL_MS)),
  )).limit(100).all().map((row) => row.id);
  if (!stale.length) return;
  db.delete(chatImages).where(and(inArray(chatImages.id, stale),
    isNull(chatImages.dmMessageId), isNull(chatImages.officeMessageId))).run();
  // The image a row named waits while a backup runs (src/lib/upload-removal.ts); a `.part` never was named.
  await Promise.all(stale.flatMap((id) => [removeUpload(chatImagePath(id)!), unlink(`${chatImagePath(id)!}.part`)])
    .map((removal) => removal.catch(() => {})));
}

/**
 * Upload one image for the composer. It belongs to the uploader alone until a
 * send attaches it to a message. A route handler rather than a server action:
 * actions cap request bodies at 1 MB for the whole app, and screenshots are
 * bigger than that.
 */
export async function POST(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return fail(401, "Your session expired. Sign in again to send images.");

  const raw = await readCapped(request, CHAT_IMAGE_MAX_BYTES + ENVELOPE_BYTES).catch(() => undefined);
  if (raw === null) return fail(413, "Images can be up to 10 MB.");
  if (!raw) return fail(400, "The upload could not be read.");

  let form: FormData;
  try {
    form = await new Response(raw, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return fail(400, "The upload could not be read.");
  }
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) return fail(400, "The upload could not be read.");
  if (file.size > CHAT_IMAGE_MAX_BYTES) return fail(413, "Images can be up to 10 MB.");

  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = sniffChatImage(bytes);
  if (!mime) return fail(415, "Only PNG, JPEG, GIF and WebP images can be sent.");
  const size = chatImageDimensions(bytes, mime);
  if (!size) return fail(415, "That image could not be read. Try saving it again as PNG or JPEG.");
  if (size.width * size.height > CHAT_IMAGE_MAX_PIXELS) return fail(415, "That image is too large to show. Send a smaller copy.");

  try {
    await sweepUnsent();
    // Count and claim in one write lock, before any bytes reach the disk, so
    // a burst of parallel uploads cannot all see room under the cap.
    const id = db.transaction((tx) => {
      const pending = tx.select({ count: count() }).from(chatImages).where(and(
        eq(chatImages.uploaderId, user.id), isNull(chatImages.dmMessageId), isNull(chatImages.officeMessageId),
      )).get()?.count ?? 0;
      if (pending >= CHAT_IMAGE_UNSENT_LIMIT) return null;
      const claimed = nanoid();
      tx.insert(chatImages).values({ id: claimed, uploaderId: user.id, mime, size: bytes.length, ...size }).run();
      return claimed;
    }, { behavior: "immediate" });
    if (!id) return fail(429, "Send or remove some of the images you attached first.");

    const target = chatImagePath(id)!;
    try {
      await mkdir(chatImageDirectory(), { recursive: true });
      // Written aside and renamed, so a reader never sees half a file.
      await writeFile(`${target}.part`, bytes);
      await rename(`${target}.part`, target);
    } catch (error) {
      db.delete(chatImages).where(eq(chatImages.id, id)).run();
      await unlink(`${target}.part`).catch(() => {});
      throw error;
    }
    return NextResponse.json({ id, ...size }, { status: 201 });
  } catch (error) {
    console.error("Failed to store a chat image:", error);
    return fail(503, "The image could not be saved. Please try again.");
  }
}
