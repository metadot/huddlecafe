/**
 * Where the floating mini call may rest: one of the four app corners.
 *
 * Dragging is free; letting go is not. On release the card snaps to the
 * nearest corner, and while it is dragged near a corner that corner pulls
 * on it (`applyMagnetism`), so the snap is felt before it happens rather
 * than only announced by it.
 */

export type MiniCallCorner = "top-left" | "top-right" | "bottom-left" | "bottom-right";

export interface MiniCallPoint {
  x: number;
  y: number;
}

export interface MiniCallSize {
  width: number;
  height: number;
}

/** Gap between the card and the viewport edge, matching the old `bottom-4 right-4`. */
export const MINI_CALL_MARGIN = 16;

/** How close (px) a dragged card must get before a corner starts pulling on it. */
export const MINI_CALL_SNAP_DISTANCE = 72;

/** Fraction of the remaining distance to the corner covered per magnetism step. */
const MAGNETIC_PULL = 0.45;

const CORNERS: readonly MiniCallCorner[] = ["top-left", "top-right", "bottom-left", "bottom-right"];

export function isMiniCallCorner(value: unknown): value is MiniCallCorner {
  return typeof value === "string" && (CORNERS as readonly string[]).includes(value);
}

export function cornerPosition(
  corner: MiniCallCorner,
  viewport: MiniCallSize,
  size: MiniCallSize,
  margin: number = MINI_CALL_MARGIN
): MiniCallPoint {
  return {
    x: corner.endsWith("right") ? Math.max(margin, viewport.width - size.width - margin) : margin,
    y: corner.startsWith("bottom") ? Math.max(margin, viewport.height - size.height - margin) : margin,
  };
}

export function clampPosition(
  point: MiniCallPoint,
  viewport: MiniCallSize,
  size: MiniCallSize,
  margin: number = MINI_CALL_MARGIN
): MiniCallPoint {
  return {
    x: Math.min(Math.max(point.x, margin), Math.max(margin, viewport.width - size.width - margin)),
    y: Math.min(Math.max(point.y, margin), Math.max(margin, viewport.height - size.height - margin)),
  };
}

export function nearestCorner(point: MiniCallPoint, viewport: MiniCallSize, size: MiniCallSize): MiniCallCorner {
  let best: MiniCallCorner = "bottom-right";
  let bestDistance = Infinity;
  for (const corner of CORNERS) {
    const target = cornerPosition(corner, viewport, size);
    const distance = Math.hypot(point.x - target.x, point.y - target.y);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = corner;
    }
  }
  return best;
}

/**
 * The card's `left`/`top` are its logical position. A CSS `translate` (the
 * chat sheet lifting a bottom-corner card) shifts where it is seen — and
 * where the pointer and `getBoundingClientRect()` are — without touching
 * `left`/`top`, by `translateY` px. Dragging must work in visual space and
 * store back in logical space, or the two disagree by the sheet's height.
 */
export function toVisualPosition(logical: MiniCallPoint, translateY: number): MiniCallPoint {
  return { x: logical.x, y: logical.y + translateY };
}

export function toLogicalPosition(visual: MiniCallPoint, translateY: number): MiniCallPoint {
  return { x: visual.x, y: visual.y - translateY };
}

/**
 * Only a `pointerup` is followed by a click worth suppressing (the drag's
 * own release landing on the room link). A `pointercancel` is not followed
 * by a click, so suppressing there would eat the next ordinary tap.
 */
export function shouldSuppressClickAfterDrag(end: "up" | "cancel", moved: boolean): boolean {
  return end === "up" && moved;
}

/**
 * Pull `point` toward the nearest corner when it is within snap range.
 * Outside the range the point is returned unchanged; on the corner, exactly.
 */
export function applyMagnetism(
  point: MiniCallPoint,
  viewport: MiniCallSize,
  size: MiniCallSize,
  snapDistance: number = MINI_CALL_SNAP_DISTANCE
): MiniCallPoint {
  const target = cornerPosition(nearestCorner(point, viewport, size), viewport, size);
  const dx = target.x - point.x;
  const dy = target.y - point.y;
  if (Math.hypot(dx, dy) > snapDistance) return point;
  return { x: point.x + dx * MAGNETIC_PULL, y: point.y + dy * MAGNETIC_PULL };
}
