/**
 * The files the app serves as they are, which src/proxy.ts lets through
 * without a session: what public/ holds, and the metadata
 * files Next builds from src/app (favicon.ico, apple-icon.png, manifest.ts).
 *
 * A browser fetches several of them without cookies (the manifest, and the
 * icons it names, for an installed app), so they cannot require a session.
 * The list is explicit on purpose. The proxy's matcher used to skip every path
 * with a dot in it, and the dynamic routes match dotted paths too, so a server
 * action POSTed to /chat/x.y skipped session routing. A file added to public/
 * must be added here as well; tests/site-access.test.mjs fails until it is.
 *
 * Everything under /_next/static (the bundles, and the noise-suppression model
 * and wasm Turbopack emits there) is left out by the matcher itself.
 */
const STATIC_FILES = new Set([
  "/favicon.ico",
  "/apple-icon.png",
  "/manifest.webmanifest",
  "/sw.js",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-192.png",
  "/icon-maskable-512.png",
  "/radio-covers.webp",
  "/radio-brush.png",
  "/radio-skins/jackie-chan.webp",
  "/radio-skins/midnight-drive.webp",
]);

// Room extras artwork and its licence: one level deep, no dots but the extension.
const ROOM_EXTENSION_ASSET = /^\/room-extensions\/[A-Za-z0-9-]+\.(?:svg|txt)$/;
// The stock wallpapers and their small versions, named the same way.
const WALLPAPER_PHOTO = /^\/wallpapers\/[a-z-]+\.webp$/;

export function isStaticFile(pathname: string): boolean {
  return STATIC_FILES.has(pathname) || ROOM_EXTENSION_ASSET.test(pathname) || WALLPAPER_PHOTO.test(pathname);
}
