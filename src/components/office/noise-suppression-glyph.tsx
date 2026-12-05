import { cn } from "@/lib/utils";

/**
 * Noise suppression, drawn as a sound wave with a sparkle over it: your voice,
 * cleaned up. Off is the same wave with no sparkle and a slash through it, the
 * way the mic and the camera say off beside it. Lucide has no icon for this
 * (its audio glyphs read as "volume" or "recording"), so it is drawn here on
 * Lucide's grid and stroke so it sits in the same row as theirs.
 *
 * Decorative: the button that holds it says what it does in words.
 */
export function NoiseSuppressionGlyph({ on, className }: { on: boolean; className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("h-4 w-4", className)}
    >
      <path d="M3 10v4M7 6v12M11 3v18M15 8v8M19 12v6" />
      {on ? (
        <path
          d="M19 1.5Q19.6 4.4 22.5 5Q19.6 5.6 19 8.5Q18.4 5.6 15.5 5Q18.4 4.4 19 1.5Z"
          fill="currentColor"
          strokeWidth={1}
        />
      ) : (
        <path d="M2 2l20 20" />
      )}
    </svg>
  );
}
