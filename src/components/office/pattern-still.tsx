"use client";

import { useEffect, useRef } from "react";
import { motionRenderer } from "@/lib/wallpaper-shader";
import { MOTION_DEFAULTS, motionWallpaper, stillSize, type MotionPattern, type MotionSettings } from "@/lib/wallpapers";
import { STILL_CLOCK } from "./wallpaper-layer";

/** Each still is drawn once per size, however many cards and tiles show it. */
const drawn = new Map<string, HTMLCanvasElement>();
/** More than a floor shows at once; past it the oldest is drawn again if it returns. */
const MOST_DRAWN = 100;

function still(pattern: MotionPattern, settings: MotionSettings, width: number, height: number): HTMLCanvasElement | null {
  const key = `${motionWallpaper(pattern.id, settings)} ${width} ${height}`;
  const ready = drawn.get(key);
  if (ready) return ready;
  const scratch = document.createElement("canvas");
  scratch.width = width;
  scratch.height = height;
  const renderer = motionRenderer(scratch);
  if (!renderer) return null;
  renderer.draw(pattern, settings, STILL_CLOCK);
  const copy = document.createElement("canvas");
  copy.width = width;
  copy.height = height;
  copy.getContext("2d")?.drawImage(scratch, 0, 0);
  // A browser keeps only a handful of graphics contexts, so it goes back now.
  renderer.dispose();
  if (drawn.size >= MOST_DRAWN) drawn.delete(drawn.keys().next().value!);
  drawn.set(key, copy);
  return copy;
}

/** One moment of a moving pattern, `width` by `height` dots at the default Dot size, filling its box. */
export function PatternStill({ pattern, settings = MOTION_DEFAULTS, width, height }: { pattern: MotionPattern; settings?: MotionSettings; width: number; height: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const size = stillSize(width, height, settings);
  useEffect(() => {
    const picture = still(pattern, settings, size.width, size.height);
    if (picture) canvas.current?.getContext("2d")?.drawImage(picture, 0, 0);
  }, [pattern, settings, size.width, size.height]);
  return <canvas ref={canvas} width={size.width} height={size.height} aria-hidden className="absolute inset-0 h-full w-full object-cover [image-rendering:pixelated]" />;
}
