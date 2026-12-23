/**
 * The colour a picture leaves you with, the way a music player tints itself
 * from a record's sleeve: one hue, and how strongly it is felt.
 *
 * Only those two numbers leave here. How light the ground is, and what can be
 * read on it, belong to `.mood` in globals.css, so no picture can make text
 * unreadable.
 */
export type Mood = {
  /** OKLCH hue, 0 to 359. */
  hue: number;
  /** OKLCH chroma, 0 (a grey picture) to MOOD_MAX_CHROMA. */
  chroma: number;
};

/** Stronger than this stops being a ground and starts being a poster. */
export const MOOD_MAX_CHROMA = 0.09;

const toLinear = (channel: number) => {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** Lightness and the two colour axes of one sRGB pixel, in OKLab. */
function oklab(red: number, green: number, blue: number): [number, number, number] {
  const [r, g, b] = [toLinear(red), toLinear(green), toLinear(blue)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

const BINS = 24;

/**
 * The mood of some RGBA pixels. Each votes for its hue by how colourful it is,
 * so a red door in a grey street decides the hue; the share of the picture that
 * is coloured at all decides the strength, so that street stays mostly grey.
 * An average of everything would be mud.
 */
export function moodOf(pixels: ArrayLike<number>): Mood {
  const votes = new Float64Array(BINS);
  const across = new Float64Array(BINS);
  const up = new Float64Array(BINS);
  let count = 0;
  let total = 0;
  for (let at = 0; at + 3 < pixels.length; at += 4) {
    if (pixels[at + 3] < 128) continue;
    count += 1;
    const [lightness, a, b] = oklab(pixels[at], pixels[at + 1], pixels[at + 2]);
    const chroma = Math.hypot(a, b);
    total += chroma;
    // Near black and near white carry a hue nobody sees.
    if (chroma < 0.02 || lightness < 0.12 || lightness > 0.97) continue;
    const bin = Math.floor((((Math.atan2(b, a) / (2 * Math.PI)) + 1) % 1) * BINS) % BINS;
    votes[bin] += chroma;
    across[bin] += a;
    up[bin] += b;
  }
  if (!count) return { hue: 0, chroma: 0 };
  // A hue on the edge of two bins would lose to a lesser one inside a bin, so
  // each is counted with its neighbours.
  const near = (values: Float64Array, bin: number) => values[(bin + BINS - 1) % BINS] + values[bin] + values[(bin + 1) % BINS];
  let best = 0;
  for (let bin = 1; bin < BINS; bin++) if (near(votes, bin) > near(votes, best)) best = bin;
  if (near(votes, best) === 0) return { hue: 0, chroma: 0 };
  const hue = Math.round((Math.atan2(near(up, best), near(across, best)) * 180) / Math.PI + 360) % 360;
  const chroma = Math.min(MOOD_MAX_CHROMA, (total / count) * 1.5);
  return { hue, chroma: Math.round(chroma * 1000) / 1000 };
}
