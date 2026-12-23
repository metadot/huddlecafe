/**
 * What hangs on a room's wall: a photo from the set that ships with the app, an
 * animated dithered pattern, or a picture somebody uploaded. One short text
 * value on the room (`offices.wallpaper`) says which:
 *
 *   photo:lake        a bundled photo in public/wallpapers
 *   motion:tide       an animated pattern, drawn in the browser
 *   upload:<version>  this room's own picture (src/lib/wallpaper-files.ts), with
 *                     its mood behind it: upload:<version>:<hue>.<chroma x 1000>
 *   null              a plain wall in the theme's colour
 *
 * Nothing here imports anything, because the database schema reads it for the
 * default of a new room.
 */

/** The colour a picture leaves you with (src/lib/mood.ts), which tints the room's card on the floor. */
type Mood = { hue: number; chroma: number };

export type StockPhoto = { id: string; label: string; group: PhotoGroup; mood: Mood };
export type PhotoGroup = "Nature" | "City" | "Abstract" | "Indoors";

export const PHOTO_GROUPS: PhotoGroup[] = ["Nature", "City", "Abstract", "Indoors"];

/**
 * Each mood is `moodOf` run over the photo once (`scripts/photo-moods.mts`),
 * so a floor of cards does not have to decode twenty pictures to be tinted.
 * Bundled, not fetched from a photo site: opening a room should tell nobody else about it.
 */
export const STOCK_PHOTOS: StockPhoto[] = [
  { id: "mountains", label: "Mountains", group: "Nature", mood: { hue: 268, chroma: 0.063 } },
  { id: "beach", label: "Beach", group: "Nature", mood: { hue: 52, chroma: 0.043 } },
  { id: "lake", label: "Green valley", group: "Nature", mood: { hue: 121, chroma: 0.09 } },
  { id: "desert", label: "Desert", group: "Nature", mood: { hue: 46, chroma: 0.09 } },
  { id: "canyon", label: "River valley", group: "Nature", mood: { hue: 245, chroma: 0.064 } },
  { id: "aurora", label: "Northern lights", group: "Nature", mood: { hue: 262, chroma: 0.09 } },
  { id: "forest", label: "Forest", group: "Nature", mood: { hue: 111, chroma: 0.065 } },
  { id: "ocean-waves", label: "Open sea", group: "Nature", mood: { hue: 221, chroma: 0.052 } },
  { id: "city-skyline", label: "Skyline", group: "City", mood: { hue: 250, chroma: 0.053 } },
  { id: "night-lights", label: "Evening street", group: "City", mood: { hue: 273, chroma: 0.063 } },
  { id: "bridge", label: "Avenue", group: "City", mood: { hue: 242, chroma: 0.022 } },
  { id: "architecture", label: "Towers", group: "City", mood: { hue: 254, chroma: 0.033 } },
  { id: "gradient-waves", label: "Marbled paint", group: "Abstract", mood: { hue: 325, chroma: 0.09 } },
  { id: "paint-swirl", label: "Ink in water", group: "Abstract", mood: { hue: 240, chroma: 0.09 } },
  { id: "color-splash", label: "Colour haze", group: "Abstract", mood: { hue: 247, chroma: 0.09 } },
  { id: "neon-lines", label: "Violet fade", group: "Abstract", mood: { hue: 308, chroma: 0.09 } },
  { id: "minimal-desk", label: "Quiet hall", group: "Indoors", mood: { hue: 56, chroma: 0.021 } },
  { id: "plants", label: "Cactus", group: "Indoors", mood: { hue: 50, chroma: 0.032 } },
  { id: "coffee", label: "Coffee", group: "Indoors", mood: { hue: 57, chroma: 0.055 } },
  { id: "library", label: "Reading room", group: "Indoors", mood: { hue: 50, chroma: 0.029 } },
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
  mood: Mood;
};

/** Animated patterns. The colours are the picture itself, like a photo's, so they do not follow the theme. */
export const MOTION_PATTERNS: MotionPattern[] = [
  { id: "tide", label: "Tide", colors: ["#0b1d33", "#14506b", "#3f9aa3", "#c9e8dc"], speed: 1, scale: 1.5, mood: { hue: 217, chroma: 0.09 } },
  { id: "ember", label: "Ember", colors: ["#1f0d14", "#6e1f2b", "#d2562f", "#f7bf6a"], speed: 1.2, scale: 1.7, mood: { hue: 29, chroma: 0.09 } },
  { id: "ink", label: "Ink", colors: ["#0d0e12", "#2b2e38", "#6a7080", "#d6d8de"], speed: 0.8, scale: 1.4, mood: { hue: 269, chroma: 0.023 } },
  { id: "moss", label: "Moss", colors: ["#10201a", "#28503a", "#709a55", "#e3e3a8"], speed: 0.7, scale: 1.9, mood: { hue: 123, chroma: 0.09 } },
  { id: "plum", label: "Plum", colors: ["#1a1030", "#4b2a78", "#a8579f", "#f4b9b6"], speed: 0.9, scale: 1.5, mood: { hue: 298, chroma: 0.09 } },
  { id: "shore", label: "Shore", colors: ["#1f5f78", "#69b2b5", "#ecd9ae", "#fbf3e2"], speed: 1, scale: 1.3, mood: { hue: 214, chroma: 0.087 } },
];

/** Names one upload on disk and in the address; never anything a path could abuse. */
const UPLOAD = /^([A-Za-z0-9_-]{1,30})(?::(\d{1,3})\.(\d{1,3}))?$/;

export type Wallpaper =
  | { kind: "photo"; photo: StockPhoto }
  | { kind: "motion"; pattern: MotionPattern }
  | { kind: "upload"; version: string; mood: Mood | null };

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
  const upload = kind === "upload" ? UPLOAD.exec(id) : null;
  if (!upload) return null;
  const [, version, hue, chroma] = upload;
  // Numbers past what a mood can be are no mood, not a stranger one.
  const mood = hue !== undefined && Number(hue) < 360 && Number(chroma) <= 90 ? { hue: Number(hue), chroma: Number(chroma) / 1000 } : null;
  return { kind: "upload", version, mood };
}

/** The value that hangs an upload. */
export function uploadWallpaper(version: string, mood: Mood | null): string {
  const plain = `upload:${version}`;
  const toned = mood ? `${plain}:${Math.round(mood.hue)}.${Math.round(mood.chroma * 1000)}` : plain;
  const parsed = parseWallpaper(toned);
  return parsed?.kind === "upload" && parsed.mood ? toned : plain;
}

/** The colour of a room's wall, or null for a plain one and a picture nobody measured. */
export function wallpaperMood(value: string | null): Mood | null {
  const wallpaper = parseWallpaper(value);
  if (!wallpaper) return null;
  return wallpaper.kind === "photo" ? wallpaper.photo.mood : wallpaper.kind === "motion" ? wallpaper.pattern.mood : wallpaper.mood;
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
/** The size of a card on the floor. */
export const photoCardAddress = (id: string) => `/wallpapers/${id}-card.webp`;
export const photoThumbAddress = (id: string) => `/wallpapers/${id}-thumb.webp`;
/** The version is in the address, so a replaced picture is never hidden behind the old one. */
export const uploadAddress = (officeId: string, version: string) =>
  `/api/offices/${encodeURIComponent(officeId)}/wallpaper?v=${version}`;
/** The same picture at the size of a card. */
export const uploadCardAddress = (officeId: string, version: string) => `${uploadAddress(officeId, version)}&size=card`;

/** Limits on an upload, shared by the picker and the route. The browser shrinks a picture first. */
export const WALLPAPER_MAX_BYTES = 8 * 1024 * 1024;
export const WALLPAPER_MAX_SIDE = 4096;
/** What the browser shrinks a picture to before sending it. */
export const WALLPAPER_SHRINK_SIDE = 2560;
/** The small copy the browser sends along for the floor, and what the route takes at most. */
export const WALLPAPER_CARD = { width: 640, height: 400, maxBytes: 512 * 1024, maxSide: 1024 };
/** The largest file the picker will try to open. */
export const WALLPAPER_SOURCE_MAX_BYTES = 40 * 1024 * 1024;
