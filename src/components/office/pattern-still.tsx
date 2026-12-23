"use client";

import { useEffect, useRef } from "react";
import { motionRenderer } from "@/lib/wallpaper-shader";
import type { MotionPattern } from "@/lib/wallpapers";
import { STILL_SECONDS } from "./wallpaper-layer";

/** Each still is drawn once per size, however many cards and tiles show it. */
const drawn = new Map<string, HTMLCanvasElement>();

function still(pattern: MotionPattern, width: number, height: number): HTMLCanvasElement | null {
  const key = `${pattern.id} ${width} ${height}`;
  const ready = drawn.get(key);
  if (ready) return ready;
  const scratch = document.createElement("canvas");
  scratch.width = width;
  scratch.height = height;
  const renderer = motionRenderer(scratch);
  if (!renderer) return null;
  renderer.draw(pattern, STILL_SECONDS);
  const copy = document.createElement("canvas");
  copy.width = width;
  copy.height = height;
  copy.getContext("2d")?.drawImage(scratch, 0, 0);
  // A browser keeps only a handful of graphics contexts, so it goes back now.
  renderer.dispose();
  drawn.set(key, copy);
  return copy;
}

/** One moment of a moving pattern, `width` by `height` dots, filling its box. */
export function PatternStill({ pattern, width, height }: { pattern: MotionPattern; width: number; height: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const picture = still(pattern, width, height);
    if (picture) canvas.current?.getContext("2d")?.drawImage(picture, 0, 0);
  }, [pattern, width, height]);
  return <canvas ref={canvas} width={width} height={height} aria-hidden className="absolute inset-0 h-full w-full object-cover [image-rendering:pixelated]" />;
}
