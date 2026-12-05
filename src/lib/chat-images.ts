/**
 * Images in chat: what is accepted, where the bytes live, and how an upload
 * becomes part of a message.
 *
 * An image is uploaded the moment it is pasted or dropped, so sending is as
 * quick as a text message. Until its message commits it belongs only to the
 * uploader; the send links it in the same transaction as the message, and
 * from then on it is visible to exactly the people who can read that message.
 */

import path from "node:path";
import { and, asc, eq, inArray, isNull, or, sum } from "drizzle-orm";
import { chatImages, conversations, messages, officeMessages, offices, workspaces } from "@/lib/db/schema";
import { hasAccess } from "@/lib/access";
import type { db as database } from "@/lib/db";

export const CHAT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const CHAT_IMAGES_PER_MESSAGE = 4;
/** Uploads nobody sent are deleted after this. */
export const CHAT_IMAGE_UNSENT_TTL_MS = 24 * 60 * 60 * 1000;
/** How many unsent uploads one person may hold at once. */
export const CHAT_IMAGE_UNSENT_LIMIT = 20;

export type ChatImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
/** What a message carries about each image; the bytes are at `chatImageUrl` (src/lib/chat-image-upload.ts). */
export type ChatImage = { id: string; width: number; height: number };

/**
 * The type the bytes actually are, from their signature. The browser's claim
 * is never trusted, and SVG is never accepted: it is a document that can run
 * script, not a picture.
 */
export function sniffChatImage(bytes: Uint8Array): ChatImageMime | null {
  const starts = (...signature: number[]) => signature.every((byte, index) => bytes[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

/**
 * Pixels a picture may decode to. Every reader's browser decodes what it is
 * sent, so a small file declaring a huge canvas (a decompression bomb) is
 * refused. 50 megapixels is well past any phone camera or 8K screenshot.
 */
export const CHAT_IMAGE_MAX_PIXELS = 50_000_000;

/**
 * The size the file itself declares, read from its header. Never taken from
 * the uploader: the stored size reserves layout space for every reader, and
 * the header is what their browser will actually decode. Null when the header
 * cannot be read.
 */
export function chatImageDimensions(bytes: Uint8Array, mime: ChatImageMime): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fits = (end: number) => end <= bytes.length;
  const ascii = (at: number, text: string) => fits(at + text.length) && [...text].every((char, index) => bytes[at + index] === char.charCodeAt(0));
  const sized = (width: number, height: number) => width > 0 && height > 0 ? { width, height } : null;
  switch (mime) {
    case "image/png":
      return ascii(12, "IHDR") && fits(24) ? sized(view.getUint32(16), view.getUint32(20)) : null;
    case "image/gif":
      return fits(13) ? gifExtent(bytes, view) : null;
    case "image/webp": {
      const u24 = (at: number) => bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
      if (ascii(12, "VP8X") && fits(30)) return sized(u24(24) + 1, u24(27) + 1);
      if (ascii(12, "VP8L") && fits(25) && bytes[20] === 0x2f) {
        const bits = view.getUint32(21, true);
        return sized((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
      }
      if (ascii(12, "VP8 ") && fits(30) && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        return sized(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
      }
      return null;
    }
    case "image/jpeg": {
      // Walk the segments to the frame header (SOF0–SOF15, except the DHT,
      // JPG and DAC markers that share the range), noting any EXIF rotation
      // on the way: a phone photo is often stored landscape and shown portrait.
      let at = 2;
      let orientation = 1;
      while (fits(at + 4)) {
        if (bytes[at] !== 0xff) return null;
        const marker = bytes[at + 1];
        if (marker === 0xff) { at += 1; continue; }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          if (!fits(at + 9)) return null;
          const [width, height] = [view.getUint16(at + 7), view.getUint16(at + 5)];
          // Orientations 5–8 turn the picture a quarter, swapping its sides.
          return orientation >= 5 && orientation <= 8 ? sized(height, width) : sized(width, height);
        }
        const length = view.getUint16(at + 2);
        if (marker === 0xe1 && ascii(at + 4, "Exif\0\0")) orientation = exifOrientation(view, at + 10, at + 2 + length) ?? orientation;
        at += 2 + length;
      }
      return null;
    }
  }
}

/** The EXIF Orientation tag (0x0112) in the first IFD of a TIFF block, if present. */
function exifOrientation(view: DataView, tiff: number, end: number): number | null {
  if (tiff + 8 > end || end > view.byteLength) return null;
  const order = view.getUint16(tiff);
  if (order !== 0x4949 && order !== 0x4d4d) return null;
  const little = order === 0x4949;
  const ifd = tiff + view.getUint32(tiff + 4, little);
  if (ifd + 2 > end) return null;
  const entries = view.getUint16(ifd, little);
  for (let index = 0; index < entries; index++) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > end) return null;
    if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little);
  }
  return null;
}

/**
 * A GIF's real extent: each frame carries its own position and size and may
 * reach past the logical screen, which browsers grow to fit. Walks the blocks
 * (extensions and frames, skipping their data) to the trailer.
 */
function gifExtent(bytes: Uint8Array, view: DataView): { width: number; height: number } | null {
  let width = view.getUint16(6, true);
  let height = view.getUint16(8, true);
  const table = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);
  const skipBlocks = (from: number) => {
    let at = from;
    while (at < bytes.length && bytes[at] !== 0) at += bytes[at] + 1;
    return at + 1;
  };
  let at = 13 + table(bytes[10]);
  let frames = 0;
  while (at < bytes.length && bytes[at] !== 0x3b) {
    if (bytes[at] === 0x21) { at = skipBlocks(at + 2); continue; }
    if (bytes[at] !== 0x2c || at + 10 > bytes.length) break;
    width = Math.max(width, view.getUint16(at + 1, true) + view.getUint16(at + 5, true));
    height = Math.max(height, view.getUint16(at + 3, true) + view.getUint16(at + 7, true));
    frames++;
    // Local colour table, the LZW code size byte, then the image data blocks.
    at = skipBlocks(at + 10 + table(bytes[at + 9]) + 1);
  }
  return frames && width > 0 && height > 0 ? { width, height } : null;
}

/**
 * Beside the database, so images live and are backed up wherever the data
 * does (the `app_data` volume in production).
 */
export function chatImageDirectory(): string {
  // A runtime location, not a source file: keep the bundler from tracing it.
  return path.join(path.dirname(path.resolve(/*turbopackIgnore: true*/ process.env.DATABASE_PATH || "./data/huddlecafe.db")), "uploads");
}

/** Ids are nanoids; anything else must never reach a file path. */
export function chatImagePath(id: string): string | null {
  return /^[A-Za-z0-9_-]{10,64}$/.test(id) ? path.join(chatImageDirectory(), id) : null;
}

type Store = Pick<typeof database, "select" | "update">;
// The workspace is the one whose storage the image counts against: the room's,
// or the direct message thread's (null for threads from before scoping).
type Link = ({ dmMessageId: string } | { officeMessageId: string }) & { workspaceId: string | null };

/**
 * Whether every id is an unsent upload of this sender. Run inside the send's
 * transaction, before the message is written, so a stale or foreign id fails
 * the send instead of leaving a message without its pictures.
 */
export function canAttachChatImages(store: Store, uploaderId: string, ids: string[]): boolean {
  if (!ids.length) return true;
  if (new Set(ids).size !== ids.length) return false;
  const rows = store.select({ id: chatImages.id }).from(chatImages).where(and(
    inArray(chatImages.id, ids), eq(chatImages.uploaderId, uploaderId),
    isNull(chatImages.dmMessageId), isNull(chatImages.officeMessageId),
  )).all();
  return rows.length === ids.length;
}

/** Check only checked, new attachments, inside the same IMMEDIATE send transaction. */
export function chatImageQuotaRefusal(store: Pick<Store, "select">, workspaceId: string | null, ids: string[]) {
  if (!workspaceId || !ids.length) return null;
  const configured = store.select({ quota: workspaces.uploadQuotaMb }).from(workspaces).where(eq(workspaces.id, workspaceId)).get()?.quota;
  const fallback = process.env.WORKSPACE_UPLOAD_QUOTA_MB;
  const quota = configured ?? (fallback && /^[1-9]\d*$/.test(fallback) && Number.isSafeInteger(Number(fallback)) ? Number(fallback) : null);
  if (!quota) return null;
  const used = Number(store.select({ bytes: sum(chatImages.size) }).from(chatImages).where(eq(chatImages.workspaceId, workspaceId)).get()?.bytes ?? 0);
  const added = Number(store.select({ bytes: sum(chatImages.size) }).from(chatImages).where(inArray(chatImages.id, ids)).get()?.bytes ?? 0);
  if (used + added <= quota * 1_048_576) return null;
  return { success: false as const, code: "UPLOAD_QUOTA_EXCEEDED" as const,
    error: `This workspace has used its ${quota} MB of image storage. Remove the attachments or ask its owner to increase the limit.` };
}

/** Link checked uploads to the message just written, in the order given. */
export function attachChatImages(store: Store, ids: string[], link: Link): void {
  ids.forEach((id, position) => {
    store.update(chatImages).set({ ...link, position }).where(eq(chatImages.id, id)).run();
  });
}

/** The images of each message, in order. Messages without any are absent. */
export function chatImagesFor(store: Store, kind: "dm" | "office", messageIds: string[]): Map<string, ChatImage[]> {
  const byMessage = new Map<string, ChatImage[]>();
  if (!messageIds.length) return byMessage;
  const column = kind === "dm" ? chatImages.dmMessageId : chatImages.officeMessageId;
  const rows = store.select({ id: chatImages.id, width: chatImages.width, height: chatImages.height, messageId: column })
    .from(chatImages).where(inArray(column, messageIds))
    .orderBy(asc(chatImages.position)).all();
  for (const { messageId, ...image } of rows) {
    if (!messageId) continue;
    byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), image]);
  }
  return byMessage;
}

/** The ids attached to one message, for comparing a retry with its commit. */
export function attachedChatImageIds(store: Store, kind: "dm" | "office", messageId: string): string[] {
  return chatImagesFor(store, kind, [messageId]).get(messageId)?.map((image) => image.id) ?? [];
}

type ReadStore = Pick<typeof database, "select">;

/**
 * Whether `userId` may see an image: the uploader while it is unsent (it is in
 * their composer), and from then on only readers of its message, the sender
 * included, so leaving a workspace ends access to what you posted there too. A DM image goes to the two
 * participants; a room image to current members of the room's workspace who
 * can read it (src/lib/access), exactly like the text beside it.
 */
export function viewableChatImage(store: ReadStore, userId: string, id: string) {
  const image = store.select().from(chatImages).where(eq(chatImages.id, id)).get();
  if (!image) return null;
  if (!image.dmMessageId && !image.officeMessageId) return image.uploaderId === userId ? image : null;
  // A withdrawn message has no readers, so its pictures have no audience
  // either. The rows stay with the message rather than being deleted, so the
  // bytes on disk can still be found and swept later.
  if (image.dmMessageId) {
    const thread = store.select({ id: conversations.id, workspaceId: conversations.workspaceId }).from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(and(eq(messages.id, image.dmMessageId), isNull(messages.deletedAt),
        or(eq(conversations.participant1Id, userId), eq(conversations.participant2Id, userId)))).get();
    if (!thread) return null;
    // A scoped thread's pictures follow its workspace, like its messages:
    // leaving the workspace ends the audience. Legacy threads are
    // participant-only, as they are everywhere else.
    if (thread.workspaceId && !hasAccess(store, userId, thread.workspaceId, "read")) return null;
    return image;
  }
  if (image.officeMessageId) {
    const room = store.select({ workspaceId: offices.workspaceId }).from(officeMessages)
      .innerJoin(offices, eq(offices.id, officeMessages.officeId))
      .where(and(eq(officeMessages.id, image.officeMessageId), isNull(officeMessages.deletedAt))).get();
    return room && hasAccess(store, userId, room.workspaceId, "read") ? image : null;
  }
  return null;
}
