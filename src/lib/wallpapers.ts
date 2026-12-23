/**
 * What hangs on a room's wall: a photo from the set that ships with the app, an
 * animated dithered pattern, or a picture somebody uploaded. One short text
 * value on the room (`offices.wallpaper`) says which:
 *
 *   photo:lake        a bundled photo in public/wallpapers
 *   motion:tide       an animated pattern, drawn in the browser
 *   upload:<version>  this room's own picture (src/lib/wallpaper-files.ts)
 *   null              a plain wall in the theme's colour
 *
 * Nothing here imports anything, because the database schema reads it for the
 * default of a new room.
 */

export type StockPhoto = { id: string; label: string; group: PhotoGroup };
export type PhotoGroup = "Nature" | "City" | "Abstract" | "Indoors";

export const PHOTO_GROUPS: PhotoGroup[] = ["Nature", "City", "Abstract", "Indoors"];

/** Bundled, not fetched from a photo site: opening a room should tell nobody else about it. */
export const STOCK_PHOTOS: StockPhoto[] = [
  { id: "mountains", label: "Mountains", group: "Nature" },
  { id: "beach", label: "Beach", group: "Nature" },
  { id: "lake", label: "Green valley", group: "Nature" },
  { id: "desert", label: "Desert", group: "Nature" },
  { id: "canyon", label: "River valley", group: "Nature" },
  { id: "aurora", label: "Northern lights", group: "Nature" },
  { id: "forest", label: "Forest", group: "Nature" },
  { id: "ocean-waves", label: "Open sea", group: "Nature" },
  { id: "city-skyline", label: "Skyline", group: "City" },
  { id: "night-lights", label: "Evening street", group: "City" },
  { id: "bridge", label: "Avenue", group: "City" },
  { id: "architecture", label: "Towers", group: "City" },
  { id: "gradient-waves", label: "Marbled paint", group: "Abstract" },
  { id: "paint-swirl", label: "Ink in water", group: "Abstract" },
  { id: "color-splash", label: "Colour haze", group: "Abstract" },
  { id: "neon-lines", label: "Violet fade", group: "Abstract" },
  { id: "minimal-desk", label: "Quiet hall", group: "Indoors" },
  { id: "plants", label: "Cactus", group: "Indoors" },
  { id: "coffee", label: "Coffee", group: "Indoors" },
  { id: "library", label: "Reading room", group: "Indoors" },
];

export type MotionPattern = {
  id: string;
  label: string;
  /** Dark to light. The pattern is dithered between neighbours, so these are the only colours in it. */
  colors: [string, string, string, string];
  /** How fast it drifts; 1 is a slow swell. */
  speed: number;
  /** Size of the shapes; larger is finer. */
  scale: number;
};

/** Animated patterns. The colours are the picture itself, like a photo's, so they do not follow the theme. */
export const MOTION_PATTERNS: MotionPattern[] = [
  { id: "tide", label: "Tide", colors: ["#0b1d33", "#14506b", "#3f9aa3", "#c9e8dc"], speed: 1, scale: 1.5 },
  { id: "ember", label: "Ember", colors: ["#1f0d14", "#6e1f2b", "#d2562f", "#f7bf6a"], speed: 1.2, scale: 1.7 },
  { id: "ink", label: "Ink", colors: ["#0d0e12", "#2b2e38", "#6a7080", "#d6d8de"], speed: 0.8, scale: 1.4 },
  { id: "moss", label: "Moss", colors: ["#10201a", "#28503a", "#709a55", "#e3e3a8"], speed: 0.7, scale: 1.9 },
  { id: "plum", label: "Plum", colors: ["#1a1030", "#4b2a78", "#a8579f", "#f4b9b6"], speed: 0.9, scale: 1.5 },
  { id: "shore", label: "Shore", colors: ["#1f5f78", "#69b2b5", "#ecd9ae", "#fbf3e2"], speed: 1, scale: 1.3 },
];

/** Names one upload on disk and in the address; never anything a path could abuse. */
const VERSION = /^[A-Za-z0-9_-]{1,32}$/;

export type Wallpaper =
  | { kind: "photo"; photo: StockPhoto }
  | { kind: "motion"; pattern: MotionPattern }
  | { kind: "upload"; version: string };

/** What a stored value means, or null for a plain wall and for anything this build does not know. */
export function parseWallpaper(value: unknown): Wallpaper | null {
  if (typeof value !== "string") return null;
  const at = value.indexOf(":");
  const kind = value.slice(0, at);
  const id = value.slice(at + 1);
  if (kind === "photo") {
    const photo = STOCK_PHOTOS.find((entry) => entry.id === id);
    return photo ? { kind, photo } : null;
  }
  if (kind === "motion") {
    const pattern = MOTION_PATTERNS.find((entry) => entry.id === id);
    return pattern ? { kind, pattern } : null;
  }
  return kind === "upload" && VERSION.test(id) ? { kind, version: id } : null;
}

/**
 * Whether someone may pick this value directly. An upload may not: only the
 * upload route names one, once its file is on disk.
 */
export function isPickableWallpaper(value: unknown): value is string | null {
  return value === null || ["photo", "motion"].includes(parseWallpaper(value)?.kind ?? "");
}

/** A new room's wall: one of the photos, so no two rooms on a new floor need look alike. */
export function randomWallpaper(random: () => number = Math.random): string {
  return `photo:${STOCK_PHOTOS[Math.floor(random() * STOCK_PHOTOS.length) % STOCK_PHOTOS.length].id}`;
}

/** A wallpaper this tab just saved, and what the feed said when it did. */
export type JustHung = { value: string | null; over: string | null };

/**
 * What hangs in the room now. The feed is a few seconds behind, so your own
 * save shows until the feed says anything other than what it replaced; from
 * then on the feed is right, whoever changed it last.
 */
export function hungWallpaper(fed: string | null, justHung: JustHung | null): string | null {
  return justHung && justHung.over === fed ? justHung.value : fed;
}

export const photoAddress = (id: string) => `/wallpapers/${id}.webp`;
export const photoThumbAddress = (id: string) => `/wallpapers/${id}-thumb.webp`;
/** The version is in the address, so a replaced picture is never hidden behind the old one. */
export const uploadAddress = (officeId: string, version: string) =>
  `/api/offices/${encodeURIComponent(officeId)}/wallpaper?v=${version}`;

/** Limits on an upload, shared by the picker and the route. The browser shrinks a picture first. */
export const WALLPAPER_MAX_BYTES = 8 * 1024 * 1024;
export const WALLPAPER_MAX_SIDE = 4096;
/** What the browser shrinks a picture to before sending it. */
export const WALLPAPER_SHRINK_SIDE = 2560;
/** The largest file the picker will try to open. */
export const WALLPAPER_SOURCE_MAX_BYTES = 40 * 1024 * 1024;
