/**
 * Your own camera is a mirror; everyone else's is a window.
 *
 * A camera shows you as others see you: raise your right hand and it
 * stands on the left of the frame, which reads wrong on your own tile —
 * you reach for the side the picture tells you to, and it is the other
 * one. So the local camera tile is flipped, like every mirror you have
 * ever used. Remote participants are never flipped (they should read as
 * they are, text on a shirt included), and a screen share never is: its
 * text must stay readable, your own screen included.
 *
 * Only the `<video>` element is flipped, never its tile, so the name and
 * badges on it stay the right way round.
 */
export function shouldMirrorVideo(input: { isLocal: boolean; isScreenShare: boolean }): boolean {
  return input.isLocal && !input.isScreenShare;
}
