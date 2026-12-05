import Link from "next/link";
import { useKnock } from "./use-knock";
import { DoorGlyph } from "./door-glyph";
import { useRoomOccupancy } from "./use-room-participants";
import { usePresence } from "@/components/presence/presence-provider";
import { getOfficeRoomName } from "@/lib/livekit";
import { PRESENCE_LABEL } from "@/lib/presence";
import type { VisiblePresence } from "@/lib/presence";

/** Empty rooms show whether the tenant is around to hear a knock.
 * Null means the room or tenant's presence has not been polled yet.
 */
function occupancyMessage(inside: number | null, owner: { name: string; status: VisiblePresence } | null): string | null {
  if (inside === null) return null;
  if (inside > 0) return `${inside} ${inside === 1 ? "person is" : "people are"} inside.`;
  if (!owner) return "Nobody’s inside right now.";
  if (owner.status === "offline" || owner.status === "idle") {
    return `Nobody’s inside right now, and ${owner.name} is away — a message may reach them sooner.`;
  }
  return `Nobody’s inside right now, but ${owner.name} is around and can let you in.`;
}

// No "use client": this is only rendered from OfficeRoom, which already is a
// client component, so it is not a boundary and may take a callback prop.

/**
 * Shown in place of the call when you arrive at an ask-first door you have
 * not been let through, for instance from a link or the room list rather than
 * the floor. Knocking here is the same knock as on the floor, and once the
 * tenant accepts, `onAdmitted` retries the join.
 */
export function KnockAtDoor({
  officeId,
  officeName,
  ownerId = null,
  ownerName = null,
  onAdmitted,
}: {
  officeId: string;
  officeName: string;
  /** The tenant, so the page can say whether they are around to hear a knock. */
  ownerId?: string | null;
  ownerName?: string | null;
  onAdmitted: () => void;
}) {
  const { state, knock, withdraw } = useKnock(officeId, onAdmitted);
  const { people, headcounts, visibility = {} } = useRoomOccupancy([{ id: officeId }]);
  const roomName = getOfficeRoomName(officeId);
  // A visible list, number-only count, or presence-only setting comes from
  // the same server answer. Nothing is claimed before the first poll.
  const inside = headcounts[roomName] ?? (roomName in people ? people[roomName].length : null);
  const presence = usePresence();
  // Before the first presence poll everyone reads offline; that is not "away".
  const owner = ownerId && presence.loaded ? { name: ownerName ?? "They", status: presence.statusOf(ownerId) } : null;
  const presenceOnly = visibility[roomName] === "presence";
  const message = presenceOnly ? owner ? `${owner.name} is ${PRESENCE_LABEL[owner.status]}.` : null : occupancyMessage(inside, owner);

  return (
    <div className="flex h-full items-center justify-center bg-canvas px-6">
      <div className="max-w-sm text-center">
        <DoorGlyph door="ask" className="mb-3 justify-center [&>svg]:h-8 [&>svg]:w-8" />
        <p className="mb-1 font-medium text-ink">{officeName} asks people to knock first</p>
        <p className="mb-3 text-sm leading-6 text-ink-2">
          They&rsquo;ll hear a knock and let you in if they are free. An unanswered knock just lapses, so silence is not a no.
        </p>
        {!presenceOnly && people[roomName]?.length > 0 ? (
          <p className="mb-3 text-sm text-ink-2">Inside: {people[roomName].map(person => person.name).join(", ")}</p>
        ) : null}
        {message ? (
          <p data-occupancy className="mb-5 text-sm font-medium text-ink">
            {message}
          </p>
        ) : (
          <div className="mb-2" />
        )}

        {state.phase === "waiting" ? (
          <div role="status" aria-live="polite" className="rounded-panel border border-ask/60 bg-raised px-4 py-3 text-left">
            <p className="flex items-center gap-2 text-sm font-semibold text-ink">
              <span aria-hidden className="h-2 w-2 shrink-0 animate-pulse rounded-xs bg-ask" />
              You knocked — waiting to be let in
            </p>
            <p className="mt-1 text-[13px] leading-5 text-ink-2">
              They have up to 10 minutes to answer. Stay here — you&rsquo;ll be taken in when they say yes.
            </p>
            <button
              type="button"
              onClick={() => void withdraw()}
              className="mt-3 inline-flex h-8 items-center rounded-row border border-line bg-surface px-3 text-[13px] font-medium text-ink-2 transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
            >
              Take it back
            </button>
          </div>
        ) : (
          <button
            type="button"
            data-knock
            onClick={() => void knock()}
            disabled={state.phase === "knocking"}
            className="inline-flex h-10 items-center gap-2 rounded-row bg-accent px-5 text-sm font-medium text-accent-ink transition-colors hover:bg-accent-hover disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          >
            <DoorGlyph door="ask" className="text-accent-ink [&>svg]:h-4 [&>svg]:w-4" />
            {state.phase === "knocking" ? "Knocking…" : "Knock to enter"}
          </button>
        )}

        {state.phase === "declined" ? (
          <p role="status" className="mt-4 rounded-row border border-shut/50 bg-raised px-3 py-2.5 text-sm font-medium text-ink">Not right now. Try again later.</p>
        ) : null}
        {state.phase === "lapsed" ? (
          <p role="status" className="mt-4 rounded-row border border-line bg-raised px-3 py-2.5 text-sm font-medium text-ink">No answer. They may be away — try again later, or send them a message.</p>
        ) : null}
        {state.phase === "error" ? (
          <p role="alert" className="mt-4 rounded-row border border-shut/50 bg-raised px-3 py-2.5 text-sm font-medium text-shut">
            {state.message}
          </p>
        ) : null}

        <p className="mt-6">
          <Link href="/" className="text-[13px] text-ink-3 hover:text-ink-2">
            Back to your workspaces
          </Link>
        </p>
      </div>
    </div>
  );
}
