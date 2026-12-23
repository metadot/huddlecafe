/**
 * Who is here, in words. They are set in the annotation voice, because
 * DESIGN.md gives counts to Geist Mono and this is a count.
 *
 * Your own empty office reads "yours", the word the floor card already uses for
 * it, rather than counting the people who are not in it: a room is not a
 * deficiency when you are working in it alone with the door open.
 *
 * "N here", not the floor card's "N in", and that is deliberate: the floor looks
 * at rooms you are not in, so "3 in" names the room it is written on; this is
 * read from inside, where "here" is the room.
 *
 * Nobody at all, not even you, means the call has not connected yet, so it says
 * that instead of reporting an occupancy of zero.
 */
export function headcountWords(count: number, isOwnOffice: boolean, preview?: "loading" | "unavailable" | "private" | "ready"): string {
  if (preview === "loading") return "Loading who’s here…";
  if (preview === "unavailable") return "Couldn’t load who’s here";
  if (preview === "private") return "Who’s here is private";
  if (count === 0) return preview ? "No one is in this room yet" : "connecting…";
  if (count === 1 && !preview) return isOwnOffice ? "yours" : "just you here";
  return `${count} here`;
}
