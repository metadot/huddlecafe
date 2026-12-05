import type React from "react";

/**
 * Faces without photos still need to be told apart.
 *
 * A name maps to one of eight hues, the same hue everywhere, so a person looks like
 * themselves in a sidebar, a transcript and a profile card.
 *
 * A tile takes its lightness from the theme's own raised surface and changes only hue.
 * Two reasons. A person is not a state: the old set held a green and a crimson that read
 * as "available" and "do not disturb", so the only participant in the Common Room
 * rendered as a large red circle. And a fixed palette only works on one mode, where a
 * tile derived from --raised follows whatever theme is loaded and keeps the initials at
 * the contrast the theme already guarantees for --ink on that surface.
 */

/** Hues well clear of the open/ask/shut signals and of any theme accent. */
const AVATAR_HUES = [262, 212, 170, 32, 330, 192, 242, 288];

// The chroma lives beside the declaration, in `.avatar-tint` in globals.css. It is 0.08:
// at that much colour the worst hue in the worst theme still puts --ink at 4.68:1.
// scripts/check-themes.mjs reads these hues and that chroma and measures the worst tile
// per theme, so changing either re-runs the check rather than quietly invalidating it.

function hash(seed: string): number {
  let value = 0;
  for (let index = 0; index < seed.length; index++) {
    value = seed.charCodeAt(index) + ((value << 5) - value);
  }
  return Math.abs(value);
}

/**
 * A stable inline background for `seed` (a user id), as a CSS colour value.
 *
 * Inline rather than a class because the mix has to name a hue Tailwind does not
 * know about and a token only the theme knows the value of.
 */
export function avatarHue(seed: string): number {
  return AVATAR_HUES[hash(seed) % AVATAR_HUES.length];
}

/**
 * The inline style for a tile. The hue goes in as a custom property and `.avatar-tint`
 * in globals.css turns it into a colour, declared twice so an engine without relative
 * colour syntax falls back to a plain `--raised` tile rather than no background at all.
 */
export function avatarTint(seed: string): React.CSSProperties {
  return { "--avatar-hue": `${avatarHue(seed)}` } as React.CSSProperties;
}

/** Up to two initials from a display name. */
export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);
}
