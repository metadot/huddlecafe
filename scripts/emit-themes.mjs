/**
 * Write the solved palettes out as the CSS the browser loads, plus the manifest.
 *
 * Everything this touches is generated: src/styles/themes/*.css, src/lib/themes.ts, and
 * the `:root:not([data-theme])` block in src/app/globals.css. Edit
 * scripts/theme-palettes.mjs and run `make themes` instead of editing those.
 *
 * The solved table is imported rather than read from a file on disk. An earlier version
 * passed through .context/themes-solved.json, which meant the emitter could happily write
 * a palette the solver had since changed, with nothing to say so.
 *
 * Rendering is separated from writing so a test can compare what the generator would
 * produce against what is committed without touching the tree. Nothing checked that
 * before, so a hand-edit to a generated file could sit in the repository indefinitely:
 * check-themes.mjs would still pass it, because the values it measures were still legal.
 */
import { readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_ID } from "./theme-palettes.mjs";
import { SOLVED, report } from "./solve-themes.mjs";

const THEME_DIR = new URL("../src/styles/themes/", import.meta.url);
const MANIFEST = new URL("../src/lib/themes.ts", import.meta.url);
const GLOBALS = new URL("../src/app/globals.css", import.meta.url);

const ORDER = ["canvas", "surface", "raised", "raisedHover", "line", "ink", "ink2", "ink3",
               "accent", "accentHover", "accentInk", "accentText", "open", "ask", "shut", "alert"];
const CSSNAME = { ink2: "ink-2", ink3: "ink-3", raisedHover: "raised-hover", accentHover: "accent-hover", accentInk: "accent-ink", accentText: "accent-text" };

const tokenBlock = (t) => ORDER.map((k) => `  --${CSSNAME[k] || k}: ${t[k]};`).join("\n");

const themeCss = (key, t) =>
`/* ${t.label} — ${t.mode}. GENERATED FILE, do not edit.
   Source: the published palette in scripts/theme-palettes.mjs. Regenerate: \`make themes\`.
   Several values below were moved off the published palette along their own hue, because
   the published value could not carry text at AA on this theme's own surfaces; the
   solver prints every one it moved. scripts/check-themes.mjs verifies this file as
   written rather than trusting the generator. */
[data-theme="${key}"] {
  color-scheme: ${t.mode};
${tokenBlock(t)}
}
`;

const manifestTs = () =>
`/**
 * The themes an admin can choose for a workspace.
 *
 * GENERATED FILE, do not edit. Regenerate with \`make themes\`.
 *
 * A theme is 16 custom properties and nothing else; the contract and the reasoning
 * behind it are in DESIGN.md. To add one, put its published palette in
 * scripts/theme-palettes.mjs, import the CSS in src/app/globals.css, and run
 * \`make themes\`. The checker refuses a theme whose colours cannot carry text at WCAG AA.
 */
export type ThemeMode = "dark" | "light";

export interface Theme {
  id: string;
  label: string;
  mode: ThemeMode;
}

export const THEMES: readonly Theme[] = [
${Object.entries(SOLVED).map(([k, t]) =>
  `  { id: ${JSON.stringify(k)}, label: ${JSON.stringify(t.label)}, mode: ${JSON.stringify(t.mode)} },`).join("\n")}
] as const;

export const DEFAULT_THEME = ${JSON.stringify(DEFAULT_ID)};

export function isThemeId(value: unknown): value is string {
  return typeof value === "string" && THEMES.some((t) => t.id === value);
}

/** Falls back to the default rather than throwing: a stale id must not break a page. */
export function resolveTheme(value: unknown): string {
  return isThemeId(value) ? value : DEFAULT_THEME;
}
`;

/**
 * The `:root:not([data-theme])` fallback is the default theme's palette repeated, and
 * check-themes.mjs compares the two token by token. Leaving it out of the generator made
 * editing the default theme fail at the check step with nothing pointing at the cause:
 * the theme file was rewritten and this block was not.
 *
 * Only the declarations are replaced. The comment above the block explains why the
 * `:not()` is load-bearing, and is not something to regenerate.
 */
const FALLBACK_BLOCK = /(:root:not\(\[data-theme\]\) \{\n)[\s\S]*?(\n\})/;

function globalsCss() {
  const fallback = SOLVED[DEFAULT_ID];
  if (!fallback) throw new Error(`DEFAULT_ID is "${DEFAULT_ID}", which is not in RAW`);
  const css = readFileSync(GLOBALS, "utf8");
  if (!FALLBACK_BLOCK.test(css)) {
    throw new Error("could not find the :root:not([data-theme]) block in globals.css");
  }
  return css.replace(FALLBACK_BLOCK, `$1  color-scheme: ${fallback.mode};\n${tokenBlock(fallback)}$2`);
}

/**
 * Everything the generator would write, as [url, contents], plus the generated files
 * that are no longer backed by a palette.
 *
 * The theme directory holds nothing but generated CSS, so anything in it the generator
 * did not just produce is stale by definition. Retiring a theme used to leave its file
 * behind, and the checker then refused the orphan — correctly, but pointing at one
 * generated file for being absent from another, which is not where the contributor acts.
 */
export function render() {
  const files = Object.entries(SOLVED).map(([key, t]) => [new URL(`${key}.css`, THEME_DIR), themeCss(key, t)]);
  files.push([MANIFEST, manifestTs()], [GLOBALS, globalsCss()]);
  const stale = readdirSync(THEME_DIR)
    .filter((name) => name.endsWith(".css") && !SOLVED[name.replace(/\.css$/, "")]);
  return { files, stale };
}

function main() {
  // A theme whose colours cannot carry text must not reach the CSS at all: the generated
  // files are what check-themes.mjs reads, so writing them first would only mean the
  // failure arrives one command later, wearing a stale palette.
  if (report()) {
    console.error("\nRefusing to write: the solver could not satisfy the contract above.");
    process.exit(1);
  }

  let plan;
  try {
    plan = render();
  } catch (error) {
    console.error(`\nRefusing to write: ${error.message}.`);
    process.exit(1);
  }

  for (const [url, contents] of plan.files) writeFileSync(url, contents);
  for (const name of plan.stale) {
    unlinkSync(new URL(name, THEME_DIR));
    console.log(`removed src/styles/themes/${name} (no longer in RAW)`);
    console.log("  drop its @import from src/app/globals.css too; the checker fails until you do");
  }
  console.log(`\nwrote ${Object.keys(SOLVED).length} theme files + the manifest + the globals.css fallback`);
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

if (isMain()) main();
