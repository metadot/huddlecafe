import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loader } from "./support/source-loader.mjs";

const { MOOD_MAX_CHROMA } = loader({})("src/lib/mood.ts");
const css = readFileSync("src/styles/room-mood.css", "utf8");

const TOKENS = [
  "canvas", "surface", "raised", "raised-hover", "line", "ink", "ink-2", "ink-3",
  "accent", "accent-hover", "accent-ink", "accent-text", "open", "ask", "shut", "alert",
];

/** WCAG luminance of an OKLCH colour as an sRGB screen shows it (each channel clipped). */
function luminance([l, c, h]) {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const [x, y, z] = [l + 0.3963377774 * a + 0.2158037573 * b, l - 0.1055613458 * a - 0.0638541728 * b, l - 0.0894841775 * a - 1.291485548 * b].map((v) => v ** 3);
  const clip = (v) => Math.min(1, Math.max(0, v));
  return 0.2126 * clip(4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z)
    + 0.7152 * clip(-1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z)
    + 0.0722 * clip(-0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z);
}
const ratio = (one, two) => {
  const [low, high] = [luminance(one), luminance(two)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
};

/** One `oklch(...)` from the stylesheet, for a mood. */
function colour(text, hue, chroma) {
  const at = /^oklch\(([\d.]+) (?:([\d.]+)|var\(--mood-c\)|calc\(var\(--mood-c\) \* ([\d.]+)\)) (?:([\d.]+)|var\(--mood-h\))\)$/.exec(text.trim());
  assert.ok(at, `cannot read ${text}`);
  return [Number(at[1]), at[2] !== undefined ? Number(at[2]) : chroma * Number(at[3] ?? 1), at[4] !== undefined ? Number(at[4]) : hue];
}

/** Each token as its [light, dark] colours. */
const pairs = Object.fromEntries(TOKENS.map((token) => {
  const found = new RegExp(`--${token}: light-dark\\((oklch\\(.+\\)), (oklch\\(.+\\))\\);`).exec(css);
  return [token, found?.slice(1)];
}));

// Value: protects=text on a card is readable whatever picture somebody hangs; fails_when=a token
// is missing or a hue drops a pair under AA in either mode; seam=the shipped stylesheet, parsed;
// no_claim=engines without light-dark(), which keep the theme's own colours
test("every mood can carry text, in light and dark", () => {
  for (const token of TOKENS) assert.ok(pairs[token], `.mood does not set --${token}`);
  const grounds = ["canvas", "surface", "raised", "raised-hover"];
  const texts = ["ink", "ink-2", "ink-3", "accent-text", "open", "ask", "shut", "alert"];
  const poor = [];
  for (const [side, mode] of ["light", "dark"].entries()) {
    for (let hue = 0; hue < 360; hue += 5) {
      for (const chroma of [0, MOOD_MAX_CHROMA / 3, (MOOD_MAX_CHROMA * 2) / 3, MOOD_MAX_CHROMA]) {
        const of = (token) => colour(pairs[token][side], hue, chroma);
        const check = (text, ground, floor) => {
          const got = ratio(of(text), of(ground));
          if (got < floor) poor.push(`${mode} ${hue}/${chroma.toFixed(2)} ${text} on ${ground}: ${got.toFixed(2)}`);
        };
        for (const ground of grounds) for (const text of texts) check(text, ground, 4.5);
        check("accent-ink", "accent", 4.5);
        check("accent-ink", "accent-hover", 4.5);
        check("line", "surface", 1.2);
        check("raised-hover", "surface", 1.05);
      }
    }
  }
  assert.deepEqual(poor.slice(0, 12), [], `${poor.length} pairs too close`);
});
