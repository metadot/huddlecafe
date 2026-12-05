/**
 * Every theme must be able to carry text.
 *
 * A theme is 14 custom properties (DESIGN.md names them). This reads the shipped CSS in
 * src/styles/themes/ rather than any source of truth beside it, so a hand-edited theme file
 * is checked on exactly what the browser will load, and runs the contrast floors below.
 *
 * The floors are WCAG AA: 4.5:1 for text, 3:1 for a UI boundary. The one exception is
 * line/surface at 1.2:1, which is not an AA rule but the point below which a hairline
 * stops separating two surfaces at all.
 *
 * Why --accent is three tokens: no single mid-tone value passes in both roles. Anything
 * light enough to read as text on the canvas is too light to carry text itself, and the
 * other way round. --accent is the fill, --accent-ink is the text on that fill (light or
 * dark, whichever passes), --accent-text is the accent used as text.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, basename, relative } from "node:path";

const DIR = new URL("../src/styles/themes/", import.meta.url).pathname;

const TOKENS = [
  "canvas", "surface", "raised", "line", "ink", "ink-2", "ink-3",
"raised-hover",
  "accent", "accent-hover", "accent-ink", "accent-text", "open", "ask", "shut", "alert",
];

const hex = (h) => {
  const v = h.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16));
};
const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = (h) => { const [r, g, b] = hex(h).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const lumRgb = (rgb) => { const [r, g, b] = rgb.map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
/** Same as ratio(), for colours already resolved to rgb triples. */
const ratio2 = (hexFg, rgbBg) => {
  const l1 = lum(hexFg), l2 = lumRgb(rgbBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};
/* oklab round-trip, so the avatar tile below is computed the way the browser paints it. */
const toLinear = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const fromLinear = (c) => {
  const v = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, v * 255));
};
const oklabOf = (rgb) => {
  const [r, g, b] = rgb.map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s2 = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s2,
          1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s2,
          0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s2];
};
const oklchToRgb = (L, C, hueDeg) => {
  const a = C * Math.cos((hueDeg * Math.PI) / 180);
  const bb = C * Math.sin((hueDeg * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * bb) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * bb) ** 3;
  const s2 = (L - 0.0894841775 * a - 1.2914855480 * bb) ** 3;
  return [fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s2),
          fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s2),
          fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s2)];
};

const ratio = (a, b) => {
  const l1 = lum(a), l2 = lum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

function parse(file) {
  const css = readFileSync(file, "utf8");
  const t = {};
  for (const token of TOKENS) {
    // the longer names must not be swallowed by the shorter ones (--accent vs --accent-ink)
    const m = css.match(new RegExp(`--${token}\\s*:\\s*(#[0-9a-fA-F]{6})\\s*;`));
    if (m) t[token] = m[1].toLowerCase();
  }
  const id = css.match(/\[data-theme="([^"]+)"\]/);
  const scheme = css.match(/color-scheme:\s*(dark|light)/);
  return { id: id?.[1], mode: scheme?.[1], tokens: t };
}

/** [label, foreground, background, floor] */
const checks = (t) => [
  ["ink on canvas",         t.ink,          t.canvas,  4.5],
  // Secondary and annotation text sits straight on the canvas all over the app: the
  // auth shell, the floor headings, the settings header. Unguarded until now.
  ["ink-2 on canvas",       t["ink-2"],     t.canvas,  4.5],
  ["ink-3 on canvas",       t["ink-3"],     t.canvas,  4.5],
  ["ink on surface",        t.ink,          t.surface, 4.5],
  ["ink-2 on surface",      t["ink-2"],     t.surface, 4.5],
  ["ink-3 on surface",      t["ink-3"],     t.surface, 4.5],
  // Inputs sit on `raised`, not `surface`, and placeholders are set in ink-3. Checking
  // only against `surface` let every theme ship a placeholder below the floor.
  ["ink-3 on raised",       t["ink-3"],     t.raised,  4.5],
  ["ink-2 on raised",       t["ink-2"],     t.raised,  4.5],
  // A hover surface carries the same text the resting one does, so it is measured the
  // same way. Derived by mixing --ink in, as these were, it moved toward the text and
  // took --ink-3 to 3.70:1 for exactly as long as a row was being read.
  ["ink on raised-hover",   t.ink,          t["raised-hover"],  4.5],
  ["ink-2 on raised-hover", t["ink-2"],     t["raised-hover"],  4.5],
  ["ink-3 on raised-hover", t["ink-3"],     t["raised-hover"],  4.5],
  ["raised-hover vs raised",t["raised-hover"], t.raised,        1.08],
  // --ink lands on --raised everywhere: secondary buttons, hover rows, inputs. The
  // checker reported 39/39 while Tokyo Day shipped this pair at 4.35:1.
  // 5.1, not 4.5, and the solver in .context/solve-all.mjs uses the same number: the
  // avatar tile below shifts --raised by one hue at 0.08 chroma while carrying --ink
  // initials, and at 4.56:1 there was no room left for that shift. The tile is measured
  // directly too; this floor keeps the two in step.
  ["ink on raised",         t.ink,          t.raised,  5.1],
  // --alert is read as text in the destructive button, on both grounds it can sit on
  ["alert on surface",      t.alert,        t.surface, 4.5],
  ["alert on canvas",       t.alert,        t.canvas,  4.5],
  ["accent-ink on accent",  t["accent-ink"],t.accent,  4.5],
  // The hover fill carries the same label, so it has to carry the same ink. An opacity
  // on the resting fill does not: it composites toward the background and measured
  // 3.77:1 in Tokyo Day, where the label is white.
  ["accent-ink on accent-hover", t["accent-ink"], t["accent-hover"], 4.5],
  ["accent-hover vs accent",     t["accent-hover"], t.accent,        1.12],
  ["accent vs canvas",      t.accent,       t.canvas,  3.0],
  ["accent-text on canvas", t["accent-text"],t.canvas, 4.5],
  ["accent-text on surface",t["accent-text"],t.surface,4.5],
  ["open on surface",       t.open,         t.surface, 4.5],
  ["ask on surface",        t.ask,          t.surface, 4.5],
  ["shut on surface",       t.shut,         t.surface, 4.5],
  // A status colour also lands directly on the canvas: a chip over a video tile, a line
  // in an empty state. On the light themes canvas and surface differ enough to matter.
  ["open on canvas",        t.open,         t.canvas,  4.5],
  ["ask on canvas",         t.ask,          t.canvas,  4.5],
  ["shut on canvas",        t.shut,         t.canvas,  4.5],
  // Every ground a component can rest on, because a hue shows up as text on all of
  // them: a status label in a row, a "typing" line, a "Copied" confirmation. Measuring
  // only surface and canvas let four of those ship at 3.43-4.20:1.
  ["open on raised",        t.open,         t.raised,  4.5],
  ["ask on raised",         t.ask,          t.raised,  4.5],
  ["shut on raised",        t.shut,         t.raised,  4.5],
  ["alert on raised",       t.alert,        t.raised,  4.5],
  ["accent-text on raised", t["accent-text"], t.raised, 4.5],
  ["open on raised-hover",  t.open,         t["raised-hover"], 4.5],
  ["ask on raised-hover",   t.ask,          t["raised-hover"], 4.5],
  ["shut on raised-hover",  t.shut,         t["raised-hover"], 4.5],
  ["alert on raised-hover", t.alert,        t["raised-hover"], 4.5],
  ["accent-text on raised-hover", t["accent-text"], t["raised-hover"], 4.5],
  ["line vs surface",       t.line,         t.surface, 1.2],
];

/*
 * The avatar tile, read out of the source that paints it rather than restated here, so
 * changing the hues or the chroma re-runs this check instead of silently invalidating it.
 * `.avatar-tint` takes --raised's lightness and swaps in one hue, and carries --ink
 * initials; mixing a fixed mid-lightness hue instead took them to 3.23:1.
 */
function avatarTileCheck(tokens) {
  const avatar = readFileSync(new URL("../src/lib/avatar.ts", import.meta.url).pathname, "utf8");
  const css = readFileSync(new URL("../src/app/globals.css", import.meta.url).pathname, "utf8");
  const hues = (avatar.match(/AVATAR_HUES\s*=\s*\[([^\]]+)\]/)?.[1] ?? "")
    .split(",").map((n) => Number(n.trim())).filter((n) => Number.isFinite(n));
  const chroma = Number(css.match(/oklch\(from var\(--raised\) l ([0-9.]+) var\(--avatar-hue/)?.[1]);
  if (!hues.length || !Number.isFinite(chroma)) return [["avatar tile (could not read hues/chroma)", 0, 4.5]];
  const lightness = oklabOf(hex(tokens.raised))[0];
  let worst = Infinity;
  for (const hue of hues) worst = Math.min(worst, ratio2(tokens.ink, oklchToRgb(lightness, chroma, hue)));
  return [["ink on the worst avatar tile", worst, 4.5]];
}

const files = readdirSync(DIR).filter((f) => f.endsWith(".css")).sort();
if (files.length === 0) {
  console.error("No theme files found in src/styles/themes/");
  process.exit(1);
}

let failed = 0;
for (const file of files) {
  const { id, mode, tokens } = parse(join(DIR, file));
  const name = basename(file, ".css");
  const problems = [];

  if (id !== name) problems.push(`selector [data-theme="${id}"] does not match the filename`);
  if (!mode) problems.push("no color-scheme declared");
  for (const token of TOKENS) if (!tokens[token]) problems.push(`missing --${token}`);

  if (problems.length === 0) {
    for (const [label, fg, bg, floor] of checks(tokens)) {
      const got = ratio(fg, bg);
      if (got < floor) problems.push(`${label}: ${got.toFixed(2)}:1 (needs ${floor}:1) — ${fg} on ${bg}`);
    }
    for (const [label, got, floor] of avatarTileCheck(tokens)) {
      if (got < floor) problems.push(`${label}: ${got.toFixed(2)}:1 (needs ${floor}:1)`);
    }
  }

  if (problems.length) {
    failed++;
    console.error(`FAIL  ${name}`);
    for (const p of problems) console.error(`        ${p}`);
  } else {
    console.log(`ok    ${name} (${mode}, 39/39)`);
  }
}

// Three places have to agree or a theme is half-installed: the CSS file, the import in
// globals.css, and the row in src/lib/themes.ts that the picker reads. Missing the import
// is the bad one: the picker offers the theme, the layout writes data-theme, no selector
// matches, and because :root:not([data-theme]) no longer applies the app renders with no
// tokens at all.
const cssIds = new Set(files.map((f) => basename(f, ".css")));
/** The id DEFAULT_THEME names, so the fallback is compared against the right palette. */
function manifestDefault(source) {
  return source.match(/DEFAULT_THEME\s*=\s*"([^"]+)"/)?.[1] ?? "tokyo-night";
}

const DEFAULT_ID = manifestDefault(readFileSync(new URL("../src/lib/themes.ts", import.meta.url).pathname, "utf8"));
const manifest = readFileSync(new URL("../src/lib/themes.ts", import.meta.url).pathname, "utf8");
const globals = readFileSync(new URL("../src/app/globals.css", import.meta.url).pathname, "utf8");
const manifestIds = new Set([...manifest.matchAll(/id:\s*"([^"]+)"/g)].map((m) => m[1]));
const importedIds = new Set(
  [...globals.matchAll(/@import\s+"\.\.\/styles\/themes\/([^"]+)\.css"/g)].map((m) => m[1])
);

// The :root:not([data-theme]) fallback is what paints before a theme is resolved and on
// any page that never gets one. It is not in src/styles/themes/, so nothing above sees
// it; left to hand-editing it drifted on four tokens and measured ink-3 on raised-hover
// at 3.04:1 while the run reported everything green.
{
  const fallback = globals.match(/:root:not\(\[data-theme\]\) \{(.*?)\n\}/s)?.[1] ?? "";
  const read = (text) => Object.fromEntries(
    [...text.matchAll(/^\s*(--[a-z0-9-]+):\s*(#[0-9a-fA-F]{6});/gm)].map((m) => [m[1], m[2].toLowerCase()])
  );
  const want = read(readFileSync(join(DIR, `${DEFAULT_ID}.css`), "utf8"));
  const got = read(fallback);
  for (const key of Object.keys(want)) {
    if (got[key] !== want[key]) {
      failed++;
      console.error(`FAIL  globals.css fallback ${key} is ${got[key] ?? "missing"}, ${DEFAULT_ID}.css says ${want[key]}`);
    }
  }
}

for (const [label, set] of [["src/lib/themes.ts", manifestIds], ["globals.css @import", importedIds]]) {
  for (const id of cssIds) if (!set.has(id)) { failed++; console.error(`FAIL  ${id} has a CSS file but is missing from ${label}`); }
  for (const id of set) if (!cssIds.has(id)) { failed++; console.error(`FAIL  ${id} is listed in ${label} but has no CSS file`); }
}

// Whatever sets data-theme on the document decides the whole page's palette, and an id
// no stylesheet answers to is worse than a wrong one: no [data-theme="..."] block
// matches, :root:not([data-theme]) is excluded by the attribute being present at all,
// and every token goes unset. A workspace row can hold the id of a theme that has since
// been removed, which is exactly why resolveTheme() exists; the server used it from the
// start and the client component that keeps the attribute in step across a client-side
// navigation did not, handing the document a retired id and a colourless page.
// Only writes to the document root are checked. A scoped data-theme (the theme picker's
// swatches) repaints its own subtree and falls back to the inherited palette.
{
  const SRC = new URL("../src/", import.meta.url).pathname;
  const walk = (dir) => readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : /\.tsx?$/.test(full) ? [full] : [];
  });
  const WRITES_ROOT = [
    /dataset\.theme\s*=/,                      // document.documentElement.dataset.theme = x
    /setAttribute\(\s*["']data-theme["']/,      // ...setAttribute("data-theme", x)
    /<html[^>]*\sdata-theme=\{/s,               // the root layout's own attribute
  ];
  for (const file of walk(SRC).sort()) {
    const text = readFileSync(file, "utf8");
    if (!WRITES_ROOT.some((re) => re.test(text))) continue;
    if (/\bresolveTheme\s*\(/.test(text)) continue;
    failed++;
    console.error(`FAIL  ${relative(SRC, file)} sets data-theme on the document without resolveTheme()`);
    console.error("      a retired id matches no theme block and defeats the :root fallback; the page loses every token");
  }
}

if (failed) {
  console.error(`\n${failed} problem(s). See DESIGN.md for the contract.`);
  process.exit(1);
}
console.log(`\nAll ${files.length} themes pass the contract, and the CSS, imports and manifest agree.`);
