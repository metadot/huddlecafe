import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync("src/components/office/office-room.tsx", "utf8");

/** Pull `MIN_TILE_PX`, `gridTemplate` and `getGridColumns` out of the component and run them. */
function gridHelpers() {
  const pick = (re) => { const m = source.match(re); assert.ok(m, `found ${re}`); return m[0]; };
  const code = [
    pick(/const MIN_TILE_PX = \d+;/),
    pick(/function gridTemplate\(maxColumns: number\): string \{[\s\S]*?\n\}/),
    pick(/function getGridColumns\(itemCount: number\): number \{[\s\S]*?\n\}/),
    "return { gridTemplate, getGridColumns };",
  ].join("\n");
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  return new Function(js)();
}

/**
 * How many columns a browser lays out for `template` in a row `width` px wide
 * with a 12 px gap: auto-fill makes as many tracks as fit at their minimum.
 */
function columnsAt(template, width) {
  const m = template.match(/^repeat\(auto-fill, minmax\((.*), 1fr\)\)$/);
  assert.ok(m, `template is auto-fill minmax: ${template}`);
  const expr = m[1].replace(/100%/g, String(width)).replace(/0\.75rem/g, "12").replace(/(\d)px/g, "$1")
    .replace(/\bmin\(/g, "Math.min(").replace(/\bmax\(/g, "Math.max(");
  const minTrack = new Function(`return ${expr}`)();
  assert.ok(minTrack <= width, "a column is never wider than the row");
  return Math.max(1, Math.floor((width + 12) / (minTrack + 12)));
}

// Value: protects=participant videos on a phone sit two to a row and stack down
// the screen instead of running off its side; fails_when=the grid goes back to a
// fixed column count (two 213 px tiles on a 358 px row), drops to one face per
// row on a phone, or the screen-share / featured strips scroll sideways on a
// phone; why_new=helpdesk-1991, then one tile per row on a phone was too few;
// seam=the component's own grid template, evaluated at real widths, and its
// layout classes; no_claim=pixel rendering (checked in a phone-sized browser)
test("on a phone the call grid keeps two columns, on a desktop it keeps its columns", () => {
  const { gridTemplate, getGridColumns } = gridHelpers();
  for (const people of [2, 3, 4, 6, 9, 12]) {
    const max = getGridColumns(people);
    const template = gridTemplate(max);
    for (const phone of [256, 322, 382]) {
      assert.equal(columnsAt(template, phone), 2, `${people} people on a ${phone} px row: two columns`);
    }
    assert.ok(columnsAt(template, 850) <= max, `${people} people on a desktop: never more than ${max} columns`);
    assert.equal(columnsAt(template, 1600), max, `${people} people on a wide screen: all ${max} columns`);
  }
  assert.equal(columnsAt(gridTemplate(3), 600), 2, "a tablet fits two readable columns");
  assert.equal(columnsAt(gridTemplate(3), 800), 3, "a desktop row of 800 px keeps three 220 px columns");
  assert.equal(columnsAt(gridTemplate(1), 200), 1, "one person still has one full-width column");
  assert.equal(columnsAt(gridTemplate(1), 382), 1, "one person on a phone: one full-width tile");
});

test("with a screen or a person featured, a phone stacks the stage and never scrolls sideways", () => {
  const spotlight = source.match(/data-stage-layout="spotlight"[\s\S]*?data-stage-strip="bottom"\s*className="([^"]+)"/);
  assert.ok(spotlight, "found the screen-share strip");
  const featured = source.match(/data-stage-layout="featured" className="([^"]+)"[\s\S]*?data-featured-strip className="([^"]+)"\s*>\s*<div className="([^"]+)"/);
  assert.ok(featured, "found the featured layout");
  const classes = [spotlight[1], featured[1], featured[2], featured[3]].join(" ").split(/\s+/);
  for (const c of classes) {
    assert.ok(!/^(overflow-x-auto|overflow-x-scroll|w-48|flex-row)$/.test(c), `"${c}" applies on phones too; keep it behind sm:`);
  }
  assert.ok(spotlight[1].split(/\s+/).includes("grid-cols-2"), "people under a shared screen wrap in two columns on a phone");
  assert.ok(featured[3].split(/\s+/).includes("grid-cols-2"), "people beside a featured person wrap in two columns on a phone");
  assert.ok(featured[1].split(/\s+/).includes("flex-col"), "the featured person sits above the others on a phone");
  const person = source.match(/data-stage-featured-person className="([^"]+)"/);
  assert.ok(person, "found the featured person's box");
  const box = person[1].split(/\s+/);
  assert.ok(!box.includes("aspect-video"), "a featured person is not squeezed into a 16:9 box on a phone");
  const minRem = Number((box.find((c) => /^min-h-\d+$/.test(c)) ?? "min-h-0").slice(6)) / 4;
  assert.ok(minRem * 16 >= 200, "the box is tall enough for the camera-off card (about 196 px)");
});
