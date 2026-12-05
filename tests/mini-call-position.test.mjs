import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

function loadSource(relativePath) {
  const filename = path.join(root, relativePath);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(createRequire(filename), sourceModule, sourceModule.exports);
  return sourceModule.exports;
}

const {
  MINI_CALL_MARGIN,
  MINI_CALL_SNAP_DISTANCE,
  cornerPosition,
  nearestCorner,
  applyMagnetism,
  clampPosition,
  isMiniCallCorner,
  toVisualPosition,
  toLogicalPosition,
  shouldSuppressClickAfterDrag,
} = loadSource("src/lib/mini-call-position.ts");

const viewport = { width: 1000, height: 800 };
const size = { width: 240, height: 200 };

test("cornerPosition pins the card inside each app corner", () => {
  assert.deepEqual(cornerPosition("top-left", viewport, size), { x: MINI_CALL_MARGIN, y: MINI_CALL_MARGIN });
  assert.deepEqual(cornerPosition("top-right", viewport, size), { x: 1000 - 240 - MINI_CALL_MARGIN, y: MINI_CALL_MARGIN });
  assert.deepEqual(cornerPosition("bottom-left", viewport, size), { x: MINI_CALL_MARGIN, y: 800 - 200 - MINI_CALL_MARGIN });
  assert.deepEqual(cornerPosition("bottom-right", viewport, size), { x: 1000 - 240 - MINI_CALL_MARGIN, y: 800 - 200 - MINI_CALL_MARGIN });
});

test("nearestCorner picks the corner the card centre is closest to", () => {
  assert.equal(nearestCorner({ x: 20, y: 20 }, viewport, size), "top-left");
  assert.equal(nearestCorner({ x: 700, y: 20 }, viewport, size), "top-right");
  assert.equal(nearestCorner({ x: 20, y: 560 }, viewport, size), "bottom-left");
  assert.equal(nearestCorner({ x: 700, y: 560 }, viewport, size), "bottom-right");
  // Dead centre of the free area resolves deterministically, never undefined.
  assert.ok(isMiniCallCorner(nearestCorner({ x: 380, y: 300 }, viewport, size)));
});

test("applyMagnetism pulls a nearby card toward its corner and leaves a far one alone", () => {
  const corner = cornerPosition("bottom-right", viewport, size);
  const near = { x: corner.x - MINI_CALL_SNAP_DISTANCE + 10, y: corner.y };
  const pulled = applyMagnetism(near, viewport, size);
  assert.ok(pulled.x > near.x && pulled.x < corner.x, `expected pull toward corner, got ${JSON.stringify(pulled)}`);
  assert.equal(pulled.y, corner.y);

  const far = { x: 300, y: 300 };
  assert.deepEqual(applyMagnetism(far, viewport, size), far);

  // Exactly on the corner there is nothing left to pull.
  assert.deepEqual(applyMagnetism(corner, viewport, size), corner);
});

test("clampPosition keeps the whole card inside the viewport", () => {
  assert.deepEqual(clampPosition({ x: -50, y: -50 }, viewport, size), { x: MINI_CALL_MARGIN, y: MINI_CALL_MARGIN });
  assert.deepEqual(clampPosition({ x: 9999, y: 9999 }, viewport, size), cornerPosition("bottom-right", viewport, size));
  assert.deepEqual(clampPosition({ x: 100, y: 100 }, viewport, size), { x: 100, y: 100 });
});

test("visual and logical positions convert through a CSS translate offset", () => {
  // The chat sheet lifts a bottom-corner card with `translate` (negative Y):
  // left/top stay logical, the pointer and getBoundingClientRect are visual.
  const logical = { x: 744, y: 584 };
  const translateY = -392;
  const visual = toVisualPosition(logical, translateY);
  assert.deepEqual(visual, { x: 744, y: 192 });
  assert.deepEqual(toLogicalPosition(visual, translateY), logical);
  // Dragging in visual space then converting back must not lose the offset:
  // a visual drag to the top must snap as a top corner, not a bottom one.
  const draggedVisual = { x: visual.x, y: 20 };
  assert.equal(nearestCorner(draggedVisual, viewport, size), "top-right");
  assert.deepEqual(toLogicalPosition(draggedVisual, translateY), { x: 744, y: 412 });
  // No translation is the identity.
  assert.deepEqual(toVisualPosition(logical, 0), logical);
  assert.deepEqual(toLogicalPosition(logical, 0), logical);
});

test("only a pointerup after a real drag suppresses the following click", () => {
  assert.equal(shouldSuppressClickAfterDrag("up", true), true);
  assert.equal(shouldSuppressClickAfterDrag("up", false), false);
  // A cancelled drag is not followed by a click; suppressing would eat the
  // next ordinary tap.
  assert.equal(shouldSuppressClickAfterDrag("cancel", true), false);
  assert.equal(shouldSuppressClickAfterDrag("cancel", false), false);
});

test("isMiniCallCorner only accepts the four stored corners", () => {
  for (const corner of ["top-left", "top-right", "bottom-left", "bottom-right"]) {
    assert.equal(isMiniCallCorner(corner), true);
  }
  for (const bad of ["bottom", "middle", "", null, undefined, 42]) {
    assert.equal(isMiniCallCorner(bad), false);
  }
});
