/**
 * Colors for media controls, shared by the sidebar voice panel and the office
 * control bar so a state looks the same in both: the open green while the camera or
 * a screen share is on, red while the mic is muted or the user is deafened.
 * The colours are the presence tokens, so "live" reads the same everywhere.
 */
export const MEDIA_TONE = {
  idle: "bg-raised text-ink-2 hover:bg-raised-hover hover:text-ink",
  on: "bg-open text-canvas hover:ring-2 hover:ring-ink/25",
  // A raised hand is not live media, so it gets its own amber rather than reading like
  // a camera that is on. --ask is that amber: on a door it already means "waiting".
  raised: "bg-ask text-canvas hover:ring-2 hover:ring-ink/25",
  off: "bg-shut text-canvas hover:ring-2 hover:ring-ink/25",
  unavailable: "cursor-not-allowed bg-raised/50 text-ink-3",
} as const;

/**
 * The same tones for LiveKit's `lk-button`, whose own background and hover
 * rules would otherwise win.
 */
export const CONTROL_BAR_TONE = {
  on: "bg-open! text-canvas! hover:ring-2 hover:ring-ink/25",
  raised: "bg-ask! text-canvas! hover:ring-2 hover:ring-ink/25",
  off: "bg-shut! text-canvas! hover:ring-2 hover:ring-ink/25",
} as const;
