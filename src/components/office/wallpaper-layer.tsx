"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { motionRenderer, patternColors } from "@/lib/wallpaper-shader";
import { MOTION_DEFAULTS, parseWallpaper, photoAddress, photoThumbAddress, uploadAddress, type MotionPattern, type MotionSettings } from "@/lib/wallpapers";

/** How often a moving pattern is redrawn. It drifts slowly; more would only heat the laptop. */
const FRAME_MS = 1000 / 20;
/** Where a still pattern stands, and where a moving one starts. */
export const STILL_CLOCK = 40;

/** What stands in for a pattern before it is drawn, and where it cannot be. */
export const patternGround = (pattern: MotionPattern, settings: MotionSettings = MOTION_DEFAULTS): React.CSSProperties => ({
  backgroundImage: `linear-gradient(160deg, ${patternColors(pattern, settings).join(", ")})`,
});

/**
 * What hangs behind a room's call. Decoration only: it takes no clicks, says
 * nothing to a screen reader, and everything in front of it keeps a ground of
 * its own, so no text depends on the picture. A veil of the theme's canvas
 * keeps a bright photo from glaring beside a dark interface.
 */
export function WallpaperLayer({ value, officeId, localUrl }: {
  value: string | null;
  officeId: string;
  /** A picture picked but not saved yet, straight from this computer. */
  localUrl?: string;
}) {
  const wallpaper = useMemo(() => parseWallpaper(value), [value]);
  if (!wallpaper && !localUrl) return null;
  return (
    <div aria-hidden data-room-wallpaper={localUrl ? "local" : value} className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
      {localUrl ? <Picture key={localUrl} src={localUrl} />
        : wallpaper?.kind === "photo" ? <Picture key={value} src={photoAddress(wallpaper.photo.id)} under={photoThumbAddress(wallpaper.photo.id)} />
        : wallpaper?.kind === "upload" ? <Picture key={value} src={uploadAddress(officeId, wallpaper.version)} />
        : wallpaper?.kind === "motion" ? <MovingPattern pattern={wallpaper.pattern} settings={wallpaper.settings} />
        : null}
      <div className="absolute inset-0 bg-canvas/30" />
    </div>
  );
}

/** A photo that fades in over its own small version, so a slow connection never shows a hole. */
function Picture({ src, under }: { src: string; under?: string }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="absolute inset-0 bg-cover bg-center" style={under ? { backgroundImage: `url("${under}")` } : undefined}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        // From the cache it can be complete before React listens for it.
        ref={(image) => { if (image?.complete && image.naturalWidth) setShown(true); }}
        src={src}
        alt=""
        draggable={false}
        onLoad={() => setShown(true)}
        className={cn("h-full w-full object-cover transition-opacity duration-500 motion-reduce:transition-none", shown ? "opacity-100" : "opacity-0")}
      />
    </div>
  );
}

function MovingPattern({ pattern, settings }: { pattern: MotionPattern; settings: MotionSettings }) {
  const frameRef = useRef<HTMLDivElement>(null);
  // Tuned in place: a slider changes these many times a second, and starting
  // the graphics over for each would stutter.
  const tuned = useRef(settings);
  const retune = useRef<(() => void) | null>(null);
  useEffect(() => {
    tuned.current = settings;
    retune.current?.();
  }, [settings]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    // A canvas for each run. A browser allows only a few graphics contexts, so
    // this one is given back on the way out, and a canvas whose context is gone
    // never draws again.
    const canvas = document.createElement("canvas");
    canvas.className = "absolute left-0 top-0 max-w-none [image-rendering:pixelated]";
    let renderer = motionRenderer(canvas);
    if (!renderer) return;
    frame.append(canvas);
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer: number | null = null;
    let clock = STILL_CLOCK;
    const paint = () => { if (canvas.width && canvas.height) renderer?.draw(pattern, tuned.current, clock); };
    const fit = () => {
      const { dot } = tuned.current;
      canvas.width = Math.ceil(frame.clientWidth / dot);
      canvas.height = Math.ceil(frame.clientHeight / dot);
      // Whole dots only: a fraction of one would shimmer as it is scaled.
      canvas.style.width = `${canvas.width * dot}px`;
      canvas.style.height = `${canvas.height * dot}px`;
      paint();
    };
    // Moves only while somebody can see it and has not asked for stillness.
    const run = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
      if (still.matches || document.visibilityState !== "visible" || !renderer || !tuned.current.speed) return;
      timer = window.setInterval(() => { clock += (FRAME_MS / 1000) * pattern.speed * tuned.current.speed; paint(); }, FRAME_MS);
    };
    // A lost context leaves the still colours underneath, and starts over if it comes back.
    const lost = (event: Event) => { event.preventDefault(); renderer = null; canvas.hidden = true; run(); };
    const restored = () => { renderer = motionRenderer(canvas); canvas.hidden = !renderer; paint(); run(); };
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    fit();
    run();
    retune.current = () => { fit(); run(); };
    still.addEventListener("change", run);
    document.addEventListener("visibilitychange", run);
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", restored);
    return () => {
      retune.current = null;
      if (timer !== null) window.clearInterval(timer);
      observer.disconnect();
      still.removeEventListener("change", run);
      document.removeEventListener("visibilitychange", run);
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restored);
      renderer?.dispose();
      canvas.remove();
    };
  }, [pattern]);

  return (
    <div ref={frameRef} data-wallpaper-motion={pattern.id} className="absolute inset-0 overflow-hidden" style={patternGround(pattern, settings)} />
  );
}
