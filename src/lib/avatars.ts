import path from "node:path";
import { chatImageDirectory } from "@/lib/chat-images";

/**
 * Profile pictures people upload. The browser crops and shrinks one to a
 * small square before it is sent, so these limits are generous: they keep
 * the disk and the decoder safe, not the look.
 */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
/** Longest side a stored picture may declare. */
export const AVATAR_MAX_SIDE = 2048;

/** Beside the chat images, on the same data volume as the database. */
export function avatarDirectory(): string {
  return path.join(chatImageDirectory(), "avatars");
}

const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const VERSION = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * One stored picture on disk. Every upload gets its own file, named by its
 * version, so two saves at once never write the same file, and the account
 * (`users.avatarUrl`) alone says which one is shown. Null for anything that
 * must never become a path.
 */
export function avatarPath(userId: string, version: string): string | null {
  return USER_ID.test(userId) && VERSION.test(version)
    ? path.join(avatarDirectory(), `${userId}.${version}`)
    : null;
}

/** The version an account's avatarUrl names, when it is a picture stored here. */
export function avatarVersion(userId: string, avatarUrl: string | null | undefined): string | null {
  const prefix = `/api/avatars/${encodeURIComponent(userId)}?v=`;
  if (!avatarUrl?.startsWith(prefix)) return null;
  const version = avatarUrl.slice(prefix.length);
  return VERSION.test(version) ? version : null;
}

/**
 * The address the account points at. The version changes with every upload,
 * so a new picture is never hidden behind the old one, in the participants
 * poll or anywhere else.
 */
export function avatarAddress(userId: string, version: string): string {
  return `/api/avatars/${encodeURIComponent(userId)}?v=${version}`;
}
