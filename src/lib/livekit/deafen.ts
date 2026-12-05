/**
 * Deafening, as the rest of the room sees it.
 *
 * Deafening is local by nature — this tab stops playing everyone else — so
 * nothing about it reaches the room on its own. Like a raised hand it is
 * therefore carried as a LiveKit participant attribute: it belongs to the
 * call, leaves with the connection, and reaches everyone at once over
 * LiveKit's own signalling. The server writes it for the same reason it
 * writes the hand: a token allowed to write its own attributes could also
 * write its own name. See `src/actions/deafen.ts`.
 */

/** The participant attribute holding "1" while its owner is deafened. */
export const DEAFEN_ATTRIBUTE = "deafened";

type Attributes = Readonly<Record<string, string>> | undefined;

/** Whether these attributes say their owner is deafened. Only "1" counts. */
export function isDeafened(attributes: Attributes): boolean {
  return attributes?.[DEAFEN_ATTRIBUTE] === "1";
}

/** The attribute change for a deafen toggle. An empty string removes the key. */
export function deafenAttribute(deafened: boolean): Record<string, string> {
  return { [DEAFEN_ATTRIBUTE]: deafened ? "1" : "" };
}

/** The identities of everyone deafened, out of anything with attributes. */
export function deafenedIdentities<T extends { identity: string; attributes?: Attributes }>(
  people: readonly T[]
): ReadonlySet<string> {
  return new Set(people.filter((person) => isDeafened(person.attributes)).map((person) => person.identity));
}
