"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useLocalParticipant, VideoTrack, type TrackReference } from "@livekit/components-react";
import { Minus, Monitor, Plus, Scan } from "lucide-react";
import { Button } from "@/components/ui/button";
import { announceScreenView } from "@/lib/audio/room-sounds";
import { possessive } from "@/lib/place-words";
import { FIT, MAX_ZOOM, screenView } from "@/lib/screen-zoom";
import { cn } from "@/lib/utils";

type Point = { x: number; y: number };

function gesture(points: Map<number, Point>) {
  const [a, b] = points.values();
  if (!b) return { center: a, distance: 0 };
  return {
    center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    distance: Math.hypot(a.x - b.x, a.y - b.y),
  };
}

function relativePoint(rect: DOMRect, point: { clientX: number; clientY: number }) {
  return { x: point.clientX - rect.left - rect.width / 2, y: point.clientY - rect.top - rect.height / 2 };
}

/** Only the receiving tab transforms the live video. The frame and controls stay put. */
export function SharedScreenViewer({ trackRef, onDismiss, thumbnailToggle }: {
  trackRef: TrackReference;
  onDismiss?: () => void;
  thumbnailToggle?: React.ReactNode;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const { localParticipant } = useLocalParticipant();
  const pointers = useRef(new Map<number, Point>());
  const tapped = useRef(false);
  const [view, setView] = useState(FIT);
  const zoomed = view.zoom > 1;
  const owner = trackRef.participant.name || trackRef.participant.identity;
  const name = possessive(owner) + " screen";

  // This viewer is keyed by share SID. Wait for playback in a visible tab,
  // never just a subscription (the grid also subscribes to each share).
  const presenter = trackRef.participant.identity;
  const trackSid = trackRef.publication.trackSid;
  const announced = useRef(false);
  useEffect(() => {
    const video = videoRef.current!;
    function watching() {
      if (announced.current || document.hidden || video.paused || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
      announced.current = true;
      announceScreenView(localParticipant, presenter, trackSid);
    }
    video.addEventListener("playing", watching);
    document.addEventListener("visibilitychange", watching);
    watching();
    return () => {
      video.removeEventListener("playing", watching);
      document.removeEventListener("visibilitychange", watching);
    };
  }, [localParticipant, presenter, trackSid]);

  function update(zoom: (current: number) => number, from?: Point, to?: Point) {
    const frame = frameRef.current;
    const video = videoRef.current;
    if (!frame || !video) return;
    const { width, height } = frame.getBoundingClientRect();
    const { videoWidth, videoHeight } = video;
    const size = { width, height, videoWidth, videoHeight };
    setView((old) => screenView(old, size, zoom(old.zoom), from, to));
  }

  useEffect(() => {
    const frame = frameRef.current!;
    const video = videoRef.current!;
    const resize = () => update((zoom) => zoom);
    const observer = new ResizeObserver(resize);
    observer.observe(frame);
    video.addEventListener("resize", resize);

    // React's delegated wheel listener is passive. Only consume a scroll
    // over the picture, leaving browser keyboard zoom and the room alone.
    function wheel(event: WheelEvent) {
      if (!event.deltaY || event.metaKey) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.clientHeight : 1;
      const delta = Math.max(-1, Math.min(1, event.deltaY * unit / 100));
      update((zoom) => zoom * 1.25 ** -delta, relativePoint(frame.getBoundingClientRect(), event));
    }
    frame.addEventListener("wheel", wheel, { passive: false });
    return () => {
      observer.disconnect();
      video.removeEventListener("resize", resize);
      frame.removeEventListener("wheel", wheel);
    };
  }, []);

  function start(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || pointers.current.size >= 2) return;
    const frame = event.currentTarget;
    tapped.current = !zoomed && pointers.current.size === 0;
    frame.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, relativePoint(frame.getBoundingClientRect(), event));
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const points = pointers.current;
    if (!points.has(event.pointerId)) return;
    const before = gesture(points);
    const point = relativePoint(event.currentTarget.getBoundingClientRect(), event);
    if (tapped.current && Math.hypot(point.x - before.center.x, point.y - before.center.y) < 5) return;
    tapped.current = false;
    points.set(event.pointerId, point);
    const after = gesture(points);
    const factor = before.distance ? after.distance / before.distance : 1;
    update((zoom) => zoom * factor, before.center, after.center);
  }

  function zoomIn() { update((zoom) => zoom + 0.25); }
  function zoomOut() { update((zoom) => zoom - 0.25); }

  function keyDown(event: KeyboardEvent) {
    if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
    if (event.key.startsWith("Arrow") && !zoomed) return;
    const pan = (x: number, y: number) => update((zoom) => zoom, FIT, { x, y });
    switch (event.key) {
      case "+":
      case "=": zoomIn(); break;
      case "-": zoomOut(); break;
      case "0": setView(FIT); break;
      case "ArrowLeft": pan(48, 0); break;
      case "ArrowRight": pan(-48, 0); break;
      case "ArrowUp": pan(0, 48); break;
      case "ArrowDown": pan(0, -48); break;
      default: return;
    }
    event.preventDefault();
  }

  return (
    <div
      role="group"
      aria-label={name}
      onKeyDown={keyDown}
      className="flex h-full w-full flex-col overflow-hidden rounded-panel bg-surface"
    >
      <div
        ref={frameRef}
        tabIndex={0}
        role="group"
        aria-label="Shared screen. Use plus and minus to zoom, arrow keys to pan, and 0 to fit."
        title={zoomed ? "Drag to pan" : onDismiss ? "Click to show everyone the same size" : undefined}
        className={cn(
          "relative aspect-video grow select-none overflow-hidden sm:min-h-0 sm:flex-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-text",
          zoomed ? "touch-none cursor-grab active:cursor-grabbing" : "touch-pan-y",
          !zoomed && onDismiss && "cursor-pointer",
        )}
        onKeyDown={(event) => {
          if (!zoomed && onDismiss && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            onDismiss();
          }
        }}
        onPointerDown={start}
        onPointerMove={move}
        onLostPointerCapture={(event) => pointers.current.delete(event.pointerId)}
        onClick={() => { if (!zoomed && tapped.current) onDismiss?.(); }}
      >
        <VideoTrack
          trackRef={trackRef}
          ref={videoRef}
          className="pointer-events-none absolute inset-0 h-full w-full object-contain"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}
        />
      </div>
      <div className="flex shrink-0 items-center gap-1 pl-2 pr-1 text-sm sm:gap-2 sm:pl-3">
        <Monitor aria-hidden className="hidden size-4 shrink-0 text-open sm:block" />
        <span title={name} className="min-w-0 flex-1 truncate font-medium text-ink">
          <span className="sm:hidden">{owner}</span>
          <span className="hidden sm:inline">{name}</span>
        </span>
        {zoomed && <span className="hidden text-xs text-ink-3 lg:inline">Drag to pan</span>}
        <div className="flex items-center max-sm:[&_button]:size-11 [&_button]:focus-visible:-outline-offset-2">
          <Button variant="ghost" size="icon" aria-label="Zoom out" title="Zoom out (−)" disabled={!zoomed} onClick={zoomOut}>
            <Minus />
          </Button>
          <output className="annot w-12 text-center text-ink">{Math.round(view.zoom * 100)}%</output>
          <Button variant="ghost" size="icon" aria-label="Zoom in" title="Zoom in (+)" disabled={view.zoom >= MAX_ZOOM} onClick={zoomIn}>
            <Plus />
          </Button>
          <Button variant="ghost" size="icon" aria-label="Fit to screen" title="Fit to screen (0)" disabled={!zoomed} onClick={() => setView(FIT)}>
            <Scan />
          </Button>
          {thumbnailToggle}
        </div>
      </div>
    </div>
  );
}
