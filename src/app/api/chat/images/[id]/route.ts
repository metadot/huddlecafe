import { readFile } from "node:fs/promises";
import { removeUpload } from "@/lib/upload-removal";
import { NextRequest, NextResponse } from "next/server";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { chatImages } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { chatImagePath, viewableChatImage } from "@/lib/chat-images";

type Context = { params: Promise<{ id: string }> };

/**
 * One chat image, to the people who can read its message. Anyone else gets the
 * same 404 as for an id that never existed, so ids reveal nothing.
 */
export async function GET(request: NextRequest, { params }: Context) {
  const user = await getCurrentUser();
  if (!user) return new NextResponse(null, { status: 401 });
  const { id } = await params;
  const file = chatImagePath(id);
  const image = file ? viewableChatImage(db, user.id, id) : null;
  if (!file || !image) return new NextResponse(null, { status: 404 });

  // An id always names the same bytes, so the id is the validator. Asked on
  // every use (no-cache) and answered only after the access check above, so
  // someone who loses access loses the cached copy too.
  const etag = `"${image.id}"`;
  const caching = { ETag: etag, "Cache-Control": "private, no-cache" };
  if (request.headers.get("if-none-match") === etag) return new NextResponse(null, { status: 304, headers: caching });

  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch {
    return new NextResponse(null, { status: 404 });
  }
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": image.mime,
      "Content-Length": String(bytes.length),
      ...caching,
      "X-Content-Type-Options": "nosniff",
      // Opened on its own it is a picture, never a page that can run anything.
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      "Content-Disposition": "inline",
    },
  });
}

/** Take an image back out of the composer before it was sent. */
export async function DELETE(_request: NextRequest, { params }: Context) {
  const user = await getCurrentUser();
  if (!user) return new NextResponse(null, { status: 401 });
  const { id } = await params;
  const file = chatImagePath(id);
  if (!file) return new NextResponse(null, { status: 404 });
  const removed = db.delete(chatImages).where(and(
    eq(chatImages.id, id), eq(chatImages.uploaderId, user.id),
    isNull(chatImages.dmMessageId), isNull(chatImages.officeMessageId),
  )).run();
  // Sent images are part of the conversation now; they are not the sender's to pull.
  if (!removed.changes) return new NextResponse(null, { status: 404 });
  await removeUpload(file).catch(() => {});
  return new NextResponse(null, { status: 204 });
}
