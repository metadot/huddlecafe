"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  RoomAudioRenderer,
  RoomContext,
  useConnectionState,
  useLocalParticipant,
  useRoomContext,
} from "@livekit/components-react";
import {
  ConnectionState,
  createLocalAudioTrack,
  DisconnectReason,
  ParticipantEvent,
  LocalAudioTrack,
  Room,
  RoomEvent,
  Track,
} from "livekit-client";
import type { DataPacket_Kind, RemoteParticipant, TrackPublication } from "livekit-client";
import {
  getLiveKitToken,
  getOfficeRoomName,
  LiveKitTokenError,
  serverSessionMessage,
  type OfficeSessionMessage,
} from "@/lib/livekit";
import { initializeAudio, playSound } from "@/lib/audio/sounds";
import { attachRoomSounds } from "@/lib/audio/room-sounds";
import { useChatPanel } from "@/components/chat/chat-panel";
import { describeMediaError } from "@/lib/voice/media-errors";
import { switchScreen } from "@/lib/voice/switch-screen";
import { MutedTalkAlert } from "./muted-talk-alert";
import { createMediaSync, createMicrophoneSync, type MicrophoneSync } from "@/lib/voice/media-sync";
import { holdsMicrophoneForCall, publishMutedMicrophone } from "@/lib/voice/ios-microphone";
import {
  createNoiseEngine,
  isNoiseSuppressionSupported,
  readNoiseSuppressionPreference,
  type NoiseEngine,
  type NoiseSuppressionStatus,
} from "@/lib/audio/noise-suppression";
import { useVoicePanel } from "./voice-panel-context";
import { useRaisedHand, type RaisedHand } from "./use-raised-hand";
import { createUnmuteIntent } from "@/lib/livekit/hands";
import { useDeafenBroadcast } from "./use-deafened";
import { RadioContext, useRadioRuntime } from "./radio-runtime";
import { MiniCall } from "./mini-call";
import { workspacePath } from "@/lib/slug";
import { refreshWorkspaceState } from "@/components/workspace/workspace-state-store";

/**
 * The call lives here, above every page, because it is not a thing you are
 * looking at: it is a thing you are in.
 *
 * It used to be mounted by the office page, so walking anywhere else — a
 * private conversation, settings, the floor — unmounted LiveKit and dropped
 * the call. The connection now belongs to the app shell and outlives every
 * navigation; the office page is only the view of it, and `MiniCall` is what
 * stands in for that view everywhere else.
 */

export interface CallOffice {
  id: string;
  /** The room's name as it reads now; a personal office takes its tenant's. */
  name: string;
  workspaceId: string;
  workspaceSlug: string;
  workspaceName: string;
}

/**
 * Why this tab is not in the office it asked for. Each one is about a
 * particular office, so the page for another one does not report it.
 */
export type CallRefusalKind =
  | "removed"
  | "denied"
  | "deleted"
  | "closed"
  | "roomsClosed"
  | "suspended"
  | "capacity"
  | "knock"
  | "otherTab"
  | "superseded"
  | "disconnected"
  | "error";
export interface CallRefusal {
  officeId: string;
  kind: CallRefusalKind;
  /** Set for `error` and `disconnected`, which have no fixed copy. */
  message?: string;
  retryAt?: number;
}

interface CallValue {
  /**
   * The office this tab is pointed at: the room whose page it is on, or the
   * one it is trying to get into. Not necessarily the one it is in — a door
   * that says no leaves you where you were.
   */
  office: CallOffice | null;
  /** The office this tab is actually in. */
  joined: CallOffice | null;
  connected: boolean;
  /** A token is being fetched, or the room is still joining. */
  connecting: boolean;
  refusal: CallRefusal | null;
  /** Whether the floor of the office we are in is the page on screen. */
  floorOnScreen: boolean;
  /** Set for a few seconds after an owner or admin moved you to another room. */
  moved: { by: string; name: string } | null;
  /** Set for a few seconds after an instance admin muted or disconnected you. */
  notice: string | null;
  /** A page saying "put me in this room". Idempotent for the room you are in. */
  join: (office: CallOffice) => void;
  /** Try the same office again after a refusal. */
  retry: () => void;
}

const CallContext = createContext<CallValue | null>(null);

export function useCall(): CallValue {
  const value = useContext(CallContext);
  if (!value) throw new Error("Call components require CallProvider");
  return value;
}

/**
 * The raised hands of the call, read once for the whole app.
 *
 * `useRaisedHand` holds what this tab last asked for until LiveKit's broadcast
 * agrees, so two copies of it would disagree for a moment: the control bar
 * would show the hand down while the tile beside it showed it up. One instance
 * lives in the runtime and everything else reads it from here.
 */
interface CallHands {
  raised: boolean;
  raisedAt: number | null;
  toggle: () => void;
  error: string | null;
  hands: RaisedHand[];
}
const NO_HANDS: CallHands = { raised: false, raisedAt: null, toggle: () => {}, error: null, hands: [] };
const CallHandsContext = createContext<CallHands>(NO_HANDS);
export function useCallHands(): CallHands {
  return useContext(CallHandsContext);
}

/**
 * Tokens are cached per room so a Strict Mode or Fast Refresh remount does not
 * fetch a second one: joining again with a fresh token while still connected
 * is what LiveKit answers with a DUPLICATE_IDENTITY kick of our own session.
 *
 * A token is cleared the moment this tab stops wanting that office. Doors are
 * checked when a token is issued, so one kept for a room we walked out of
 * would let us back in past a door its tenant has since closed.
 */
const tokenCache = new Map<string, { token: string; at: number }>();
const TOKEN_CACHE_TTL = 30 * 60 * 1000;
const fetchInProgress = new Map<string, Promise<string>>();

function cachedToken(roomName: string): string | null {
  const held = tokenCache.get(roomName);
  if (held && Date.now() - held.at < TOKEN_CACHE_TTL) return held.token;
  tokenCache.delete(roomName);
  return null;
}
function keepToken(roomName: string, token: string): void {
  tokenCache.set(roomName, { token, at: Date.now() });
}
function forgetToken(roomName: string): void {
  tokenCache.delete(roomName);
}
/**
 * Every token this tab holds, dropped at once.
 *
 * A token names its holder: its LiveKit identity is the user id it was issued
 * to. Signing out and signing in again as somebody else is a soft navigation,
 * so without this the next person in this tab would walk into a room the
 * previous one had open, under the previous one's name, with neither their
 * membership nor the door ever checked for them.
 */
function forgetEveryToken(): void {
  tokenEra++;
  tokenCache.clear();
  fetchInProgress.clear();
}
/**
 * Which signed-in tab the cache belongs to. A fetch started before it was
 * emptied carries the era it began in, so a slow answer cannot put the
 * previous person's token back behind the next one.
 */
let tokenEra = 0;

/** How often a tab in a call checks in; well inside half the admission window. */
const IN_CALL_HEARTBEAT_MS = 60 * 1000;
const IN_CALL_FIRST_CHECK_IN_MS = 5 * 1000;
/** An office's page, whatever the workspace (a slug may itself be "office"). */
const OFFICE_PAGE = /^\/workspace\/[^/]+\/office\/[^/]+/;
/** How long "Ada moved you to Focus" stays up. */
const MOVED_NOTICE_MS = 6 * 1000;
/** The same for "Ada muted you", which may land while you are talking. */
const NOTICE_MS = 8 * 1000;
/** How long an admin's disconnect may take to land. The server gives up on it at ten seconds. */
const DISCONNECT_LANDS_MS = 15 * 1000;
/** Where a word about your call is said, over whichever page you are on. */
const NOTICE_CLASS = "fixed left-1/2 top-4 z-50 -translate-x-1/2 rounded-row border border-line bg-surface px-3 py-2 text-[13px] text-ink shadow-pop";

export function CallProvider({ children, liveKitUrl }: { children: ReactNode; liveKitUrl: string }) {
  const pathname = usePathname();
  const router = useRouter();
  const chat = useChatPanel();
  const voice = useVoicePanel();
  const { reportConnectedOffice, reportDisconnectedOffice } = chat;
  const { resetVoice } = voice;

  /**
   * This tab's one connection, made on the first render rather than in an
   * effect, and on the server as well as in the browser.
   *
   * Both of those matter. A Room that arrived a tick later would change the
   * shape of the tree under this provider, and every page in it would remount
   * for nothing. And a client/server branch here would give the two renders
   * different trees, which moves React's `useId` counter along by a different
   * amount on each side: the first thing it broke was every Radix menu in the
   * voice panel, with a hydration mismatch on its generated ids. A Room that
   * is never connected to is inert, and the server's copy is thrown away with
   * the rest of the render.
   */
  const [room] = useState(() => new Room());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Strict Mode and Fast Refresh come straight back, so let go only if
      // this really was the shell going away (signing out), where a live
      // connection would leave the person standing in a room they have left,
      // and a kept token would let the next person in under their name.
      setTimeout(() => {
        if (mounted.current) return;
        // What the queue still means to join is caught by its own `mounted`
        // checks; writing to that ref from here is what the React Compiler
        // refuses, and it would add nothing.
        forgetEveryToken();
        void room.disconnect();
      }, 0);
    };
  }, [room]);

  const [office, setOffice] = useState<CallOffice | null>(null);
  /**
   * The token, the room it opens and the office that room is, kept together
   * so they cannot disagree. The office travels with it because a connection
   * must be adopted by the room it was made for, whatever the tab is looking
   * at by the time the handshake finishes.
   */
  const [ticket, setTicket] = useState<{ roomName: string; token: string; office: CallOffice } | null>(null);
  /**
   * The room this tab is in, which is not always the one it is pointed at:
   * knocking at a closed door next door must not cost you the call you are
   * in, so the two only agree once the new room has let you in.
   */
  const [joined, setJoined] = useState<CallOffice | null>(null);
  /**
   * Bumped each time the call really ends: a Leave, a takeover, a removal or
   * a dropped connection, but not this provider's own disconnect on the way
   * to another room. Noise suppression keeps its engine across a switch and
   * lets go only on this.
   */
  const [callEnds, setCallEnds] = useState(0);
  const [refusal, setRefusal] = useState<CallRefusal | null>(null);
  const retryDeadline = useRef<{ officeId: string; until: number } | null>(null);
  const callStateEpoch = useRef(0);
  /** Bumped by `retry`, so asking again re-runs the fetch for the same office. */
  const [attempt, setAttempt] = useState(0);

  const officeRef = useRef<CallOffice | null>(null);
  useEffect(() => { officeRef.current = office; }, [office]);
  const joinedRef = useRef<CallOffice | null>(null);
  useEffect(() => { joinedRef.current = joined; }, [joined]);
  /**
   * The office whose session the server ended from elsewhere, set before its
   * disconnect lands so that one keeps the superseded state instead of
   * looking like a workspace removal. The id, not a flag: one disconnect can
   * be both a supersede and this provider's own switch, and a bare boolean
   * left over from that would describe the next room it has never seen.
   */
  const supersededOffice = useRef<string | null>(null);
  /** "Ada moved you to Focus", shown for a few seconds once it has happened. */
  const [moved, setMoved] = useState<{ by: string; name: string } | null>(null);
  /** "Ada muted you", an object so that saying it twice restarts its time. */
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  /**
   * The room an instance admin is disconnecting you from, set before the
   * disconnect lands. It counts for a few seconds only: if removing you then
   * failed, a later removal is somebody else's doing.
   */
  const disconnectedBy = useRef<{ officeId: string; by: string; at: number } | null>(null);
  /** A move on its way: said once that room has let you in, never before. */
  const pendingMove = useRef<{ officeId: string; by: string; name: string } | null>(null);
  /**
   * Whether the disconnect about to land is this provider changing rooms
   * rather than the person leaving. One Room serves the whole tab, so walking
   * into another office means putting the old connection down first, and that
   * is a CLIENT_INITIATED disconnect like pressing Leave.
   */
  const switchingRooms = useRef(false);
  /** The office actually joined, which a switch has already moved on from. */
  const joinedOffice = useRef<string | null>(null);
  const pathRef = useRef(pathname);
  useEffect(() => { pathRef.current = pathname; }, [pathname]);

  const floorOnScreen = !!joined && pathname.includes(`/office/${joined.id}`);

  const join = useCallback((next: CallOffice) => {
    const previous = officeRef.current;
    if (previous?.id !== next.id) callStateEpoch.current++;
    if (previous?.id === next.id) {
      // The room we are already pointed at. Only the labels can have changed,
      // and a personal office goes by its tenant's name.
      const merged = previous.name === next.name
        && previous.workspaceName === next.workspaceName
        && previous.workspaceSlug === next.workspaceSlug
        ? previous
        : { ...previous, ...next };
      officeRef.current = merged;
      setOffice(merged);
    } else {
      if (previous) forgetToken(getOfficeRoomName(previous.id));
      // The ticket goes with the attempt that fetched it, not just the token
      // behind it. One left lying around is one that opens a door on the way
      // back without asking it again, and a door is only ever checked when a
      // token is issued.
      setTicket(null);
      setRefusal(null);
      officeRef.current = next;
      setOffice(next);
    }
    // The room we are in goes by the same name as the room we are pointed at
    // when they are the same room.
    setJoined((held) => (held && held.id === next.id ? { ...held, ...next } : held));
  }, []);

  /**
   * Stop trying to get into the office we are pointed at, without forgetting
   * which one it is: a refusal still has to say which room it is about, and
   * Rejoin has to know where to go.
   */
  const stopTrying = useCallback(() => {
    const target = officeRef.current;
    if (target) forgetToken(getOfficeRoomName(target.id));
    setTicket(null);
  }, []);

  /**
   * Stop being in, or trying to get into, the office we have just left.
   *
   * The pointer follows only if it was pointed there. Leaving the room you
   * are in from the mini call, while looking at the page of another office,
   * must leave that page's own attempt alone — it is still waiting on its
   * own answer, and taking its pointer away strands it.
   */
  const leaveOffice = useCallback((leftId: string) => {
    forgetToken(getOfficeRoomName(leftId));
    if (officeRef.current?.id !== leftId) return;
    setTicket(null);
    officeRef.current = null;
    setOffice(null);
  }, []);

  /**
   * Record why the office this tab is pointed at will not have it.
   *
   * There is one refusal, and it belongs to the page on screen: that is the
   * only place one is ever shown. A room nobody is looking at — the call you
   * are still in while a door elsewhere says no, or a handshake that fails
   * long after you walked away — must not write into that slot. Doing so
   * covers the answer the page is waiting for and leaves it with nothing to
   * show but a spinner that never ends.
   */
  const refuseOffice = useCallback((refusedId: string, kind: CallRefusalKind, message?: string, retryAfter?: number) => {
    // A move into a room that then said no did not happen; say nothing of it.
    if (pendingMove.current?.officeId === refusedId) pendingMove.current = null;
    if (officeRef.current?.id !== refusedId) return false;
    // Without a `message` key at all when there is none: only `error` has one,
    // and the rest read their words from NO_ACCESS_COPY.
    const retryAt = kind === "capacity" ? Date.now() + (retryAfter ?? 5) * 1000 : undefined;
    retryDeadline.current = retryAt ? { officeId: refusedId, until: retryAt } : null;
    setRefusal({ officeId: refusedId, kind, ...(message === undefined ? {} : { message }), ...(retryAt ? { retryAt } : {}) });
    return true;
  }, []);

  const retry = useCallback(() => {
    if (!officeRef.current) return;
    if (retryDeadline.current?.officeId === officeRef.current.id && retryDeadline.current.until > Date.now()) return;
    callStateEpoch.current++;
    void refreshWorkspaceState(officeRef.current.workspaceId, { fresh: true });
    retryDeadline.current = null;
    forgetToken(getOfficeRoomName(officeRef.current.id));
    supersededOffice.current = null;
    setRefusal(null);
    setAttempt((value) => value + 1);
  }, []);

  // The token for the office we want to be in. A door is checked when it is
  // issued, so a refusal here is the door answering, not a failure.
  const officeId = office?.id ?? null;
  const roomName = officeId ? getOfficeRoomName(officeId) : null;
  // A connection that is already up needs nothing to open it. Asking anyway
  // can only produce an answer about a door we are already through, and that
  // answer would replace the floor of a call that never ended.
  const alreadyIn = !!officeId && joined?.id === officeId;
  /**
   * An answer this office has already given, which stands until the person
   * does something about it.
   *
   * Without this the refusals that arrive by losing the connection would ask
   * again the moment they landed: being taken over by another tab clears
   * `joined`, which is itself a reason to go and fetch a token. Two tabs
   * would take the call off each other for as long as both were open, and
   * neither "Use this tab" nor "Rejoin" would ever get to be pressed.
   */
  const refusedHere = !!officeId && refusal?.officeId === officeId;
  useEffect(() => {
    if (!officeId || !roomName || alreadyIn || refusedHere) return;

    // Only the office still wanted may take the answer: a slow one for a room
    // we have walked out of must not join us to it, or show its door's
    // refusal over this one.
    let current = true;
    const refuse = (error: unknown) => {
      if (!(error instanceof LiveKitTokenError && (error.status === 403 || (error.status === 503 && error.code === "AT_CAPACITY")))) {
        console.error("Failed to get token:", error);
      }
      if (error instanceof LiveKitTokenError && error.status === 503 && error.code === "AT_CAPACITY") {
        refuseOffice(officeId, "capacity", undefined, error.retryAfter);
      } else if (error instanceof LiveKitTokenError && error.status === 403 && error.code === "ROOMS_CLOSED") {
        refuseOffice(officeId, "roomsClosed");
      } else if (error instanceof LiveKitTokenError && error.status === 403 && error.code === "WORKSPACE_SUSPENDED") {
        refuseOffice(officeId, "suspended");
      } else if (error instanceof LiveKitTokenError && error.status === 403) {
        refuseOffice(officeId, error.reason ?? "denied");
      } else {
        refuseOffice(officeId, "error", "Failed to connect to room");
      }
    };

    // One in hand still opens this door; otherwise ask, sharing a request
    // already in flight so a remount cannot fetch a second token and have
    // LiveKit answer the duplicate with a kick of our own session.
    const held = cachedToken(roomName);
    let inFlight = held !== null ? Promise.resolve(held) : fetchInProgress.get(roomName);
    if (!inFlight) {
      const era = tokenEra;
      const started = getLiveKitToken(roomName);
      fetchInProgress.set(roomName, started);
      inFlight = started;
      void started
        // Kept only while this is still the room we want, and still the tab
        // that asked. A token that lands after we have walked away cannot be
        // forgotten by the walking away, and keeping it would let us back in
        // past a door that has closed since, because a door is only ever
        // checked when a token is issued; one that lands after a sign-out
        // would hand the next person this one's name.
        .then((fetched) => {
          if (era === tokenEra && officeRef.current?.id === officeId) keepToken(roomName, fetched);
        })
        .catch(() => {})
        // Only our own entry: a newer fetch for the same room owns it now.
        .finally(() => { if (fetchInProgress.get(roomName) === started) fetchInProgress.delete(roomName); });
    }

    inFlight
      .then((fetched) => {
        if (!current) return;
        const forOffice = officeRef.current;
        if (forOffice?.id !== officeId) return;
        setTicket({ roomName, token: fetched, office: forOffice });
      })
      .catch((error) => { if (current) refuse(error); });

    return () => { current = false; };
  }, [officeId, roomName, attempt, alreadyIn, refusedHere, refuseOffice]);

  // Connect, or put the connection down. One Room serves the whole tab, so a
  // different room means disconnecting first: `Room.connect` on a connected
  // room returns without doing anything.
  const serverUrl = liveKitUrl;
  const connectedTo = useRef<string | null>(null);
  /** Where this tab is trying to be, read afresh by each step of the queue. */
  const wanted = useRef<{ roomName: string; token: string; office: CallOffice } | null>(null);
  /** The office whose handshake is in flight, for the Connected that follows. */
  const connectingOffice = useRef<CallOffice | null>(null);
  /**
   * One transition at a time.
   *
   * `Room.connect` on a room that is still connected returns without doing
   * anything and without throwing, so a connect that overlaps the disconnect
   * before it silently does nothing at all: the office would sit on
   * "Connecting…" for good, with no refusal to offer a Retry and no effect
   * left to re-run. Queueing means each step starts from a settled connection
   * and acts on the newest intent rather than the one its render saw.
   */
  const queue = useRef<Promise<void>>(Promise.resolve());
  // A ticket for a room we have since walked out of opens nothing.
  const activeTicket = ticket && ticket.roomName === roomName ? ticket : null;
  useEffect(() => {
    wanted.current = activeTicket;
    queue.current = queue.current
      .then(async () => {
        // The newest intent, read once: every change enqueues its own step,
        // so the last one in the queue is the one that settles the matter.
        const target = wanted.current;
        const leaving = connectedTo.current;
        // Only as the first half of a move that can actually happen. A room
        // whose token has not arrived yet, or whose door has turned us away,
        // must not cost us the call we are already in: the server checks a
        // door before it touches LiveKit precisely so that trying one never
        // ends the call you are in, and letting go here would undo that.
        if (leaving && target && leaving !== target.roomName) {
          // Ours, not the person's: it must not read as pressing Leave.
          switchingRooms.current = true;
          try {
            await room.disconnect();
            connectedTo.current = null;
          } catch (error) {
            // This tab is still in the old room as far as anyone can tell, so
            // `connectedTo` stays where it is and the next attempt puts it
            // down again. No disconnect means no Disconnected event to clear
            // the flag, and a stale one would swallow the next real
            // disconnect. Ending the step quietly would draw the new room's
            // floor over a connection that is somewhere else entirely, so the
            // office we were walking into says what happened and offers Retry.
            console.error("Failed to leave the previous room:", error);
            switchingRooms.current = false;
            // On the office this step was walking into, and only if that is
            // still where the tab is pointed: a later one has its own step.
            refuseOffice(target.office.id, "error", "Couldn’t leave the previous room. Please try again.");
            return;
          }
        }
        // Signed out while the room was letting go: there is nobody to join.
        if (!target || !mounted.current || connectedTo.current === target.roomName) return;
        connectedTo.current = target.roomName;
        connectingOffice.current = target.office;
        try {
          await room.connect(serverUrl, target.token);
          if (!mounted.current) {
            // The shell went away while this was in flight, and its cleanup
            // has already run: nothing else will ever put this down.
            connectedTo.current = null;
            void room.disconnect();
          }
        } catch (error) {
          console.error("Failed to join the room:", error);
          connectedTo.current = null;
          connectingOffice.current = null;
          refuseOffice(target.office.id, "error", "Failed to connect to room");
        }
      })
      // One step's failure must not reject the chain: every later join, switch
      // and retry would be skipped, and nothing would ever run again.
      .catch((error) => { console.error("The call could not change rooms:", error); });
  }, [room, activeTicket, serverUrl, refuseOffice]);

  const handleConnected = useCallback(() => {
    // The office this handshake was for, which is the room this tab is now
    // in even if it has since been pointed somewhere else. Adopting it is
    // what makes it visible and leaveable; the queue moves on from it when
    // the next office produces a ticket of its own.
    const target = connectingOffice.current;
    if (!target || getOfficeRoomName(target.id) !== connectedTo.current) return;
    switchingRooms.current = false;
    if (supersededOffice.current === target.id) supersededOffice.current = null;
    joinedOffice.current = target.id;
    callStateEpoch.current++;
    setJoined(target);
    if (pendingMove.current) {
      // Into the room you were moved to; anywhere else, the move is over.
      if (pendingMove.current.officeId === target.id) setMoved({ by: pendingMove.current.by, name: pendingMove.current.name });
      pendingMove.current = null;
    }
    // Whatever this office last refused us over, it just let us in.
    setRefusal((previous) => (previous?.officeId === target.id ? null : previous));
    initializeAudio();
    playSound("join");
  }, []);

  const handleSuperseded = useCallback(() => {
    // Only about the room this tab is actually in.
    const target = joinedRef.current;
    if (!target || getOfficeRoomName(target.id) !== connectedTo.current) return;
    supersededOffice.current = target.id;
    reportDisconnectedOffice(target.id);
    refuseOffice(target.id, "superseded");
  }, [reportDisconnectedOffice, refuseOffice]);

  /**
   * An owner or admin moved you (the server's message; see
   * `moveMemberToOffice`). This tab walks there itself, so the door is
   * checked as for anyone: through the new room's page when an office page
   * is on screen, or straight into the call from anywhere else.
   */
  const handleMoved = useCallback((move: Extract<OfficeSessionMessage, { type: "move" }>) => {
    const current = joinedRef.current;
    // Only about the room this tab is actually in.
    if (!current || getOfficeRoomName(current.id) !== connectedTo.current || current.id === move.officeId) return;
    pendingMove.current = { officeId: move.officeId, by: move.by, name: move.name };
    // Already pointed at that room (it turned you away, say, or a connect
    // failed): neither the page nor `join` would try again, so retry.
    if (officeRef.current?.id === move.officeId) {
      retry();
      return;
    }
    // Any office page holds the call's pointer (a door that turned you away
    // too), and joins once on arrival: go to the new room's page, so the
    // view follows and no page is left waiting on a room it is not in.
    if (OFFICE_PAGE.test(pathRef.current)) {
      router.push(workspacePath(current.workspaceSlug, "office", move.officeId));
    } else {
      join({ ...current, id: move.officeId, name: move.name });
    }
  }, [join, retry, router]);
  useEffect(() => {
    if (!moved) return;
    const timer = window.setTimeout(() => setMoved(null), MOVED_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [moved]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const handleNotice = useCallback((text: string) => setNotice({ text }), []);
  const handleDisconnectedBy = useCallback((by: string) => {
    const target = joinedRef.current;
    if (target) disconnectedBy.current = { officeId: target.id, by, at: Date.now() };
  }, []);

  const handleDisconnected = useCallback((reason?: DisconnectReason) => {
    /**
     * Whether this tab was actually in a room, rather than still on its way
     * into one. It has to be the room we were in, not a flag: pointing at
     * another office resets everything about the attempt to get there, and
     * pressing Leave would then read as a connection that never came up.
     */
    const wasInIt = joinedRef.current !== null;
    setJoined(null);
    // The room that actually went down, and the office it was.
    const leftRoom = connectedTo.current;
    connectedTo.current = null;
    const target = joinedRef.current ?? connectingOffice.current;
    connectingOffice.current = null;
    // Spent here, not in the branch below: one disconnect can be both the
    // supersede's and this provider's own switch, and the switch returns
    // first. Left set, it would answer for the next room instead.
    const supersededHere = !!target && supersededOffice.current === target.id;
    if (supersededHere) supersededOffice.current = null;
    const ending = disconnectedBy.current;
    const endedBy = ending && ending.officeId === target?.id && Date.now() - ending.at < DISCONNECT_LANDS_MS ? ending.by : null;
    disconnectedBy.current = null;
    const left = joinedOffice.current;
    joinedOffice.current = null;
    if (left) reportDisconnectedOffice(left);
    resetVoice();
    // Walking into another office: the connection we just put down was this
    // provider's doing, and the next one is already on its way.
    if (switchingRooms.current) { switchingRooms.current = false; return; }
    // The call ended, so a move still on its way did not happen; unless the
    // tab is still headed there, as when joining it made the server end the
    // old session first.
    if (officeRef.current?.id !== pendingMove.current?.officeId) pendingMove.current = null;
    setCallEnds((count) => count + 1);
    if (!target) return;
    // Not the room that went down, so not its ending to report.
    if (leftRoom && getOfficeRoomName(target.id) !== leftRoom) return;
    // Only the page on screen can be told, and only its own attempt is the
    // one to give up on: a room that dropped out from under a tab looking
    // somewhere else takes nothing with it but itself.
    const refuse = (kind: CallRefusalKind, message?: string) => {
      if (refuseOffice(target.id, kind, message)) stopTrying();
    };
    // The user joined another office elsewhere, so this session was ended.
    // `handleSuperseded` has already said so; just stop trying to get back in.
    if (supersededHere) {
      if (officeRef.current?.id === target.id) stopTrying();
      return;
    }

    if (reason === DisconnectReason.CLIENT_INITIATED && wasInIt) {
      playSound("leave");
      const wasOnFloor = pathRef.current.includes(`/office/${target.id}`);
      const slug = target.workspaceSlug;
      leaveOffice(target.id);
      // Leaving while looking at the room empties the page under you; leaving
      // from the mini call leaves you where you are.
      if (wasOnFloor) router.push(workspacePath(slug));
      return;
    }
    if (reason === DisconnectReason.ROOM_DELETED) { refuse("deleted"); return; }
    if (reason === DisconnectReason.PARTICIPANT_REMOVED && endedBy) {
      // The room's own page says so and waits for Rejoin. On any other page
      // the call was not the thing on screen, so say it over that one.
      const text = `${endedBy} disconnected you from ${target.name}.`;
      setNotice(pathRef.current.includes(`/office/${target.id}`) ? null : { text });
      refuse("disconnected", text);
      return;
    }
    if (reason === DisconnectReason.PARTICIPANT_REMOVED) {
      refuse("removed");
      const era = ++callStateEpoch.current;
      void refreshWorkspaceState(target.workspaceId, { fresh: true }).then((state) => {
        if (callStateEpoch.current !== era || officeRef.current?.id !== target.id) return;
        if (state?.status === "closed") refuseOffice(target.id, "roomsClosed");
        else if (state?.status === "suspended") refuseOffice(target.id, "suspended");
        else if (state?.status === "open") refuseOffice(target.id, "error", "Your call ended. Try joining again.");
      });
      return;
    }
    if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
      // The same user joined this room from another tab or device, which took
      // over their single identity. Offer to take it back.
      refuse("otherTab");
      return;
    }
    // Anything else, including a disconnect that carries no reason at all:
    // this tab is out of a room it still means to be in, and there has to be
    // something to press. Saying nothing leaves the page on "Connecting…"
    // with no Retry, no Leave, and no effect left to re-run.
    if (wasInIt) {
      console.error("Disconnected with reason:", reason);
      refuse("error", "Connection lost. Please try again.");
    } else {
      console.warn("Connection failed with reason:", reason);
      refuse("error", "Failed to connect. Please try again.");
    }
  }, [reportDisconnectedOffice, resetVoice, stopTrying, leaveOffice, refuseOffice, router]);

  /**
   * Tell the chat panel which room this tab is in, and tell it again when
   * that room's title moves.
   *
   * A connection happens once, but a title does not hold still: a tenant can
   * change the sign on their own door from the room toolbar without leaving
   * the call, and the room's chat header reads its name from the panel, not
   * from LiveKit. Reporting only on Connected left that header reading the
   * name the room had when they joined.
   *
   * Keyed on the fields rather than on `joined` itself, because the object is
   * rebuilt whenever the page re-states its labels, and this call forces the
   * office thread's selection and refetches its unread count.
   */
  const joinedId = joined?.id ?? null;
  const joinedName = joined?.name ?? null;
  const joinedWorkspaceId = joined?.workspaceId ?? null;
  useEffect(() => {
    if (!joinedId || joinedName === null || !joinedWorkspaceId) return;
    reportConnectedOffice({ id: joinedId, name: joinedName, workspaceId: joinedWorkspaceId });
  }, [joinedId, joinedName, joinedWorkspaceId, reportConnectedOffice]);

  useEffect(() => {
    room.on(RoomEvent.Connected, handleConnected);
    room.on(RoomEvent.Disconnected, handleDisconnected);
    return () => {
      room.off(RoomEvent.Connected, handleConnected);
      room.off(RoomEvent.Disconnected, handleDisconnected);
    };
  }, [room, handleConnected, handleDisconnected]);

  // Nothing to show yet and nothing to explain: still on the way in.
  const connected = joined !== null;
  const connecting = !!office && joined?.id !== office.id && refusal?.officeId !== office.id;
  const value: CallValue = { office, joined, connected, connecting, refusal, floorOnScreen, moved, notice: notice?.text ?? null, join, retry };

  return (
    <CallContext.Provider value={value}>
      <RoomContext.Provider value={room}>
        <CallRuntime office={joined} callEnds={callEnds} onSuperseded={handleSuperseded} onMoved={handleMoved}
          onDisconnected={handleDisconnectedBy} onNotice={handleNotice}>
          {children}
          {moved ? (
            <p
              role="status"
              data-moved-notice
              className={`pointer-events-none ${NOTICE_CLASS}`}
            >
              {moved.by} moved you to {moved.name}
            </p>
          ) : notice ? (
            <p role="status" data-call-notice className={`pointer-events-none ${NOTICE_CLASS}`}>{notice.text}</p>
          ) : null}
          <MiniCall />
          {/* Only in a call: with no connection there is nothing to play. */}
          {joined ? <VoiceAudioRenderer /> : null}
        </CallRuntime>
      </RoomContext.Provider>
    </CallContext.Provider>
  );
}

/**
 * Everything the call needs doing while it is up, whether or not its floor is
 * the page on screen: the media controls the voice panel and the mini call
 * drive, what they show, the door check-in, and the hands.
 *
 * It wraps the app rather than sitting beside it so the hands it reads are in
 * context for every surface that shows them.
 */
function CallRuntime({ office, callEnds, onSuperseded, onMoved, onDisconnected, onNotice, children }: {
  office: CallOffice | null;
  callEnds: number;
  onSuperseded: () => void;
  onMoved: (move: Extract<OfficeSessionMessage, { type: "move" }>) => void;
  /** An instance admin is ending this session; the disconnect follows. */
  onDisconnected: (by: string) => void;
  /** Say something over the page for a few seconds. */
  onNotice: (text: string) => void;
  children: ReactNode;
}) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const connectionState = useConnectionState();
  const {
    publishState,
    registerControls,
    deafened,
    undeafen,
    reportMediaError,
  } = useVoicePanel();
  // Empty while there is no call: the hook reads the room's own participants,
  // and nothing asks it to change a hand that has nowhere to be raised.
  const officeId = office?.id ?? "";
  const officeName = office?.name ?? "";
  const { session: radio, beginPicker } = useRadioRuntime(
    room, officeId, connectionState === ConnectionState.Connected ? localParticipant.sid : "", deafened,
  );
  const deafenedRef = useRef(deafened);
  const micSyncRef = useRef<MicrophoneSync | null>(null);
  const callHands = useRaisedHand(officeId);
  // Deafening is local; this tells the room, so their tile can say so.
  useDeafenBroadcast(officeId, deafened);
  const { raisedAt: handRaisedAt, toggle: toggleHand, lower: lowerHand } = callHands;
  const toggleHandRef = useRef(toggleHand);
  useEffect(() => { toggleHandRef.current = toggleHand; }, [toggleHand]);
  const lowerHandRef = useRef(lowerHand);
  useEffect(() => { lowerHandRef.current = lowerHand; }, [lowerHand]);
  // The hand the unmute would lower. A raise still on its way counts as up
  // (now): lower() then waits for it, rather than the unmute finding no hand.
  const raisingRef = useRef(callHands.raising);
  useEffect(() => { raisingRef.current = callHands.raising; }, [callHands.raising]);
  const handToLower = () => handRaisedAtRef.current ?? (raisingRef.current() ? Date.now() : null);
  // Unmuting takes the floor your raised hand asked for, so the hand comes
  // down. Only an unmute still wanted from the controls counts
  // (createUnmuteIntent): a reconnect bringing the microphone back, a click
  // that cancelled the unmute, or one that failed leaves the hand alone.
  const [unmuteIntent] = useState(createUnmuteIntent);
  const handRaisedAtRef = useRef(handRaisedAt);
  useEffect(() => { handRaisedAtRef.current = handRaisedAt; }, [handRaisedAt]);
  const micOn = localParticipant?.isMicrophoneEnabled ?? false;
  useEffect(() => {
    if (micOn && unmuteIntent.micTurnedOn(handToLower())) lowerHandRef.current();
  }, [micOn, unmuteIntent]);

  // Noise suppression for the microphone. One engine for the life of this
  // runtime: it keeps its AudioContext across a room switch and lets go when
  // the call really ends or the shell goes away (signing out). Its status is
  // published with the rest of the voice state; nothing else writes it.
  const noiseRef = useRef<NoiseEngine | null>(null);
  const reportMediaErrorRef = useRef(reportMediaError);
  useEffect(() => { reportMediaErrorRef.current = reportMediaError; }, [reportMediaError]);
  // The engine's own starting status, worked out the same way. It is only
  // ever published from an effect, so the server's "off" never renders.
  const [noiseStatus, setNoiseStatus] = useState<NoiseSuppressionStatus>(() => {
    if (typeof window === "undefined") return "off";
    if (!isNoiseSuppressionSupported()) return "unsupported";
    return readNoiseSuppressionPreference() ? "loading" : "off";
  });
  useEffect(() => {
    const engine = createNoiseEngine({
      supported: isNoiseSuppressionSupported(),
      enabled: readNoiseSuppressionPreference(),
      onStatus: setNoiseStatus,
      onMicError: (error) => reportMediaErrorRef.current(describeMediaError("microphone", error)),
      onLoadReport:
        process.env.NODE_ENV === "development"
          ? (report) => console.info("[noise-suppression] load report", report)
          : undefined,
    });
    noiseRef.current = engine;
    return () => {
      engine.endCall();
      noiseRef.current = null;
    };
  }, []);
  useEffect(() => {
    if (officeId) noiseRef.current?.start();
  }, [officeId]);
  useEffect(() => {
    if (callEnds > 0) noiseRef.current?.endCall();
  }, [callEnds]);
  // Follow the microphone track: published, unpublished, replaced.
  useEffect(() => {
    const engine = noiseRef.current;
    if (!engine) return;
    const follow = () => {
      const track = localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
      engine.setTrack(track instanceof LocalAudioTrack ? track : null);
    };
    follow();
    localParticipant.on(ParticipantEvent.LocalTrackPublished, follow);
    localParticipant.on(ParticipantEvent.LocalTrackUnpublished, follow);
    return () => {
      localParticipant.off(ParticipantEvent.LocalTrackPublished, follow);
      localParticipant.off(ParticipantEvent.LocalTrackUnpublished, follow);
    };
  }, [localParticipant, officeId]);

  // The server's messages to this session: "you joined another office", so
  // this tab can say why its session ended instead of mistaking it for a
  // workspace removal, and "an admin moved you". Only the server's: a member
  // can publish data too, and must not be able to end or move anyone.
  useEffect(() => {
    const handleData = (
      payload: Uint8Array,
      participant?: RemoteParticipant,
      _kind?: DataPacket_Kind,
      topic?: string
    ) => {
      const message = serverSessionMessage(payload, participant, topic);
      if (message?.type === "superseded") onSuperseded();
      else if (message?.type === "move") onMoved(message);
      else if (message?.type === "disconnected") onDisconnected(message.by);
      else if (message?.type === "muted") {
        // LiveKit has muted the track already. This settles what the controls
        // want too, so an unmute still on its way does not undo it.
        micSyncRef.current?.turnOff();
        unmuteIntent.requested(false);
        onNotice(`${message.by} muted you.`);
      }
    };
    room.on(RoomEvent.DataReceived, handleData);
    return () => { room.off(RoomEvent.DataReceived, handleData); };
  }, [room, onSuperseded, onMoved, onDisconnected, onNotice, unmuteIntent]);

  // While you are in the call, check in once a minute, hidden tab or not. The
  // participants route sees you in the room and keeps an admission to an
  // ask-first door alive, so a reload an hour into a meeting does not send you
  // back to knock. (The occupancy poll pauses in hidden tabs.)
  useEffect(() => {
    if (!officeId) return;
    const roomName = getOfficeRoomName(officeId);
    const checkIn = () => {
      void fetch(`/api/livekit/participants?rooms=${encodeURIComponent(roomName)}`).catch(() => {});
    };
    // Once shortly after joining (LiveKit lists you within seconds), then
    // steadily: joining late in an admission must not wait a full minute.
    const first = window.setTimeout(checkIn, IN_CALL_FIRST_CHECK_IN_MS);
    const timer = window.setInterval(checkIn, IN_CALL_HEARTBEAT_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [officeId]);

  // The local media controls, which the office control bar, the voice panel
  // and the mini call all drive.
  useEffect(() => {
    if (!officeId) return;
    // False once the call ends, so media requests still in flight don't start
    // new changes or report errors into the next connection.
    let active = true;
    const isActive = () => active;

    const micSync = createMicrophoneSync(localParticipant, {
      isActive,
      onSuccess: () => reportMediaError(null),
      onError: (message) => {
        // The sync has already settled what it still wants: a failure a newer
        // unmute superseded leaves that unmute's intent in place.
        unmuteIntent.failed(micSync.wantsOn);
        // A mute that failed with an unmute queued behind it leaves the
        // microphone on as wanted: no change will come to spend the intent, so
        // settle it now.
        if (micSync.wantsOn && localParticipant.isMicrophoneEnabled
          && unmuteIntent.micTurnedOn(handToLower())) lowerHandRef.current();
        reportMediaError(message);
      },
    });
    micSyncRef.current = micSync;

    const reportSuccess = () => reportMediaError(null);
    const cameraSync = createMediaSync(
      {
        get isEnabled() {
          return localParticipant.isCameraEnabled;
        },
        setEnabled: (enabled) => localParticipant.setCameraEnabled(enabled),
      },
      {
        label: "camera",
        isActive,
        onSuccess: reportSuccess,
        onError: reportMediaError,
        describeFailure: (_wantedOn, error) => describeMediaError("camera", error),
      }
    );
    const screenShareSync = createMediaSync(
      {
        get isEnabled() {
          return localParticipant.isScreenShareEnabled;
        },
        setEnabled: async (enabled) => {
          const finish = enabled ? beginPicker() : undefined;
          try {
            return await localParticipant.setScreenShareEnabled(enabled, {
              audio: true,
              selfBrowserSurface: "include",
              surfaceSwitching: "include",
            });
          } finally {
            finish?.();
          }
        },
      },
      {
        label: "screen share",
        isActive,
        onSuccess: reportSuccess,
        onError: reportMediaError,
        describeFailure: (_wantedOn, error) => describeMediaError("screen", error),
        replayQueuedStarts: false,
      }
    );

    let switching = false;
    registerControls({
      toggleMicrophone: () => {
        micSync.toggle();
        unmuteIntent.requested(micSync.wantsOn);
      },
      toggleCamera: () => cameraSync.toggle(),
      toggleScreenShare: () => screenShareSync.toggle(),
      // Pick another screen while sharing: it replaces the current one inside
      // the same share, so the people watching never see it stop.
      switchScreenShare: () => {
        // One switch at a time: a second press while the picker is open waits.
        if (switching) return;
        switching = true;
        const finish = beginPicker();
        void switchScreen(
          () => {
            const screen = localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track;
            if (!active || !screen) return null;
            const sound = localParticipant.getTrackPublication(Track.Source.ScreenShareAudio)?.track ?? null;
            return {
              screen,
              screenAudio: sound,
              publishAudio: (track) => localParticipant.publishTrack(track, { source: Track.Source.ScreenShareAudio }),
              unpublishAudio: () => (sound ? localParticipant.unpublishTrack(sound) : Promise.resolve()),
              withdrawAudio: (track) => localParticipant.unpublishTrack(track),
            };
          },
          () => navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: true,
            selfBrowserSurface: "include",
            surfaceSwitching: "include",
          } as DisplayMediaStreamOptions),
        ).then((result) => {
          if (!active) return;
          if (result === "switched") {
            reportMediaError(null);
          } else if (result === "unchanged") {
            reportMediaError("Couldn't switch screens. You're still sharing the same one.");
          } else if (result === "switched-without-sound") {
            reportMediaError("Switched screens, but its sound could not be shared.");
          } else if (result === "switched-old-sound-kept") {
            reportMediaError("Switched screens, but the previous screen's sound may still be shared. Stop sharing to end it.");
          }
        }).catch((error: unknown) => {
          // Nothing for a Cancel in the picker; a system block or a failed
          // switch is explained, as when starting a share.
          const message = describeMediaError("screen", error);
          if (active && message) reportMediaError(message);
        }).finally(() => { switching = false; finish(); });
      },
      // Read through a ref: the hand is an attribute, so this closure would
      // otherwise keep whichever toggle existed when the controls registered.
      toggleHand: () => toggleHandRef.current(),
      setNoiseSuppression: (on) => noiseRef.current?.setEnabled(on),
      disconnect: () => { void room.disconnect(); },
    });

    return () => {
      active = false;
      micSyncRef.current = null;
      // An unmute asked for in this call ends with it: a change still on its
      // way when you leave or switch rooms must not lower a hand raised next.
      unmuteIntent.requested(false);
      registerControls(null);
    };
  }, [officeId, localParticipant, room, registerControls, reportMediaError, unmuteIntent, beginPicker]);

  // Keep the published state in sync with the local participant. We subscribe
  // to the participant's own track events rather than depending on a
  // re-render, because a mute/unmute does not always produce one.
  const workspaceName = office?.workspaceName ?? null;
  const workspaceSlug = office?.workspaceSlug ?? null;
  useEffect(() => {
    if (!officeId) return;
    const publish = () => {
      publishState({
        connected: connectionState === ConnectionState.Connected,
        officeId,
        officeName,
        workspaceName,
        workspaceSlug,
        micEnabled: localParticipant.isMicrophoneEnabled,
        cameraEnabled: localParticipant.isCameraEnabled,
        screenShareEnabled: localParticipant.isScreenShareEnabled,
        handRaisedAt,
        noiseSuppression: noiseStatus,
      });
    };

    // Turning the microphone back on lifts a deafen. The first time the mic is
    // turned on it is published rather than unmuted, so handle both events. A
    // mic that comes on from a request made before deafening is muted again.
    const handleMicOn = (publication: TrackPublication) => {
      publish();
      if (publication.source !== Track.Source.Microphone || !deafenedRef.current) return;
      const micSync = micSyncRef.current;
      if (!micSync) return;
      if (micSync.wantsOn) undeafen();
      else micSync.reconcile();
    };

    publish();

    localParticipant.on(ParticipantEvent.TrackMuted, publish);
    localParticipant.on(ParticipantEvent.TrackUnmuted, handleMicOn);
    localParticipant.on(ParticipantEvent.LocalTrackPublished, handleMicOn);
    localParticipant.on(ParticipantEvent.LocalTrackUnpublished, publish);
    localParticipant.on(ParticipantEvent.TrackPublished, publish);
    localParticipant.on(ParticipantEvent.TrackUnpublished, publish);

    return () => {
      localParticipant.off(ParticipantEvent.TrackMuted, publish);
      localParticipant.off(ParticipantEvent.TrackUnmuted, handleMicOn);
      localParticipant.off(ParticipantEvent.LocalTrackPublished, handleMicOn);
      localParticipant.off(ParticipantEvent.LocalTrackUnpublished, publish);
      localParticipant.off(ParticipantEvent.TrackPublished, publish);
      localParticipant.off(ParticipantEvent.TrackUnpublished, publish);
    };
  }, [
    officeId,
    officeName,
    workspaceName,
    workspaceSlug,
    connectionState,
    publishState,
    localParticipant,
    handRaisedAt,
    noiseStatus,
    undeafen,
  ]);

  // On iOS the microphone is asked for once, as the call starts, and published
  // muted, so mute and unmute are instant (lib/voice/ios-microphone.ts).
  const isConnected = connectionState === ConnectionState.Connected;
  // Which call this is: it changes when you leave or change rooms, never on a reconnect (found in review: a setup
  // cancelled by a reconnect left the next unmute slow again).
  const callRef = useRef(0);
  useEffect(() => { callRef.current += 1; }, [officeId, localParticipant, room]);
  useEffect(() => {
    if (!officeId || !isConnected || !holdsMicrophoneForCall(globalThis.navigator)) return;
    // False once this call ends or moves to another room, so a setup still waiting on iOS publishes nothing.
    const call = callRef.current;
    micSyncRef.current?.prepare(() =>
      publishMutedMicrophone(
        {
          getTrackPublication: () => localParticipant.getTrackPublication(Track.Source.Microphone),
          publishTrack: (track: LocalAudioTrack) => localParticipant.publishTrack(track, { source: Track.Source.Microphone }),
        },
        () => createLocalAudioTrack(room.options.audioCaptureDefaults),
        () => callRef.current === call,
      ),
    );
  }, [officeId, isConnected, localParticipant, room]);

  // Deafening mutes the microphone as well, like Discord.
  useEffect(() => {
    deafenedRef.current = deafened;
    if (!deafened) return;
    micSyncRef.current?.turnOff();
    // A deafen is a request to stay muted, so a pending unmute no longer counts.
    unmuteIntent.requested(false);
  }, [deafened, unmuteIntent]);

  return (
    <CallHandsContext.Provider value={callHands}>
      <MediaSoundEffects />
      <RoomSoundEffects />
      <MutedTalkAlert />
      <RadioContext.Provider value={radio}>{children}</RadioContext.Provider>
    </CallHandsContext.Provider>
  );
}

/** Renders remote audio, muted while the user has deafened themselves. */
function VoiceAudioRenderer() {
  const { deafened } = useVoicePanel();
  return <RoomAudioRenderer muted={deafened} />;
}

/** A cue for what other people do in the room you are in. */
function RoomSoundEffects() {
  const room = useRoomContext();
  const { deafened } = useVoicePanel();
  const deafenedRef = useRef(deafened);
  useEffect(() => { deafenedRef.current = deafened; }, [deafened]);
  useEffect(() => attachRoomSounds(room, { deafened: () => deafenedRef.current }), [room]);
  return null;
}

/** A cue for your own media changes, wherever in the app you made them. */
function MediaSoundEffects() {
  const { localParticipant } = useLocalParticipant();
  const previous = useRef<{ mic: boolean; camera: boolean; screen: boolean } | null>(null);

  useEffect(() => {
    if (!localParticipant) return;
    const now = {
      mic: localParticipant.isMicrophoneEnabled,
      camera: localParticipant.isCameraEnabled,
      screen: localParticipant.isScreenShareEnabled,
    };
    const before = previous.current;
    previous.current = now;
    // The first reading is the state we joined with, not a change to it.
    if (!before) return;
    if (before.mic !== now.mic) playSound(now.mic ? "unmute" : "mute");
    if (before.camera !== now.camera) playSound(now.camera ? "cameraOn" : "cameraOff");
    if (before.screen !== now.screen) playSound(now.screen ? "screenShareOn" : "screenShareOff");
  }, [
    localParticipant,
    localParticipant?.isMicrophoneEnabled,
    localParticipant?.isCameraEnabled,
    localParticipant?.isScreenShareEnabled,
  ]);

  return null;
}
