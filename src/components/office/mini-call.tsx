"use client";

import { useRoomPath } from "./extensions/use-room-path";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParticipants, useTracks, VideoTrack } from "@livekit/components-react";
import { Track } from "livekit-client";
import type { TrackReference } from "@livekit/components-react";
import { GripHorizontal, Monitor, PhoneOff, X } from "lucide-react";
import {
  applyMagnetism,
  clampPosition,
  cornerPosition,
  isMiniCallCorner,
  nearestCorner,
  shouldSuppressClickAfterDrag,
  toLogicalPosition,
  toVisualPosition,
  type MiniCallCorner,
  type MiniCallPoint,
} from "@/lib/mini-call-position";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useCall } from "./call-provider";
import { shouldMirrorVideo } from "@/lib/livekit/video-mirror";
import { useVoicePanel } from "./voice-panel-context";
import { avatarTint, initials } from "@/lib/avatar";
import { cn } from "@/lib/utils";
import { motion } from "motion/react";
import { SPRING_SNAPPY } from "@/lib/motion";
import { readStorageItem } from "@/lib/browser-storage";

/**
 * The call, while you are looking at something else.
 *
 * The connection lives in the app shell now (see `call-provider.tsx`), so
 * walking off the floor no longer ends it. This is what says so: a small
 * rectangle of the room, the way back into it, and a hang-up. Media
 * controls live on the floor, not down here.
 */
const CORNER_STORAGE_KEY = "huddlecafe:mini-call-corner";
const DRAG_THRESHOLD_PX = 6;
const SNAP_TRANSITION = "left 380ms cubic-bezier(0.34, 1.35, 0.64, 1), top 380ms cubic-bezier(0.34, 1.35, 0.64, 1)";

function storedCorner(): MiniCallCorner {
  try {
    const value = readStorageItem(window.localStorage, CORNER_STORAGE_KEY);
    return isMiniCallCorner(value) ? value : "bottom-right";
  } catch {
    return "bottom-right";
  }
}

export function MiniCall() {
  const roomPath = useRoomPath();
  const call = useCall();
  const voice = useVoicePanel();
  // Only ever rendered on the client (there is no joined call to show until
  // this tab has connected), so the remembered corner can be read up front.
  const [corner, setCorner] = useState<MiniCallCorner>(() =>
    typeof window === "undefined" ? "bottom-right" : storedCorner()
  );
  const [pos, setPos] = useState<MiniCallPoint | null>(null);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ pointerId: number; startX: number; startY: number; origin: MiniCallPoint; translateY: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const participants = useParticipants();
  const tracks = useTracks(
    [
      { source: Track.Source.ScreenShare, withPlaceholder: false },
      { source: Track.Source.Camera, withPlaceholder: false },
    ],
    { onlySubscribed: false }
  );

  // Tell the rest of the app how tall this is, so nothing fixed to the same
  // corner (the phone's chat button) ends up underneath it.
  const card = useRef<HTMLDivElement | null>(null);
  // Whenever we are in a room whose floor is not the page on screen. That
  // includes the whole of a move, and a door elsewhere saying no: the call is
  // still ours until something actually ends it, and hiding it would leave
  // the room with no name, no controls and no way back.
  const showing = !!call.joined && !call.floorOnScreen;
  useEffect(() => {
    const node = card.current;
    if (!node) return;
    const apply = () => {
      document.documentElement.style.setProperty("--mini-call-height", `${node.offsetHeight}px`);
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(node);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty("--mini-call-height");
    };
  }, [showing]);

  // Rest in the remembered corner, and stay pinned to it across resizes.
  // While dragging, `pos` is the pointer's business instead.
  useEffect(() => {
    if (!showing || dragging) return;
    const pin = () => {
      const node = card.current;
      if (!node) return;
      setPos(cornerPosition(corner, { width: window.innerWidth, height: window.innerHeight }, { width: node.offsetWidth, height: node.offsetHeight }));
    };
    pin();
    window.addEventListener("resize", pin);
    // The card's own height moves too (the media-error banner comes and goes),
    // and a bottom corner is pinned by its bottom edge, not its top.
    const observer = card.current ? new ResizeObserver(pin) : null;
    if (card.current && observer) observer.observe(card.current);
    return () => {
      window.removeEventListener("resize", pin);
      observer?.disconnect();
    };
  }, [showing, dragging, corner]);

  if (!showing || !call.joined) return null;

  const snapTo = (target: MiniCallCorner) => {
    const node = card.current;
    setCorner(target);
    try {
      window.localStorage.setItem(CORNER_STORAGE_KEY, target);
    } catch {
      // Private mode: the corner simply does not survive a reload.
    }
    if (node) {
      setPos(cornerPosition(target, { width: window.innerWidth, height: window.innerHeight }, { width: node.offsetWidth, height: node.offsetHeight }));
    }
  };

  const onDragPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    const node = card.current;
    if (!node || !pos) return;
    // A CSS `translate` (the chat sheet) shifts the visible card away from
    // its left/top; the pointer lives in that visual space, so remember it.
    const translateY = node.getBoundingClientRect().top - pos.y;
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origin: pos, translateY, moved: false };
    // No pointer capture here: capturing retargets the click to this handle,
    // so a plain click on the video would never reach its link back to the
    // room. Capture starts in the move handler, once a drag really starts.
  };
  const onDragPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    const node = card.current;
    if (!active || !node || event.pointerId !== active.pointerId) return;
    const dx = event.clientX - active.startX;
    const dy = event.clientY - active.startY;
    if (!active.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    if (!active.moved) {
      active.moved = true;
      setDragging(true);
      // From here the pointer is ours, wherever it wanders.
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const size = { width: node.offsetWidth, height: node.offsetHeight };
    const visualOrigin = toVisualPosition(active.origin, active.translateY);
    const visual = applyMagnetism(clampPosition({ x: visualOrigin.x + dx, y: visualOrigin.y + dy }, viewport, size), viewport, size);
    setPos(toLogicalPosition(visual, active.translateY));
  };
  const finishDrag = (event: React.PointerEvent<HTMLDivElement>, end: "up" | "cancel") => {
    const active = drag.current;
    if (!active || event.pointerId !== active.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (!active.moved) return;
    if (shouldSuppressClickAfterDrag(end, active.moved)) suppressClick.current = true;
    const node = card.current;
    if (node && pos) {
      const visualPos = toVisualPosition(pos, active.translateY);
      snapTo(nearestCorner(visualPos, { width: window.innerWidth, height: window.innerHeight }, { width: node.offsetWidth, height: node.offsetHeight }));
    }
  };
  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => finishDrag(event, "up");
  const cancelDrag = (event: React.PointerEvent<HTMLDivElement>) => finishDrag(event, "cancel");
  const onDragClickCapture = (event: React.SyntheticEvent) => {
    if (!suppressClick.current) return;
    suppressClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  };
  const onDragKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const horizontal = event.key === "ArrowLeft" ? "left" : event.key === "ArrowRight" ? "right" : null;
    const vertical = event.key === "ArrowUp" ? "top" : event.key === "ArrowDown" ? "bottom" : null;
    if (!horizontal && !vertical) return;
    event.preventDefault();
    const [v, h] = corner.split("-") as [string, string];
    snapTo(`${vertical ?? v}-${horizontal ?? h}` as MiniCallCorner);
  };

  // A screen beats a face, and somebody else's beats your own: your own
  // camera is the one picture you can already see for yourself.
  const screen = tracks.find((track) => track.source === Track.Source.ScreenShare);
  const cameras = tracks.filter((track) => track.source === Track.Source.Camera);
  const featured = (screen ?? cameras.find((track) => !track.participant.isLocal) ?? cameras[0]) as
    | TrackReference
    | undefined;
  const room = call.joined;
  const roomHref = roomPath(room.workspaceSlug, room.id);
  const people = participants.length;

  const reducedMotion = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.94, y: 8 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={SPRING_SNAPPY}
      ref={card}
      data-mini-call
      data-corner={corner}
      style={{
        left: pos?.x ?? undefined,
        top: pos?.y ?? undefined,
        right: pos ? undefined : 16,
        bottom: pos ? "auto" : 16,
        transition: dragging || reducedMotion ? undefined : SNAP_TRANSITION,
      }}
      className={cn(
        "fixed z-40 w-60 overflow-hidden rounded-panel border border-open bg-surface shadow-pop",
        dragging && "shadow-pop ring-1 ring-line"
      )}
    >
      <div
        onPointerDown={onDragPointerDown}
        onPointerMove={onDragPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={cancelDrag}
        onClickCapture={onDragClickCapture}
        className={cn("relative touch-none", dragging ? "cursor-grabbing" : "cursor-grab")}
      >
        <button
          type="button"
          aria-label={`Move video for ${room.name}: drag, or use arrow keys to snap to a corner`}
          title="Drag to a corner"
          onKeyDown={onDragKeyDown}
          className="absolute left-1/2 top-1.5 z-10 flex -translate-x-1/2 rounded-sm bg-canvas/70 px-2 py-0.5 text-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
        >
          <GripHorizontal aria-hidden className="h-3.5 w-3.5" />
        </button>
      <Link
        href={roomHref}
        aria-label={`Back to ${room.name}`}
        className="group block focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-text"
      >
        <div className="relative aspect-video w-full bg-canvas">
          {featured ? (
            <VideoTrack
              trackRef={featured}
              className={cn(
                "h-full w-full object-cover",
                shouldMirrorVideo({ isLocal: featured.participant.isLocal, isScreenShare: !!screen }) && "-scale-x-100"
              )}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center gap-1.5">
              {participants.slice(0, 4).map((person) => (
                <span
                  key={person.identity}
                  aria-hidden
                  style={avatarTint(person.identity)}
                  className="avatar-tint flex h-9 w-9 items-center justify-center rounded-sm text-[11px] font-bold text-ink"
                >
                  {initials(person.name || person.identity)}
                </span>
              ))}
            </div>
          )}
          {screen ? (
            <span className="absolute left-2 top-2 flex items-center gap-1 rounded-sm border border-open/40 bg-canvas/90 px-1.5 py-0.5 text-[10px] font-medium text-open">
              <Monitor aria-hidden className="h-3 w-3" />
              Screen
            </span>
          ) : null}
          <span className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-canvas/90 to-transparent p-2">
            <span className="min-w-0">
              <span className="block truncate text-[12px] font-semibold text-ink">{room.name}</span>
              <span className="block truncate text-[10px] text-ink-3">
                {people} {people === 1 ? "person" : "people"} · back to the room
              </span>
            </span>
          </span>
        </div>
      </Link>
      </div>

      {voice.mediaError ? (
        <div role="alert" className="flex items-start gap-2 border-t border-shut bg-raised px-2 py-1.5 text-[11px] leading-4 text-ink">
          <p className="min-w-0 flex-1">{voice.mediaError}</p>
          <button
            type="button"
            onClick={() => voice.reportMediaError(null)}
            aria-label="Dismiss"
            className="-m-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-shut hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          >
            <X aria-hidden className="h-3 w-3" />
          </button>
        </div>
      ) : null}

      {/* Hang up is the one control down here; mic and camera live on the floor. */}
      <div className="flex items-center gap-1 border-t border-line p-1.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={voice.disconnect}
              aria-label={`Leave ${room.name}`}
              className="flex h-9 flex-1 items-center justify-center rounded-row bg-raised text-ink-2 transition-colors hover:bg-shut hover:text-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
            >
              <PhoneOff aria-hidden className="h-4 w-4" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="top">Leave the room</TooltipContent>
        </Tooltip>
      </div>
    </motion.div>
  );
}
