/**
 * The maths of the profile picture crop frame. The picture is shown filling
 * a square frame (`viewport` px), scaled by `zoom` (1 = just fills it) and
 * moved by `dx`/`dy` px from centred. Kept apart from the canvas so what you
 * see and what is saved are one calculation.
 */

/** How far the picture may move before the frame would show an empty edge. */
export function clampOffset(width: number, height: number, viewport: number, zoom: number, dx: number, dy: number) {
  const scale = (viewport / Math.min(width, height)) * zoom;
  const slackX = Math.max(0, (width * scale - viewport) / 2);
  const slackY = Math.max(0, (height * scale - viewport) / 2);
  const clamp = (value: number, slack: number) => Math.min(slack, Math.max(-slack, value)) + 0; // +0 turns -0 into 0
  return { dx: clamp(dx, slackX), dy: clamp(dy, slackY) };
}

/** The square of the original picture, in its own pixels, that the frame shows. */
export function cropRect(width: number, height: number, viewport: number, zoom: number, dx: number, dy: number) {
  const scale = (viewport / Math.min(width, height)) * zoom;
  const side = viewport / scale;
  const centreX = width / 2 - dx / scale;
  const centreY = height / 2 - dy / scale;
  return { sx: centreX - side / 2, sy: centreY - side / 2, side };
}
