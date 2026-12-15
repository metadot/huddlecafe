export const FIT = { zoom: 1, x: 0, y: 0 };
export const MAX_ZOOM = 6;

type Point = { x: number; y: number };
type Frame = { width: number; height: number; videoWidth: number; videoHeight: number };

/**
 * Offsets are CSS pixels from the centre of the stage. Keep the picture point
 * under "from" under "to" as it scales. A wheel zoom has one fixed anchor,
 * a drag moves it, and a pinch moves and scales around the fingers' midpoint.
 */
export function screenView(
  view: typeof FIT,
  frame: Frame,
  requestedZoom: number,
  from: Point = FIT,
  to: Point = from,
) {
  const { width, height, videoWidth, videoHeight } = frame;
  if (requestedZoom <= 1 || !videoWidth || !videoHeight) return FIT;
  const zoom = Math.min(MAX_ZOOM, requestedZoom);
  const ratio = zoom / view.zoom;
  // object-fit: contain can leave bars on either axis. Only the actual
  // picture counts towards the distance we can drag, never the bars.
  const scale = Math.min(width / videoWidth, height / videoHeight) * zoom;
  function clamp(offset: number, overflow: number) {
    return overflow > 0 ? Math.max(-overflow / 2, Math.min(overflow / 2, offset)) : 0;
  }
  return {
    zoom,
    x: clamp(to.x + (view.x - from.x) * ratio, videoWidth * scale - width),
    y: clamp(to.y + (view.y - from.y) * ratio, videoHeight * scale - height),
  };
}
