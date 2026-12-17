import assert from "node:assert/strict";
import { test } from "node:test";
import { FIT, MAX_ZOOM, screenView } from "../src/lib/screen-zoom.ts";

const frame = { width: 800, height: 600, videoWidth: 1920, videoHeight: 1080 };

test("zoom keeps the picture point under the cursor, and a pinch can move it too", () => {
  const anchor = { x: 90, y: -60 };
  const zoomed = screenView(FIT, frame, 2, anchor);
  assert.deepEqual(zoomed, { zoom: 2, x: -90, y: 60 });
  assert.deepEqual(screenView(zoomed, frame, 3, anchor, { x: 120, y: -80 }), { zoom: 3, x: -150, y: 100 });
  assert.deepEqual(screenView(zoomed, frame, 1, anchor), FIT);
});

test("panning reaches every edge without dragging the letterbox bars into view", () => {
  // At 2×, the visible picture is 1600 by 900 inside an 800 by 600 stage.
  for (const dx of [-1, 1]) {
    for (const dy of [-1, 1]) {
      const corner = screenView(FIT, frame, 2, FIT, { x: dx * 2000, y: dy * 2000 });
      assert.deepEqual(corner, { zoom: 2, x: dx * 400, y: dy * 150 });
      // The same stage at 1.2× has no vertical overflow.
      assert.deepEqual(screenView(corner, frame, 1.2), { zoom: 1.2, x: dx * 80, y: 0 });
    }
  }
});

test("a portrait share or a wider stage re-centres any axis that now fits", () => {
  const view = { zoom: 2, x: 400, y: 150 };
  assert.deepEqual(screenView(view, { ...frame, videoWidth: 540 }, 2), { ...view, x: 0 });
  assert.deepEqual(screenView(view, { ...frame, width: 2400 }, 2), { ...view, x: 0 });
});

test("zoom is bounded and returns to the entire screen at the minimum", () => {
  const view = screenView(FIT, frame, 100, { x: 10, y: 10 });
  assert.equal(view.zoom, MAX_ZOOM);
  assert.deepEqual(screenView(view, frame, 0.25), FIT);
  assert.deepEqual(screenView(view, { ...frame, videoHeight: 0 }, 2), FIT);
});
