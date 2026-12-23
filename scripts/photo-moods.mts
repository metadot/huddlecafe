/**
 * The mood of each stock wallpaper, to paste into src/lib/wallpapers.ts when a
 * photo or a pattern is added or changed. Needs ImageMagick (`magick`).
 *
 *   pnpm exec tsx scripts/photo-moods.mts
 */
import { execFileSync } from "node:child_process";
import { moodOf } from "../src/lib/mood";
import { MOTION_PATTERNS, STOCK_PHOTOS } from "../src/lib/wallpapers";

for (const { id } of STOCK_PHOTOS) {
  const pixels = execFileSync("magick", [`public/wallpapers/${id}-thumb.webp`, "-resize", "64x40!", "-depth", "8", "rgba:-"]);
  console.log(id, moodOf(pixels));
}
for (const { id, colors } of MOTION_PATTERNS) {
  console.log(id, moodOf(colors.flatMap((color) => [...[1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16)), 255])));
}
