import { createHash } from "node:crypto";

/**
 * Real photos for people who already have one on the internet.
 *
 * Most people never upload a picture, so without this the only picture most
 * accounts would ever show is the initials tile. Gravatar keys a public photo by email address,
 * which is the one identifier every account here already has. When a stored
 * `avatarUrl` exists it wins; otherwise the avatar is looked up there.
 *
 * `d=404` is the load-bearing parameter: with it, an address that has no
 * Gravatar gets an HTTP 404 rather than a placeholder face, and the avatar
 * component (Radix) answers a failed image by showing the initials tile, so
 * people without a photo look exactly as they did before.
 *
 * Server-side only: the hash is computed here, never in the browser, and the
 * resulting URL is what crosses to the client as `avatarUrl`.
 *
 * A lookup sends every viewer's browser to Gravatar with a hash of each face's
 * address, so a self-hoster can turn it off with `GRAVATAR_ENABLED=false`.
 */

let warnedInvalid = false;
/**
 * Runtime, server-only switch, read the way `ROOM_EXTENSIONS_ENABLED` is:
 * unset or "true" is on, "false" is off, and anything else fails closed (off)
 * and warns once, since a typo should not leak addresses to a third party.
 */
export function gravatarEnabled(value = process.env.GRAVATAR_ENABLED): boolean {
  if (value === undefined || value === "true") return true;
  if (value !== "false" && !warnedInvalid) {
    warnedInvalid = true;
    console.warn("[gravatar]", {
      operation: "configuration",
      code: "invalid_flag",
      variable: "GRAVATAR_ENABLED",
      accepted: ["true", "false"],
    });
  }
  return false;
}

/** Gravatar's hash input: the address trimmed and lowercased, SHA-256 hex. */
export function gravatarUrl(email: string, size = 160): string {
  const hash = createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
  return `https://www.gravatar.com/avatar/${hash}?s=${size}&d=404`;
}

/**
 * The picture to show for a user: their stored photo when they have one,
 * else their Gravatar when their email has one (decided by the 404 above) and
 * lookups are on, else null and the initials tile.
 */
export function resolvedAvatarUrl(user: {
  email?: string | null;
  avatarUrl?: string | null;
}): string | null {
  if (user.avatarUrl) return user.avatarUrl;
  if (!user.email || !user.email.trim() || !gravatarEnabled()) return null;
  return gravatarUrl(user.email);
}
