/** Public metadata only. Executable definitions and import paths never come from saved data. */
export type ExtensionManifest = {
  id: string;
  formatVersion: 1;
  configVersion: number;
  title: string;
  description: string;
  category: "Pet" | "Decoration" | "Utility";
  slot: "companion" | "accessory" | "baseline" | "utility";
  preview: string;
};
export const CATALOG_BUILD = "room-extras-v2";
export const MAX_SELECTIONS = 6;
export const ROOM_EXTENSION_CATALOG: readonly ExtensionManifest[] = [
  {
    id: "romeo",
    formatVersion: 1,
    configVersion: 1,
    title: "Romeo",
    description: "A little dog who settles in, wanders and loves a pat.",
    category: "Pet",
    slot: "companion",
    preview: "/room-extensions/romeo-sit.svg",
  },
  {
    id: "marmalade",
    formatVersion: 1,
    configVersion: 1,
    title: "Marmalade",
    description: "An orange tabby who takes walks and kneads when you pet him.",
    category: "Pet",
    slot: "companion",
    preview: "/room-extensions/marmalade.svg",
  },
  {
    id: "mouse",
    formatVersion: 1,
    configVersion: 1,
    title: "Field mouse",
    description: "A curious companion who sniffs, scurries and rests.",
    category: "Pet",
    slot: "companion",
    preview: "/room-extensions/mouse.svg",
  },
  {
    id: "ants",
    formatVersion: 1,
    configVersion: 1,
    title: "Marching ants",
    description: "A tiny procession along the edge of your room.",
    category: "Decoration",
    slot: "baseline",
    preview: "/room-extensions/ants.svg",
  },
  {
    id: "plant",
    formatVersion: 1,
    configVersion: 1,
    title: "Potted plant",
    description: "A quiet bit of green. No watering required.",
    category: "Decoration",
    slot: "accessory",
    preview: "/room-extensions/plant.svg",
  },
  {
    id: "stopwatch",
    formatVersion: 1,
    configVersion: 1,
    title: "Stopwatch",
    description: "Keep time together. Start, pause and reset a shared clock.",
    category: "Utility",
    slot: "utility",
    preview: "/room-extensions/stopwatch.svg",
  },
];
export function manifestFor(id: string) {
  return ROOM_EXTENSION_CATALOG.find((entry) => entry.id === id);
}
