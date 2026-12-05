import type { DoorState } from "@/lib/doors";
import { cn } from "@/lib/utils";

/** One word and one colour per door, so the room list, the floor and the room agree. */
export const DOOR_LOOK: Record<DoorState, { tone: string; label: string }> = {
  open: { tone: "text-open", label: "Come in anytime" },
  ask: { tone: "text-ask", label: "Knock first" },
  closed: { tone: "text-shut", label: "Shut" },
};

/**
 * A door, drawn as a doorway seen head on, told apart by how much of the opening is
 * blocked: nothing, half, all of it.
 *
 *   open    an empty frame, you can walk through
 *   ask     half blocked, knock first
 *   closed  solid
 *
 * The first version of this drew a plan-view door and distinguished the three by the
 * angle of the leaf, with the wall at 40% opacity and the swing arc dashed at 50%. That
 * is a fine drawing at 44px and unreadable at the 16-20px it actually ships at: angle is
 * a poor channel when a glyph is twenty pixels wide, and the shut state read as a minus
 * sign. Fill is a categorical difference the eye resolves instantly at any size, and it
 * survives greyscale, so the three states do not lean on colour alone.
 *
 * Decorative either way: wherever this appears the door is also said in words, in a
 * label or in sr-only text.
 */
export function DoorGlyph({
  door,
  className,
  muted = false,
  titled = true,
}: {
  door: DoorState;
  className?: string;
  muted?: boolean;
  /**
   * The hover tooltip. Pass `false` wherever the door is already named in
   * visible text beside the glyph: a `title` repeating the word underneath it
   * fires a second native tooltip under the real one, and it was never the
   * accessible route anyway — `title` does not exist on touch or at the
   * keyboard, which is why the word has to be on the page.
   */
  titled?: boolean;
}) {
  const { tone, label } = DOOR_LOOK[door];
  return (
    <span
      title={titled ? label : undefined}
      className={cn("inline-flex shrink-0", muted ? "text-ink-3" : tone, className)}
    >
      <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" aria-hidden>
        {/* the opening */}
        <rect x="4.5" y="3.5" width="15" height="17" rx="1" stroke="currentColor" strokeWidth="2" />
        {door === "ask" && <path d="M5.5 12 H18.5 V19.5 H5.5 Z" fill="currentColor" />}
        {door === "closed" && (
          <rect x="4.5" y="3.5" width="15" height="17" rx="1" fill="currentColor" />
        )}
      </svg>
    </span>
  );
}
