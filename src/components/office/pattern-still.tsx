"use client";

import { useEffect, useRef } from "react";
import { motionRenderer, type MotionRenderer } from "@/lib/wallpaper-shader";
import { MOTION_DEFAULTS, motionWallpaper, stillSize, type MotionPattern, type MotionSettings } from "@/lib/wallpapers";
import { STILL_CLOCK } from "./wallpaper-layer";

/** Each still is drawn once per size, however many cards and tiles show it. */
const drawn = new Map<string, HTMLCanvasElement>();
/** More than a floor shows at once; past it the oldest is drawn again if it returns. */
const MOST_DRAWN = 100;

/**
 * One drawing board for all of them. Starting the graphics is what takes time,
 * and every card can have a colour of its own, so a full floor would freeze
 * for seconds with one each. A browser keeps only a handful of graphics
 * contexts, so it goes back as soon as the cards of the moment are drawn.
 */
let board: { canvas: HTMLCanvasElement; renderer: MotionRenderer } | null = null;
function drawingBoard() {
  if (board) return board;
  const canvas = document.createElement("canvas");
  const renderer = motionRenderer(canvas);
  if (!renderer) return null;
  setTimeout(() => { board = null; renderer.dispose(); });
  return (board = { canvas, renderer });
}

function still(pattern: MotionPattern, settings: MotionSettings, width: number, height: number): HTMLCanvasElement | null {
  const key = `${motionWallpaper(pattern.id, settings)} ${width} ${height}`;
  const ready = drawn.get(key);
  if (ready) return ready;
  const scratch = drawingBoard();
  if (!scratch) return null;
  scratch.canvas.width = width;
  scratch.canvas.height = height;
  scratch.renderer.draw(pattern, settings, STILL_CLOCK);
  const copy = document.createElement("canvas");
  copy.width = width;
  copy.height = height;
  copy.getContext("2d")?.drawImage(scratch.canvas, 0, 0);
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
