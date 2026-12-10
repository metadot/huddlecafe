/**
 * Raised hands.
 *
 * A hand belongs to the call, not to the workspace, so it lives in a LiveKit
 * participant attribute rather than in the database: it goes away with the
 * connection (nobody can leave a hand up by closing their laptop), it reaches
 * everyone in the room at once over LiveKit's own signalling instead of a
 * poll, and the occupancy poll already has `ParticipantInfo.attributes` in
 * hand, so the room list gets it for nothing.
 *
 * What is stored is the moment the hand went up, not a flag, and the server
 * stamps it. That is what makes the two-minute limit honest: every viewer
 * works it out from the same number, so a throttled background timer or a tab
 * that stopped running cannot keep a hand up for other people. The raiser's
 * own timer only lowers it tidily and redraws the button.
 *
 * The server writes the attribute for a second reason too: a token allowed to
 * write its own attributes could also write its own name, so a member could
 * appear under a colleague's. See `src/actions/hands.ts`.
 */

/** How long a raised hand stands before it lowers itself. */
export const HAND_RAISE_MS = 2 * 60 * 1000;

/** The participant attribute holding the moment the hand went up. */
export const HAND_ATTRIBUTE = "handRaisedAt";

type Attributes = Readonly<Record<string, string>> | undefined;

/**
 * When this participant raised their hand, or null when it is down, expired,
 * or the value is not a time we wrote. Attributes are strings, and an older
 * build or a future one may put something else there, so anything unexpected
 * reads as "no hand".
 */
export function raisedAtFrom(attributes: Attributes, now = Date.now()): number | null {
  const raw = attributes?.[HAND_ATTRIBUTE];
  if (!raw) return null;
  const raisedAt = Number(raw);
  if (!Number.isFinite(raisedAt) || raisedAt <= 0) return null;
  return isHandRaised(raisedAt, now) ? raisedAt : null;
}

/**
 * Whether a hand raised at `raisedAt` is still up.
 *
 * The stamp comes from the server (`src/actions/hands.ts`), so a hand lasts
 * the two minutes it claims to however wrong any one laptop's clock is. A
 * reader whose own clock is off reads it slightly short or slightly long, and
 * only for themselves; a stamp that has not arrived yet by their clock still
 * reads as up, rather than as nothing.
 */
export function isHandRaised(raisedAt: number | null | undefined, now = Date.now()): boolean {
  return raisedAt != null && now - raisedAt < HAND_RAISE_MS;
}

/** How long until this hand lowers itself, floored at zero. */
export function handExpiresIn(raisedAt: number, now = Date.now()): number {
  return Math.max(0, raisedAt + HAND_RAISE_MS - now);
}

/**
 * Whether turning your microphone on should take your hand down. A raised
 * hand asks for the floor, and unmuting is taking it, so the hand has done its
 * job. Only an unmute you asked for counts: the microphone coming back after a
 * reconnect is not you speaking up, and an unmute that failed leaves it up.
 */
export function lowersHandOnUnmute(
  change: { askedToUnmute: boolean; micOn: boolean; handRaisedAt: number | null },
  now = Date.now()
): boolean {
  return change.askedToUnmute && change.micOn && isHandRaised(change.handRaisedAt, now);
}

/**
 * Whether the person asked to unmute, for `lowersHandOnUnmute`. The intent
 * follows the request, not the microphone: a second click that cancels a
 * pending unmute, or an unmute that failed, leaves nothing behind for a later
 * mic-on (a reconnect, say) to spend.
 */
export function createUnmuteIntent(): {
  /** The controls asked for this microphone state (the media sync's `wantsOn`). */
  requested(wantsOn: boolean): void;
  /**
   * A microphone change failed. `stillWanted` is the media sync's `wantsOn`
   * afterwards: false when the failed change was the latest request, true when
   * a newer unmute superseded it and is still on its way.
   */
  failed(stillWanted: boolean): void;
  /** The microphone came on: should the hand come down? Spends the intent. */
  micTurnedOn(handRaisedAt: number | null, now?: number): boolean;
} {
  let asked = false;
  return {
    requested(wantsOn) { asked = wantsOn; },
    failed(stillWanted) { asked = asked && stillWanted; },
    micTurnedOn(handRaisedAt, now = Date.now()) {
      const askedToUnmute = asked;
      asked = false;
      return lowersHandOnUnmute({ askedToUnmute, micOn: true, handRaisedAt }, now);
    },
  };
}

/**
 * The attribute change that raises or lowers a hand. An empty string removes
 * the key, which is how LiveKit deletes one.
 */
export function handAttribute(raisedAt: number | null): Record<string, string> {
  return { [HAND_ATTRIBUTE]: raisedAt === null ? "" : String(raisedAt) };
}

/**
 * Who has a hand up, first to raise first, out of anything with an identity
 * and attributes. Used for both the in-room list and the server's poll.
 */
export function raisedHands<T extends { attributes?: Attributes }>(
  people: readonly T[],
  now = Date.now()
): Array<{ person: T; raisedAt: number }> {
  return people
    .flatMap((person) => {
      const raisedAt = raisedAtFrom(person.attributes, now);
      return raisedAt === null ? [] : [{ person, raisedAt }];
    })
    .sort((a, b) => a.raisedAt - b.raisedAt);
}

/**
 * When the first of these raised hands lapses, or null when there are none.
 *
 * The moment itself, never how long is left: a caller that remembered a
 * remaining time would wait it out all over again when the hand it was
 * measured for goes away — someone lowering a hand, or leaving the room,
 * changes which hand is soonest without moving any clock.
 */
export function firstToLapse(raised: Iterable<{ raisedAt: number }>): number | null {
  let soonest: number | null = null;
  for (const hand of raised) {
    const expiresAt = hand.raisedAt + HAND_RAISE_MS;
    if (soonest === null || expiresAt < soonest) soonest = expiresAt;
  }
  return soonest;
}

/**
 * The same, for people as the occupancy poll reports them: when the first
 * hand that is still up lapses. Asked again after one lapses it names the
 * next, which is what keeps a second hand from standing past its time.
 */
export function nextHandExpiry(
  people: Iterable<{ handRaisedAt?: number | null }>,
  now = Date.now()
): number | null {
  return firstToLapse(
    [...people].flatMap((person) =>
      isHandRaised(person.handRaisedAt, now) ? [{ raisedAt: person.handRaisedAt! }] : []
    )
  );
}

/** "Sam raised a hand", "Sam and Alex have hands up", "3 hands up". */
export function handsMessage(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  if (names.length === 1) return `${names[0]} raised a hand`;
  if (names.length === 2) return `${names[0]} and ${names[1]} have hands up`;
  return `${names.length} hands up`;
}
