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

const toByte = (linear: number) => Math.round(255 * (linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055));

/** An OKLab colour in linear sRGB. Outside 0 to 1 a screen cannot show it. */
function linearRgb(lightness: number, a: number, b: number): number[] {
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/**
 * A `#rrggbb` colour turned `degrees` round the wheel, as light as it was. Where
 * a screen has no such colour, it is as strong as the screen allows.
 */
export function turnHue(hex: string, degrees: number): string {
  if (!degrees) return hex;
  const [lightness, a, b] = oklab(...([1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number]));
  const hue = Math.atan2(b, a) + (degrees * Math.PI) / 180;
  const chroma = Math.hypot(a, b);
  for (let kept = 1; ; kept = Math.max(0, kept - 0.02)) {
    const color = linearRgb(lightness, kept * chroma * Math.cos(hue), kept * chroma * Math.sin(hue));
    if (kept && color.some((channel) => channel < -0.001 || channel > 1.001)) continue;
    return `#${color.map((channel) => toByte(Math.min(1, Math.max(0, channel))).toString(16).padStart(2, "0")).join("")}`;
  }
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
