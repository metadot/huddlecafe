import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { test } from "node:test";

import { CHECKS, SOLVED, unsolved } from "../scripts/solve-themes.mjs";
import { render } from "../scripts/emit-themes.mjs";

const root = process.cwd();
const name = (url) => relative(root, fileURLToPath(url));

// Value: protects=the generated theme files are what the generator produces, so the
// palettes in scripts/theme-palettes.mjs remain the source of truth; fails_when=someone
// hand-edits a generated file, or changes the solver without regenerating; why_new=
// check-themes.mjs measures the committed values against the contract, which a
// hand-edited file can still satisfy, so drift between source and output was invisible;
// seam=render() returns contents instead of writing; no_claim=that the values are legal,
// which is check-themes.mjs's job
test("every generated file matches what the generator would write", () => {
  const { files } = render();
  // Derived, not written down: a pinned count fails a legitimate retirement, and is the
  // same mistake as the "12/12" the solver's report used to print.
  const expected = Object.keys(SOLVED).length + 2; // every theme, plus the manifest and globals.css
  assert.equal(files.length, expected, `expected ${expected} generated files, got ${files.length}`);

  for (const [url, expected] of files) {
    assert.equal(
      readFileSync(url, "utf8"),
      expected,
      `${name(url)} differs from the generator's output — run \`make themes\``
    );
  }
});

// Value: protects=a retired theme leaving its CSS behind; fails_when=the stale sweep
// stops reporting files with no palette; why_new=the orphan was only caught later, by the
// checker complaining that one generated file was missing from another
test("the generator reports no stale theme files for the shipping set", () => {
  assert.deepEqual(render().stale, []);
});

// The solver's own floors have to be at least as strict as the ones check-themes.mjs
// enforces on what gets written, or the generator reports a clean run and produces CSS
// the checker then rejects. ink-2 and ink-3 on the canvas were missing from the solver
// while the checker required them, which is exactly that gap.
test("the solver's floors cover the pairs the checker enforces", () => {
  const checker = readFileSync("scripts/check-themes.mjs", "utf8");
  const enforced = [...checker.matchAll(/\["([a-z0-9-]+) (?:on|vs) ([a-z0-9-]+)"/g)]
    .map(([, fg, bg]) => `${fg}/${bg}`);
  assert.ok(enforced.length >= 20, `expected to parse the checker's pairs, got ${enforced.length}`);

  const key = (s) => s.replace(/-/g, "");
  const solved = new Set(CHECKS(Object.values(SOLVED)[0]).map(([label]) => key(label)));

  // only the pairs the solver is responsible for choosing a value for
  const owned = enforced.filter((pair) => {
    const [fg, bg] = pair.split("/");
    return ["ink", "ink-2", "ink-3"].includes(fg) && ["canvas", "surface"].includes(bg);
  });
  assert.ok(owned.length >= 5, `expected the ink pairs, got ${owned.join(", ")}`);
  for (const pair of owned) {
    assert.ok(solved.has(key(pair)), `the checker enforces ${pair} but the solver never solves for it`);
  }
});

// Value: protects=the solver reporting success on a palette it could not solve;
// fails_when=an unsatisfiable seed stops being recorded, which used to surface as a
// TypeError inside a hex parse instead of naming the theme and token
test("the shipping palettes are all solvable, and every theme passes its own checks", () => {
  assert.deepEqual(unsolved, [], "a seed could not be solved along its hue");
  for (const [id, t] of Object.entries(SOLVED)) {
    for (const [label, ratio, floor] of CHECKS(t)) {
      assert.ok(ratio() >= floor, `${id}: ${label} is ${ratio().toFixed(2)}, floor is ${floor}`);
    }
  }
});

/*
 * The refusal path, end to end.
 *
 * `make themes` emits and then checks, so a palette that cannot meet the contract has to
 * be stopped before anything is written — otherwise the failure arrives one command later
 * with the tree already wearing a stale palette. That guard sits three lines above the
 * write loop and was only ever verified by hand.
 *
 * The generator is run as its own process against a stubbed palette module in a temp
 * tree, because the solved table is computed at import time and cannot be injected. The
 * copy is deliberately a whole working tree: the test proves the solver is what stops it,
 * not a missing file, so globals.css is given the block the emitter needs.
 */
test("an unsolvable palette is refused before anything is written", () => {
  const dir = mkdtempSync(join(tmpdir(), "huddlecafe-themes-"));
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "src/styles/themes"), { recursive: true });
    mkdirSync(join(dir, "src/app"), { recursive: true });
    mkdirSync(join(dir, "src/lib"), { recursive: true });
    for (const f of ["solve-themes.mjs", "emit-themes.mjs"]) {
      cpSync(`scripts/${f}`, join(dir, "scripts", f));
    }

    // --ink has to clear 4.5 on the canvas and 5.1 on the raised surface. A black canvas
    // and a white raised surface ask for lightness >= 0.175 and <= 0.156 at once, so no
    // colour satisfies it at any hue — unsatisfiable by arithmetic, not by the step grid.
    writeFileSync(join(dir, "scripts/theme-palettes.mjs"), `
export const DEFAULT_ID = "impossible";
export const RAW = {
  impossible: { label: "Impossible", mode: "dark",
    canvas: "#000000", surface: "#000000", raised: "#ffffff", line: "#222222",
    ink: "#808080", ink2: "#808080", ink3: "#808080",
    accent: "#3d59a1", accentInk: "#ffffff", accentText: "#7aa2f7",
    open: "#9ece6a", ask: "#e0af68", shut: "#f7768e", alert: "#f7768e" },
};
`);

    const sentinels = {
      "src/app/globals.css": ":root:not([data-theme]) {\n  color-scheme: dark;\n  --canvas: #16161e;\n}\n",
      "src/lib/themes.ts": "// untouched\n",
      "src/styles/themes/impossible.css": "/* untouched */\n",
    };
    for (const [rel, body] of Object.entries(sentinels)) writeFileSync(join(dir, rel), body);

    const run = spawnSync(process.execPath, [join(dir, "scripts/emit-themes.mjs")], { encoding: "utf8" });

    assert.notEqual(run.status, 0, "the generator must exit non-zero on an unsolvable palette");
    assert.match(run.stderr, /Refusing to write/, "it must say it is refusing, on stderr");
    assert.match(run.stdout, /impossible\s+ink\s+#808080 cannot meet the contract/,
      "it must name the theme and the token that could not be solved");

    for (const [rel, body] of Object.entries(sentinels)) {
      assert.equal(readFileSync(join(dir, rel), "utf8"), body, `${rel} was written despite the refusal`);
    }
    assert.deepEqual(readdirSync(join(dir, "src/styles/themes")), ["impossible.css"],
      "no theme file should be added or removed by a refused run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
