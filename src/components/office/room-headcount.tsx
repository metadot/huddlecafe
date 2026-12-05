"use client";

import { UserPlus } from "lucide-react";
import { InviteMemberToRoomDialog } from "./invite-member-to-room-dialog";

interface RoomHeadcountProps {
  previewState?: "loading" | "unavailable" | "private" | "ready";
  count: number;
  workspaceId: string;
  workspaceSlug: string;
  officeId: string;
  officeName: string;
  /** Your own personal office, which is told apart from a shared room you happen to be alone in. */
  isOwnOffice?: boolean;
}

// Closed after the first guest arrived, the dialog has no trigger to return
// focus to: send it to the header's invite button, not the page body.
function returnFocus(event: Event) {
  if (document.querySelector("[data-invite-alone]")) return;
  const headerInvite = document.querySelector<HTMLElement>("[data-room-invite]");
  if (!headerInvite) return;
  event.preventDefault();
  headerInvite.focus();
}

/**
 * The "who is here" line under a room's name. Alone in the room, it says so
 * and offers the invite right there: the header's person-plus icon is easy to
 * miss when there is nobody to talk to yet (a user report).
 *
 * The count is set in the annotation voice, because DESIGN.md gives counts to
 * Geist Mono and this line is a count. What it says is a statement, not an
 * audit: your own empty office reads "yours", the word the floor card already
 * uses for it, rather than counting the people who are not in it. A room is
 * not a deficiency when you are working in it alone with the door open.
 *
 * "N here", not the floor card's "N in", and that is deliberate rather than
 * drift: the floor looks at rooms you are not in, so "3 in" names the room it
 * is written on; this line is read from inside, where "here" is the room. Both
 * are the annotation voice and both name the same count.
 *
 * Nobody at all — not even you — means the call has not connected yet, so it
 * says that instead of reporting an occupancy of zero.
 *
 * The dialog stays mounted whatever the count, and only its trigger depends on
 * being alone: an invite left open must not close when the first guest arrives.
 */
export function RoomHeadcount({ count, workspaceId, workspaceSlug, officeId, officeName, isOwnOffice = false, previewState }: RoomHeadcountProps) {
  if (previewState) return <span className="annot text-ink-3">{previewState === "loading" ? "Loading who’s here…" : previewState === "unavailable" ? "Couldn’t load who’s here" : previewState === "private" ? "Who’s here is private" : count === 0 ? "No one is in this room yet" : `${count} here`}</span>;
  const alone = count === 1;
  const state = count === 0 ? "connecting…" : alone ? (isOwnOffice ? "yours" : "just you here") : `${count} here`;
  return (
    <>
      <span className="annot text-ink-3">{state}</span>
      <InviteMemberToRoomDialog workspaceId={workspaceId} workspaceSlug={workspaceSlug} officeId={officeId} officeName={officeName}
        onCloseAutoFocus={returnFocus}>
        {alone ? (
          <button
            type="button"
            data-invite-alone
            // Inline text with no padding collapsed to the 18px line-height it
            // inherited, missing even the 24px of WCAG 2.5.8 — and this is the
            // control someone alone on a phone taps.
            //
            // The target is grown by the box's own height, not by a
            // pseudo-element that overflows it. An overflowing hit area was tried first, to
            // spend no layout in chrome that stays open all day; but the h2 sits
            // flush on top of this line, so it covered the lower half of the
            // room name and a click on the title opened this dialog. There is
            // no slack above, so the box itself has to be the target.
            className="inline-flex min-h-6 items-center gap-1.5 text-sm font-medium text-accent-text underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-accent-text"
          >
            <UserPlus aria-hidden className="h-4 w-4" />
            Ask someone in
          </button>
        ) : null}
      </InviteMemberToRoomDialog>
    </>
  );
}
