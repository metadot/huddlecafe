"use client";

import { useWorkspaceState } from "@/components/workspace/workspace-state-store";
import { WorkspaceStateNotice } from "@/components/workspace/workspace-state-notice";
import { FirstTeamHelp } from "@/components/workspace/onboarding-provider";

import { useRoomPath } from "./extensions/use-room-path";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type Office } from "@/actions/offices";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { usePresence } from "@/components/presence/presence-provider";
import { useChatPanel } from "@/components/chat/chat-panel";
import { useRoomOccupancy } from "./use-room-participants";
import { useOfficeDoors } from "./use-office-doors";
import { OfficeRadioIndicator } from "./radio-indicator";
import { useKnock } from "./use-knock";
import { DoorControl } from "./door-control";
import { CreateOfficeDialog } from "./create-office-dialog";
import { AnimatePresence, motion } from "motion/react";
import { itemVariants, listVariants } from "@/lib/motion";
import { getOfficeRoomName } from "@/lib/livekit";
import { isHandRaised } from "@/lib/livekit/hands";
import { ArrowRight, DoorOpen, Hand, MessageCircle, Mic, Plus, MonitorUp, Users } from "lucide-react";
import { DOOR_LOOK, DoorGlyph } from "./door-glyph";
import { officeTitle } from "@/lib/place-words";
import { PRESENCE_LABEL } from "@/lib/presence";
import { canSeeOccupants } from "@/lib/doors";
import { cn } from "@/lib/utils";

interface RoomDirectoryProps {
  workspaceId: string;
  workspaceSlug: string;
  workspaceName: string;
  offices: Office[];
  /** The owner or an admin, who can create rooms. */
  canManage: boolean;
  currentUserId: string;
}

/** "Ana is online.", "Ana and Sam are online.", "Ana, Sam and 3 others are online." Empty for nobody. */
function onlineLine(names: string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is online. `;
  if (names.length === 2) return `${names[0]} and ${names[1]} are online. `;
  const others = names.length - 2;
  return `${names[0]}, ${names[1]} and ${others} ${others === 1 ? "other" : "others"} are online. `;
}

type Participant = ReturnType<typeof useRoomOccupancy>["people"][string][number];

/**
 * The workspace landing: the floor. Everyone's own office first, then the
 * shared rooms, each showing who is in it.
 *
 * Only two things earn a coloured edge: your own office, and a door that is
 * closed to you. Everything else stays quiet, because in a house where most
 * doors are open, "open" is the default and should not shout.
 */
export function RoomDirectory({
  workspaceId,
  workspaceSlug,
  workspaceName,
  offices,
  canManage,
  currentUserId,
}: RoomDirectoryProps) {
  const { people: participantsByRoom, headcounts, admitted, visibility = {}, staleRooms } = useRoomOccupancy(offices);
  const presence = usePresence();
  const liveDoors = useOfficeDoors(workspaceId);
  const roomsClosed = useWorkspaceState(workspaceId)?.status === "closed";
  // The server render is the starting point; polled doors win once they arrive.
  const withLiveDoor = (office: Office): Office => ({ ...office, doorState: liveDoors[office.id]?.doorState ?? office.doorState });
  const peopleIn = (office: Office) => participantsByRoom[getOfficeRoomName(office.id)] ?? [];
  const headcountIn = (office: Office): number | null => headcounts[getOfficeRoomName(office.id)] ?? null;
  // The poll's visibility follows settings changes in other tabs.
  const hiddenFrom = (office: Office) => !canSeeOccupants({ ...withLiveDoor(office), occupancyVisibility: visibility[getOfficeRoomName(office.id)] ?? office.occupancyVisibility }, currentUserId, {
    isInside: peopleIn(office).some((person) => person.identity === currentUserId),
    hasAdmission: admitted.has(getOfficeRoomName(office.id)),
  });
  const around = offices.reduce(
    (count, office) => count + (hiddenFrom(office) ? headcountIn(office) ?? 0 : peopleIn(office).length),
    0
  );
  // A hidden room whose count has not come back yet may still hold someone.
  const hasHiddenRoom = offices.some((office) => hiddenFrom(office) && headcountIn(office) === null);
  const presenceOnlyIn = (office: Office) => (visibility[getOfficeRoomName(office.id)] ?? office.occupancyVisibility) === "presence" && hiddenFrom(office);
  const hasPresenceOnly = offices.some(presenceOnlyIn);

  // Who could be asked in, for a floor with nobody in a room: presence, which
  // everyone here can already see, and never a word about any room.
  const online = presence.loaded
    ? offices.filter((office) => office.ownerId !== null && office.ownerId !== currentUserId && presence.statusOf(office.ownerId) === "online")
      .map((office) => office.ownerName ?? office.name)
    : [];

  // Your own office leads, then everyone else's in their stored order.
  const personal = offices
    .filter((office) => office.ownerId !== null)
    .sort((a, b) => Number(b.ownerId === currentUserId) - Number(a.ownerId === currentUserId));
  const shared = offices.filter((office) => office.ownerId === null);

  return (
    <div data-room-directory className="w-full max-w-5xl px-5 py-7 sm:px-6">
      <header className="mb-8 flex items-end justify-between gap-4">
        <div>
          <p className="annot annot-caps text-ink-3">{workspaceName}</p>
          <h1 className="mt-1.5 text-xl font-semibold tracking-[-0.02em] text-ink">
            {hasPresenceOnly ? "Choose a room" : around > 0 || hasHiddenRoom ? "Drop into a room" : "Nobody is in a room yet"}
          </h1>
          <p className="mt-1.5 max-w-prose text-[14px] leading-6 text-ink-2">
            {hasPresenceOnly
              ? "Walk into an open door, or knock where it asks."
              : around > 0
              ? `${around} ${around === 1 ? "person is" : "people are"} around. Walk into an open door, or knock where it asks.`
              : hasHiddenRoom
                ? "Some rooms show only their occupancy. Walk into an open door, or knock where it asks."
                : `${onlineLine(online)}Walk into a room and anyone who drops in later lands in audio with you.`}
          </p>
        </div>
        {around > 0 && !hasPresenceOnly ? (
          <p className="annot annot-caps shrink-0 text-ink-3">{around} around</p>
        ) : null}
      </header>
      <WorkspaceStateNotice workspaceId={workspaceId} />
      <FirstTeamHelp />
      {staleRooms?.size ? <p role="status" className="mb-4 text-sm text-ink-3">Room activity couldn’t refresh. Showing the last available update.</p> : null}

      {offices.length === 0 ? (
        <div className="rounded-panel border border-dashed border-line bg-surface/60 px-6 py-10 text-center">
          <DoorOpen aria-hidden className="mx-auto h-6 w-6 text-ink-3" />
          <p className="mt-3 text-[14px] font-medium text-ink-2">No rooms yet</p>
          <p className="mt-1 text-[13px] text-ink-3">
            {canManage ? "Create the first one and give it a name people recognise." : "An owner or admin needs to create one."}
          </p>
          {canManage ? (
            <CreateOfficeDialog workspaceId={workspaceId}>
              <button className="mt-4 inline-flex h-9 items-center gap-2 rounded-row bg-accent px-3 text-[13px] font-medium text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text">
                <Plus aria-hidden className="h-4 w-4" />
                Create a room
              </button>
            </CreateOfficeDialog>
          ) : null}
        </div>
      ) : (
        <div className="space-y-8">
          {personal.length > 0 ? (
            <section aria-labelledby="offices-heading">
              {/* Named for the heading outline; the cards themselves say whose. */}
              <div className="mb-3 flex items-baseline justify-between gap-4">
                <h2 id="offices-heading" className="annot annot-caps text-ink-3">
                  Offices
                </h2>
                <span className="annot annot-caps text-ink-3">
                  {personal.length} {personal.length === 1 ? "room" : "rooms"}
                  {personal.some((office) => office.ownerId === currentUserId) ? " · 1 yours" : ""}
                </span>
              </div>
              <motion.ul variants={listVariants} initial="hidden" animate="visible" className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))]">
                {personal.map((office, index) => (
                  <OfficeCard
                    key={office.id}
                    index={index}
                    office={withLiveDoor(office)}
                    radioOn={liveDoors[office.id]?.radioOn}
                    people={peopleIn(office)}
                    occupantsHidden={hiddenFrom(office)}
                    hiddenCount={headcountIn(office)}
                    presenceOnly={presenceOnlyIn(office)}
                    workspaceSlug={workspaceSlug}
                    roomsClosed={roomsClosed}
                    isMine={office.ownerId === currentUserId}
                  />
                ))}
              </motion.ul>
            </section>
          ) : null}

          {shared.length > 0 ? (
            <section aria-labelledby="shared-rooms-heading">
              <div className="mb-3 flex items-baseline justify-between gap-4">
                <h2 id="shared-rooms-heading" className="annot annot-caps text-ink-3">
                  Shared rooms
                </h2>
                <span className="annot annot-caps text-ink-3">
                  {shared.length} {shared.length === 1 ? "room" : "rooms"}
                </span>
              </div>
              <motion.ul variants={listVariants} initial="hidden" animate="visible" className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))]">
                {shared.map((office, index) => (
                  <OfficeCard
                    key={office.id}
                    index={index}
                    office={office}
                    radioOn={liveDoors[office.id]?.radioOn}
                    people={peopleIn(office)}
                    occupantsHidden={hiddenFrom(office)}
                    hiddenCount={headcountIn(office)}
                    presenceOnly={presenceOnlyIn(office)}
                    workspaceSlug={workspaceSlug}
                    roomsClosed={roomsClosed}
                    isMine={false}
                  />
                ))}
              </motion.ul>
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}


type HiddenRoomState = "unknown" | "occupied" | "empty";

/** A restricted room: not polled yet, occupied, or empty. */
function hiddenRoomState(count: number | null): HiddenRoomState {
  if (count === null) return "unknown";
  return count > 0 ? "occupied" : "empty";
}

/** The card's annotation and body for each state, kept side by side so they cannot disagree. */
const HIDDEN_ROOM_COPY: Record<HiddenRoomState, { annotation: (count: number) => string; body: (count: number) => string }> = {
  unknown: {
    annotation: () => "number only",
    body: () => "This room shows the number of people inside.",
  },
  occupied: {
    annotation: (count) => `${count} in`,
    body: (count) => `${count} inside. This room shows numbers only.`,
  },
  empty: {
    annotation: () => "empty",
    body: () => "Nobody’s in right now.",
  },
};

function OfficeCard({
  office,
  radioOn,
  people,
  occupantsHidden,
  hiddenCount,
  presenceOnly,
  workspaceSlug,
  isMine,
  roomsClosed,
  index,
}: {
  office: Office;
  radioOn?: boolean;
  index: number;
  people: Participant[];
  /** A restricted view contains no faces. */
  occupantsHidden: boolean;
  /** Number-only occupancy, or null until the poll says. */
  hiddenCount: number | null;
  presenceOnly: boolean;
  workspaceSlug: string;
  isMine: boolean;
  roomsClosed: boolean;
}) {
  const presence = usePresence();
  const chat = useChatPanel();
  const router = useRouter();
  const roomPath = useRoomPath();
  const href = roomPath(workspaceSlug, office.id);
  const { state: knock, knock: knockNow, withdraw } = useKnock(office.id, () => router.push(href));

  const isShared = office.ownerId === null;
  // A person's office is called by their name and the sign on their door; the
  // label below says it is yours.
  const title = officeTitle(office);
  const door = isShared ? null : office.doorState;
  const closedToMe = door === "closed" && !isMine;
  // Visibility controls the face zone independently of the door.
  const visiblePeople = occupantsHidden ? [] : people;
  const empty = visiblePeople.length === 0;
  const ownerStatus = office.ownerId ? presence.statusOf(office.ownerId) : "online";
  // Someone who has stepped away from an empty office recedes rather than
  // advertising a door nobody is behind — knock-first doors included, once
  // the count says nobody is in: a knock there would only wait.
  const hidden = occupantsHidden ? hiddenRoomState(hiddenCount) : null;
  const roomEmpty = hidden ? hidden === "empty" : empty;
  // Only once presence has answered: before that everyone reads Offline.
  const away = !isShared && !isMine && (presenceOnly || roomEmpty) && presence.loaded
    && (ownerStatus === "offline" || ownerStatus === "idle");

  // Only the person whose door it is can answer a knock, whoever else is
  // inside, so this is about them alone and says nothing about the room.
  const nobodyToKnockFor = !isShared && !isMine && presence.loaded && (ownerStatus === "offline" || ownerStatus === "idle");
  const ownerName = office.ownerName ?? office.name;

  // What a click here does. A shut door refuses and an open door walks in,
  // said on hover (and keyboard focus) because they used to look alike
  // until clicked. A knock-first door does not use the whole card: it has
  // an explicit Knock button below, so there is no hint to repeat.
  const enterHint = roomsClosed
    ? { mode: "closed" as const, text: "Rooms closed" }
    : closedToMe
    ? { mode: "closed" as const, text: "Can't enter" }
    : door === "ask" && !isMine
      ? null
      : { mode: "enter" as const, text: "Walk in" };

  // The card's state in the annotation voice, comparable down a row:
  // occupancy first (never for a hidden room), then whose and how the
  // owner stands.
  const annotation = presenceOnly
    ? office.ownerId && presence.loaded ? PRESENCE_LABEL[ownerStatus] : "presence only"
    : hidden
    ? HIDDEN_ROOM_COPY[hidden].annotation(hiddenCount ?? 0)
    : visiblePeople.length > 0 ? `${visiblePeople.length} in` : isMine ? "yours" : isShared || !presence.loaded ? "empty" : away ? "away" : PRESENCE_LABEL[ownerStatus];
  // The footer's rule carries the door's hue beside its words, so the state
  // is never colour alone (DESIGN.md#writing).
  const ruleClass = isMine
    ? "bg-accent"
    : away
      ? "bg-line"
      : door === "open"
        ? "bg-open"
        : door === "ask"
          ? "bg-ask"
          : door === "closed"
            ? "bg-shut"
            : "bg-line";

  const label = isMine
    ? null
    : away
      ? { text: "Away", tone: "text-ink-3" }
      : door
        ? { text: DOOR_LOOK[door].label, tone: DOOR_LOOK[door].tone }
        : null;

  return (
    <motion.li
      variants={itemVariants}
      custom={index}
      /*
       * A room of its own: a surface panel with a hairline all round, standing
       * apart from its neighbours on the canvas. Depth is the surface step
       * (canvas, then surface, then raised under the pointer), never a shadow;
       * the room you are standing in is marked by an inset rule on the wall,
       * which does not move anything.
       */
      className={cn(
        "group relative flex min-h-46 flex-col rounded-panel border border-line bg-surface p-4.5 transition-colors",
        closedToMe ? "cursor-not-allowed" : door === "ask" && !isMine ? "" : "cursor-pointer",
        isMine && "shadow-[inset_2px_0_0_var(--accent)]",
        closedToMe && !away && "shadow-[inset_2px_0_0_var(--shut)]",
        !closedToMe && "has-[[data-primary]:hover]:bg-raised"
      )}
    >
      <div className="flex items-center justify-between gap-2">
        {!isShared && office.ownerId ? (
          // The owner's face as a nameplate: it says whose room this is and
          // nothing more — no presence dot, and small beside the title, so it
          // never reads as someone in the room. That reading belongs to the
          // faces in the room zone below, and to them alone.
          <PresenceAvatar
            size="sm"
            name={office.ownerName ?? office.name}
            seed={office.ownerId}
            avatarUrl={office.ownerAvatarUrl}
            ring="ring-surface"
            className={away ? "opacity-45" : undefined}
          />
        ) : null}
        <h3 className={cn("min-w-0 flex-1 truncate text-sm font-semibold tracking-[-0.01em]", away ? "text-ink-3" : "text-ink")}>
          {title}
        </h3>
        <OfficeRadioIndicator officeId={office.id} radioOn={radioOn} />
        <span
          data-annot={annotation}
          className={cn("annot annot-caps shrink-0", isMine ? "font-semibold text-accent-text" : "text-ink-3")}
        >
          {annotation}
        </span>
      </div>
      {isShared && office.description ? (
        <p className="mt-0.5 line-clamp-1 text-xs text-ink-3">{office.description}</p>
      ) : null}

      <div className="mt-3 mb-3 flex min-h-16 items-start gap-2">
        {occupantsHidden ? (
          <div className="flex items-start gap-2.5">
            <span aria-hidden className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xs border border-dashed border-line">
              <Users className="h-6 w-6 text-ink-3" />
            </span>
            <p className="max-w-[16rem] text-[12px] leading-5 text-ink-3">
              {presenceOnly ? office.ownerId ? presence.loaded ? `${office.ownerName ?? office.name} is ${PRESENCE_LABEL[ownerStatus]}.` : "Checking their presence…" : "This room hides its occupants." : HIDDEN_ROOM_COPY[hidden ?? "unknown"].body(hiddenCount ?? 0)}
            </p>
          </div>
        ) : visiblePeople.length > 0 ? (
          <>
            {/*
              Beside each other, never stacked: an overlapped face covers the
              previous face's presence dot, which sits in exactly the corner
              the next tile lands on. More than two faces step down a size so
              four still fit the card.
            */}
            <span className="flex gap-2">
              <AnimatePresence initial={false}>
              {visiblePeople.slice(0, 4).map((person) => (
                <motion.span key={person.identity} initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.8 }} transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }} className="inline-flex">
                <PresenceAvatar
                  size={visiblePeople.length > 2 ? "lg" : "xl"}
                  name={person.name}
                  seed={person.identity}
                  avatarUrl={person.avatarUrl}
                  status={presence.statusOf(person.identity)}
                  ring="ring-surface"
                />
                </motion.span>
              ))}
              </AnimatePresence>
            </span>
            {visiblePeople.length > 4 ? <span className="text-[12px] text-ink-3">+{visiblePeople.length - 4}</span> : null}
          </>
        ) : (
          // Empty, and drawn that way: the outline of where a face would sit,
          // so the room reads as deliberately empty rather than unfinished.
          // The owner's nameplate above has already said whose it is.
          <span aria-hidden className="block h-14 w-14 rounded-xs border border-dashed border-line" />
        )}
      </div>

      {!roomsClosed && door === "ask" && !isMine && knock.phase !== "waiting" ? (
        <div className="relative z-10 mt-2 mb-3">
          <div className="flex flex-wrap gap-2">
          {nobodyToKnockFor && office.ownerId ? (
            <button
              type="button"
              data-message-instead
              onClick={() => void chat.openDM(office.ownerId!)}
              className="inline-flex h-9 items-center gap-2 rounded-row bg-accent px-3.5 text-[13px] font-medium text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
            >
              <MessageCircle aria-hidden className="h-4 w-4" />
              {`Message ${ownerName}`}
            </button>
          ) : null}
          <button
            type="button"
            data-knock
            disabled={knock.phase === "knocking"}
            onClick={() => void knockNow()}
            aria-label={`Knock to enter ${title}`}
            className={cn(
              "inline-flex h-9 items-center gap-2 rounded-row px-3.5 text-[13px] font-medium transition-colors disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text",
              nobodyToKnockFor ? "border border-line text-ink-2 hover:bg-raised hover:text-ink" : "bg-accent text-accent-ink hover:bg-accent-hover"
            )}
          >
            <DoorGlyph door="ask" className={cn("[&>svg]:h-4 [&>svg]:w-4", nobodyToKnockFor ? "text-ink-2" : "text-accent-ink")} />
            {knock.phase === "knocking" ? "Knocking…" : nobodyToKnockFor ? "Knock anyway" : "Knock to enter"}
          </button>
          </div>
          <p className="mt-2 text-[12px] leading-5 text-ink-3">
            {nobodyToKnockFor ? `${ownerName} is away. A message may reach them sooner.` : "They’ll hear your knock. No answer, it lapses."}
          </p>
        </div>
      ) : null}

      {knock.phase === "waiting" ? (
        <div
          role="status"
          aria-live="polite"
          className="relative z-10 mt-2 mb-3 rounded-row border border-ask/60 bg-raised px-3 py-2.5"
        >
          <p className="flex items-center gap-2 text-[13px] font-semibold text-ink">
            <span aria-hidden className="h-2 w-2 shrink-0 animate-pulse rounded-xs bg-ask" />
            You knocked — waiting to be let in
          </p>
          <p className="mt-1 text-[12px] leading-5 text-ink-2">
            {office.ownerName ? `${office.ownerName} has` : "They have"} up to 10 minutes to answer. Stay here — you&rsquo;ll be taken in when they say yes.
          </p>
          <button
            type="button"
            onClick={() => void withdraw()}
            className="mt-2 inline-flex h-7 items-center rounded-row border border-line bg-surface px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          >
            Take it back
          </button>
        </div>
      ) : knock.phase === "declined" ? (
        <p role="status" className="relative z-10 mt-2 mb-3 rounded-row border border-shut/50 bg-raised px-3 py-2.5 text-[13px] font-medium text-ink">
          Not right now. Try again later, or send them a message.
        </p>
      ) : knock.phase === "lapsed" ? (
        <p role="status" className="relative z-10 mt-2 mb-3 rounded-row border border-line bg-raised px-3 py-2.5 text-[13px] font-medium text-ink">
          No answer. They may be away — try again later, or send them a message.
        </p>
      ) : knock.phase === "error" ? (
        <p role="alert" className="relative z-10 mt-2 mb-3 rounded-row border border-shut/50 bg-raised px-3 py-2.5 text-[13px] font-medium text-shut">
          {knock.message}
        </p>
      ) : null}

      {isMine ? (
        <div className="relative z-10 mt-3 mb-3 flex flex-wrap items-center gap-2">
          <DoorControl officeId={office.id} doorState={office.doorState} />
        </div>
      ) : null}

      <div className="mt-auto flex items-center gap-2 border-t border-line pt-2.5">
        <span data-door-rule={ruleClass} aria-hidden className={cn("h-3 w-0.5 shrink-0", ruleClass)} />
        {/* Your own door is on the switch above, so its state is not repeated here. */}
        {door && !isMine ? (
          <DoorGlyph door={door} muted={away} className="[&>svg]:h-6 [&>svg]:w-6" />
        ) : null}
        {label ? <span className={cn("annot", label.tone)}>{label.text}</span> : null}
        {/*
          No occupancy here. A shared room used to say it twice on one card: the
          annotation top-right already reads "3 in", or "empty", and this footer
          repeated it as "3 in room" / "nobody here" — the same fact in two
          different phrasings a few centimetres apart. The annotation is the one
          that every card carries, shared or personal, so it keeps the job.
        */}
        <span className="ml-auto flex items-center gap-2 text-ink-3">
          {enterHint ? (
            <span
              data-enter-hint={enterHint.mode}
              aria-hidden
              className={cn(
                "flex items-center gap-1 text-[11px] font-medium opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100",
                enterHint.mode === "closed" ? "text-ink-3" : "text-ink-2"
              )}
            >
              {enterHint.text}
              {enterHint.mode !== "closed" ? <ArrowRight aria-hidden className="h-3.5 w-3.5" /> : null}
            </span>
          ) : null}
          {visiblePeople.some((person) => isHandRaised(person.handRaisedAt)) ? (
            <Hand aria-label="Someone has a hand up" className="size-4 text-ask" />
          ) : null}
          {visiblePeople.some((person) => person.isScreenSharing) ? (
            <MonitorUp aria-label="Someone is sharing a screen" className="h-4 w-4 text-open" />
          ) : null}
          {visiblePeople.some((person) => person.isMicOn) ? (
            <Mic aria-label="Someone has their mic on" className="h-4 w-4 text-open" />
          ) : null}
        </span>
      </div>

      {/* Walk-in rooms are one big target; a knock-first room is not — its
          explicit Knock button above is the action, so the card itself
          never knocks by accident. */}
      {roomsClosed || closedToMe || (door === "ask" && !isMine) ? null : (
        <Link
          href={href}
          data-primary
          aria-label={isMine ? "Go into your own room" : `Go into ${title}`}
          className="absolute inset-0 rounded-panel focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
        />
      )}
    </motion.li>
  );
}
