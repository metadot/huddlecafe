/**
 * Move every seed colour that cannot carry text until it can, along its own hue.
 *
 * The seeds in theme-palettes.mjs are published terminal palettes. A terminal colours
 * syntax on one background; this app asks the same value to carry small text on the
 * canvas, on a surface, on a raised surface and on that surface's hover state. Many
 * published values simply cannot, so each one is walked up and down its own lightness,
 * nearest passing value first, until it meets the floor. Hue and saturation are left
 * alone, which is what keeps Gruvbox looking like Gruvbox.
 *
 * The order below is load-bearing: a ground has to be settled before anything that sits
 * on it can be measured against it. The inks come first, then the hover surface derived
 * from them, then every hue, which must clear all four grounds.
 *
 * This only proposes values. scripts/check-themes.mjs is what enforces the contract, and
 * it reads the shipped CSS rather than this file, so a hand-edit is still caught.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RAW } from "./theme-palettes.mjs";

const hx = (h) => { h = h.replace("#", ""); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); };
const toHex = (r, g, b) =>
  "#" + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const L = (h) => { const [r, g, b] = hx(h).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const R = (a, b) => { const l1 = L(a), l2 = L(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };

function rgb2hsl(h) {
  let [r, g, b] = hx(h).map((v) => v / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  let hu = 0, s = 0; const l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    hu = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    hu /= 6;
  }
  return [hu, s, l];
}

function hsl2rgb(hu, s, l) {
  const f = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  if (s === 0) { const v = l * 255; return toHex(v, v, v); }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  return toHex(f(p, q, hu + 1 / 3) * 255, f(p, q, hu) * 255, f(p, q, hu - 1 / 3) * 255);
}

/**
 * Walk lightness along the hue, nearest-first in both directions, until `test` passes.
 *
 * The bound covers the whole 0..1 range from any seed. It used to stop at 140 steps,
 * which is 0.56 of lightness, so a seed near one end of the range could be declared
 * unsolvable while a passing value sat further along its own hue — a near-black `ink`
 * seed could never reach the light values that would have worked. Nothing in the
 * shipping set was affected, because `solve` returns the nearest passing value and the
 * nearest-first order is unchanged; the extra steps are only ever reached when the old
 * bound would have given up.
 */
const STEP = 0.004;
function solve(start, test) {
  if (test(start)) return start;
  const [h, s, l] = rgb2hsl(start);
  for (let i = 1; i <= Math.ceil(1 / STEP); i++) {
    for (const dir of [-1, 1]) {
      const cand = hsl2rgb(h, s, Math.max(0, Math.min(1, l + dir * i * STEP)));
      if (test(cand)) return cand;
    }
  }
  return null;
}

/**
 * The floors, as a last word on the solver's own output.
 *
 * This is deliberately a second, independent statement of the contract rather than a
 * reuse of the tests above: a solver that marked its own homework would report success
 * for a floor it had got wrong. check-themes.mjs states them a third time against the
 * shipped CSS.
 */
export const CHECKS = (t) => [
  ["ink/canvas", () => R(t.ink, t.canvas), 4.5],
  ["ink/surface", () => R(t.ink, t.surface), 4.5],
  ["ink2/canvas", () => R(t.ink2, t.canvas), 4.5],
  ["ink3/canvas", () => R(t.ink3, t.canvas), 4.5],
  ["ink2/surface", () => R(t.ink2, t.surface), 4.5],
  ["ink3/surface", () => R(t.ink3, t.surface), 4.5],
  ["accentInk/accent", () => R(t.accentInk, t.accent), 4.5],
  ["accent/canvas", () => R(t.accent, t.canvas), 3.0],
  ["accentText/canvas", () => R(t.accentText, t.canvas), 4.5],
  ["accentText/surface", () => R(t.accentText, t.surface), 4.5],
  ["open/surface", () => R(t.open, t.surface), 4.5],
  ["ask/surface", () => R(t.ask, t.surface), 4.5],
  ["shut/surface", () => R(t.shut, t.surface), 4.5],
  ["line/surface", () => R(t.line, t.surface), 1.2],
];

/** Every token that the solver had to move off its published value, for the report. */
export const moved = [];

/**
 * Seeds no value along the hue could satisfy, named.
 *
 * `solve` returning null used to propagate straight into the contrast maths, so an
 * unsatisfiable seed surfaced as a TypeError deep in a hex parse. It still stopped the
 * emitter, which is the property that matters, but it never said which theme or which
 * token. Keeping the seed value means the floor it misses is also reported as an
 * ordinary FAIL row below.
 */
export const unsolved = [];

/** The solved table, keyed by theme id. This is what emit-themes.mjs writes out. */
export const SOLVED = {};

for (const [key, raw] of Object.entries(RAW)) {
  const t = { ...raw };
  /** Solve `name`, or record that it cannot be solved and keep the seed. */
  const fix = (name, start, test) => {
    const found = solve(start, test);
    if (found === null) {
      unsolved.push(`${key.padEnd(18)} ${name.padEnd(11)} ${start} cannot meet the contract on any lightness of its hue`);
      return start;
    }
    return found;
  };

  // Every ink is measured on all three grounds it can appear on. Checking --ink-3 on
  // --surface alone shipped nine themes with unreadable placeholder text, because inputs
  // sit on --raised. The canvas belongs here too: check-themes.mjs enforces "ink-2 on
  // canvas" and "ink-3 on canvas", and leaving them out of the solver meant it could
  // report a clean run and write CSS the checker then rejected, on any palette whose
  // canvas is further from the inks than its surface is.
  t.ink3 = fix("ink3", t.ink3, (c) => R(c, t.canvas) >= 4.5 && R(c, t.surface) >= 4.5 && R(c, t.raised) >= 4.5);
  t.ink2 = fix("ink2", t.ink2, (c) => R(c, t.canvas) >= 4.5 && R(c, t.surface) >= 4.5 && R(c, t.raised) >= 4.5);
  t.ink = fix("ink", t.ink, (c) => R(c, t.canvas) >= 4.5 && R(c, t.surface) >= 4.5 && R(c, t.raised) >= 5.1);

  // The hover surface is a real value, not --raised with ink mixed in. Mixing ink in
  // moves the ground toward the text: --ink-3 fell to 3.70:1 on the hover row and still
  // failed at a 4% mix. Mixing --canvas in instead keeps the contrast but is invisible
  // on the themes where canvas and raised are close (1.01:1). So it is solved: far
  // enough from --raised to be seen, and still able to carry all three inks.
  t.raisedHover = fix("raisedHover", t.raised, (c) =>
    R(t.ink, c) >= 4.5 && R(t.ink2, c) >= 4.5 && R(t.ink3, c) >= 4.5 && R(c, t.raised) >= 1.08);

  // No single mid-tone passes in both of the accent's roles, which is why it is three
  // tokens. The fill is settled first, then the ink that sits on it.
  t.accent = solve(t.accent, (c) => R(c, t.canvas) >= 3.0 && R(t.accentInk, c) >= 4.5);
  if (!t.accent) {
    // The published ink cannot work on any fill of this hue, so flip it and re-solve.
    t.accentInk = t.mode === "dark" ? t.canvas : "#ffffff";
    t.accent = fix("accent", raw.accent, (c) => R(c, t.canvas) >= 3.0 && R(t.accentInk, c) >= 4.5);
  }
  t.accentText = fix("accentText", t.accentText, (c) =>
    R(c, t.canvas) >= 4.5 && R(c, t.surface) >= 4.5 && R(c, t.raised) >= 4.5 && R(c, t.raisedHover) >= 4.5);

  // The accent's hover is its own value for the same reason the surface's is. An opacity
  // composites the fill toward whatever is behind the button, which on a light theme
  // lightens it until white text fails: measured 3.77:1 in Tokyo Day.
  t.accentHover = fix("accentHover", t.accent, (c) => R(t.accentInk, c) >= 4.5 && R(c, t.accent) >= 1.12);

  // A signal colour can appear on any of the four grounds, so it has to clear all four.
  for (const k of ["open", "ask", "shut", "alert"]) {
    t[k] = fix(k, t[k], (c) =>
      R(c, t.surface) >= 4.5 && R(c, t.canvas) >= 4.5 && R(c, t.raised) >= 4.5 && R(c, t.raisedHover) >= 4.5);
  }

  // --line is a hairline, not a ground: it has to stay close to --surface to read as a
  // rule at all, which is exactly what stops it carrying text. 1.2:1 is not an AA rule,
  // it is the point below which it stops separating two surfaces.
  t.line = fix("line", t.line, (c) => R(c, t.surface) >= 1.2);

  for (const k of Object.keys(t)) {
    if (t[k] !== raw[k] && typeof raw[k] === "string" && raw[k].startsWith("#")) {
      moved.push(`${key.padEnd(18)} ${k.padEnd(11)} ${raw[k]} -> ${t[k]}`);
    }
  }
  SOLVED[key] = t;
}

/** Print what moved and prove the result, when run directly. */
export function report() {
  console.log("--- tokens moved off their published value ---");
  moved.forEach((m) => console.log("  " + m));
  if (unsolved.length) {
    console.log("\n--- seeds the solver could not satisfy ---");
    unsolved.forEach((u) => console.log("  " + u));
  }
  console.log("\n--- verification ---");
  let fails = unsolved.length;
  for (const t of Object.values(SOLVED)) {
    const checks = CHECKS(t);
    const bad = checks.filter(([, fn, min]) => !(fn() >= min));
    fails += bad.length;
    // The count is derived, not written down. It used to read "12/12" as a literal, so
    // adding a check left every theme still claiming twelve passes.
    console.log(
      (bad.length ? "FAIL " : "PASS ") + t.label.padEnd(22) + t.mode.padEnd(7) +
      (bad.length ? bad.map((b) => b[0] + " " + b[1]().toFixed(2)).join(", ")
                  : `${checks.length}/${checks.length}`)
    );
  }
  console.log("\nTOTAL FAILURES: " + fails);
  return fails;
}

/**
 * True when this file is the script node was asked to run.
 *
 * Both sides are resolved through realpath before comparing. Comparing
 * `import.meta.url` with `process.argv[1]` directly fails whenever the path reaches the
 * file through a symlink — node reports the real path in `import.meta.url` and the path as
 * given in argv — and the failure is silent: the script runs, defines everything, calls
 * nothing, and exits 0 having done no work. Found by running the generator from a macOS
 * temp directory, where /var is a symlink to /private/var.
 */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) process.exit(report() ? 1 : 0);
