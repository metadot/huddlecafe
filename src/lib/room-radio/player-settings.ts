import { readStorageItem } from "@/lib/browser-storage";

export const EQ_FREQUENCIES = [31, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
export const EQ_LIMIT = 12;

type Curve = { readonly preamp: number; readonly bands: readonly number[] };
export const playerSkins = [
  { id: "classic", name: "Silver Hi-Fi", finish: "Brushed silver · amber display" },
  { id: "studio-vu", name: "Studio VU", finish: "Walnut cabinet · twin needle meters" },
  { id: "pocket", name: "Clear Shell", finish: "Translucent teal · pocket LCD" },
  { id: "jackie-chan", name: "Jackie Chan", finish: "Powder blue · action poster", artwork: "/radio-skins/jackie-chan.webp" },
  { id: "midnight-drive", name: "Midnight Drive", finish: "Hong Kong at night · neon display", artwork: "/radio-skins/midnight-drive.webp" },
  { id: "minimal", name: "Minimal", finish: "Workspace colors" },
] as const;
export type PlayerSkin = (typeof playerSkins)[number]["id"];

export const curves = {
  Loudness: { preamp: 0, bands: [6, 5, 4, 1, 0, 0, 0, 1, 2, 3] },
  Flat: { preamp: 0, bands: EQ_FREQUENCIES.map(() => 0) },
  Warm: { preamp: -3, bands: [3, 5, 4, 2, 0, 0, -1, -2, -2, -1] },
  Vocal: { preamp: -3, bands: [-4, -3, -2, -1, 1, 3, 4, 2, 0, -1] },
  Bright: { preamp: -3, bands: [-2, -2, -1, 0, 0, 1, 2, 4, 5, 3] },
} satisfies Record<string, Curve>;

type NamedPreset = keyof typeof curves;
export type Equalizer = { readonly enabled: boolean } & (
  | { readonly preset: NamedPreset; readonly custom?: Curve }
  | { readonly preset: "Custom"; readonly custom: Curve }
);
export const defaultEqualizer: Equalizer = { enabled: true, preset: "Loudness" };
type Point = { x: number; y: number };
export type RadioLayout = {
  /** Null until this person picks one: see `radioMode`. */
  mode: "full" | "mini" | "closed" | null;
  /** Where the mini player was left. */
  position: Point | null;
  /** Where the big player was left; null while it stands in the room. */
  fullPosition: Point | null;
};
const keys = { equalizer: "huddlecafe.radio.eq", skin: "huddlecafe.radio.skin", layout: "huddlecafe.radio.layout" };

function readPoint(value: unknown): Point | null {
  const point = value as Partial<Point> | null | undefined;
  return Number.isFinite(point?.x) && Number.isFinite(point?.y) ? { x: point!.x!, y: point!.y! } : null;
}

export function readRadioLayout(): RadioLayout {
  try {
    const saved = JSON.parse(readStorageItem(window.localStorage, keys.layout) ?? "null");
    if (saved?.mode === "mini" || saved?.mode === "closed" || saved?.mode === "full") {
      return { mode: saved.mode, position: readPoint(saved.position), fullPosition: readPoint(saved.fullPosition) };
    }
  } catch { /* No choice to restore when storage is unavailable. */ }
  return { mode: null, position: null, fullPosition: null };
}

/**
 * How the player shows. Somebody who never chose is not met by a stereo in a
 * quiet room, only by its button. With music on they get the whole player,
 * which says what is playing, how to stop it and who can see their address.
 */
export function radioMode(layout: RadioLayout, live: boolean): "full" | "mini" | "closed" {
  return layout.mode ?? (live ? "full" : "closed");
}

export function isNamedPreset(name: unknown): name is NamedPreset {
  return typeof name === "string" && Object.hasOwn(curves, name);
}

/** Radio volume runs from 0 to 1. A hardware-only volume control has no readable level. */
export function activeCurve(eq: Equalizer, volume: number | null): Curve {
  if (eq.preset === "Custom") return eq.custom;
  const curve = curves[eq.preset];
  if (eq.preset !== "Loudness") return curve;
  const strength = 1 - (volume ?? 0.5);
  return {
    // With hardware volume, leave headroom for the overlapping boosted bands.
    preamp: volume === null ? -4 : curve.preamp,
    bands: curve.bands.map(gain => Math.round(gain * strength)),
  };
}

function validGain(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= EQ_LIMIT;
}

function isCurve(value: unknown): value is Curve {
  if (!value || typeof value !== "object" || !("bands" in value) || !Array.isArray(value.bands)) return false;
  const bands = value.bands;
  return "preamp" in value && validGain(value.preamp) && bands.length === EQ_FREQUENCIES.length &&
    EQ_FREQUENCIES.every((_, i) => validGain(bands[i]));
}

export function isEqualizer(value: unknown): value is Equalizer {
  if (!value || typeof value !== "object" || !("enabled" in value) || typeof value.enabled !== "boolean" ||
      !("preset" in value)) return false;
  const custom = "custom" in value ? value.custom : undefined;
  return (custom === undefined || isCurve(custom)) &&
    (isNamedPreset(value.preset) || (value.preset === "Custom" && custom !== undefined));
}

function restoreEqualizer(saved: unknown): Equalizer {
  if (isEqualizer(saved)) return saved;
  if (!isCurve(saved) || "preset" in saved || !("enabled" in saved) || typeof saved.enabled !== "boolean" ||
      ("loudness" in saved && typeof saved.loudness !== "boolean")) return defaultEqualizer;

  // Older players stored gains and an independent Loudness switch. Only gains
  // that differ from the built-in curves are evidence of a listener's own preset.
  const match = (Object.keys(curves) as NamedPreset[]).find(name => name !== "Loudness" &&
    curves[name].preamp === saved.preamp && curves[name].bands.every((gain, i) => gain === saved.bands[i]));
  const loudness = "loudness" in saved ? saved.loudness : match === "Flat";
  if (match) return { enabled: saved.enabled, preset: loudness ? "Loudness" : match };
  return { enabled: saved.enabled, preset: loudness ? "Loudness" : "Custom",
    custom: { preamp: saved.preamp, bands: saved.bands } };
}

/** These are settings for this browser's speakers. Room transport never reads them. */
export function readPlayerSettings(): { equalizer: Equalizer; skin: PlayerSkin } {
  let skin: PlayerSkin = "classic";
  if (typeof window !== "undefined") {
    try {
      const savedSkin = readStorageItem(window.localStorage, keys.skin);
      skin = playerSkins.find(option => option.id === savedSkin)?.id ?? "classic";
      const saved: unknown = JSON.parse(readStorageItem(window.localStorage, keys.equalizer) ?? "null");
      return { equalizer: restoreEqualizer(saved), skin };
    } catch { /* Storage may be unavailable or hold an older curve. */ }
  }
  return { equalizer: defaultEqualizer, skin };
}

export function savePlayerSetting(key: "skin", value: PlayerSkin): void;
export function savePlayerSetting(key: "equalizer", value: Equalizer): void;
export function savePlayerSetting(key: "layout", value: RadioLayout): void;
export function savePlayerSetting(key: keyof typeof keys, value: PlayerSkin | Equalizer | RadioLayout) {
  try {
    window.localStorage.setItem(keys[key], typeof value === "string" ? value : JSON.stringify(value));
  } catch { /* The session still holds the listener’s choice. */ }
}
