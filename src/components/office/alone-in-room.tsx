"use client";

import type { DoorState } from "@/lib/doors";
import { cn } from "@/lib/utils";
import { DRAWING_FLOOR, DRAWING_HEIGHT, RoomDrawing } from "./room-drawing";

/**
 * A room with only you in it. It used to be one tile with your own initials the
 * size of the screen. It is the room now, with you in it and nothing else:
 * asking someone in, the door and the wallpaper are in the toolbar.
 */
export function AloneInRoom({ sign, door, cameraOn, self, hasWallpaper }: {
  sign: string;
  door?: DoorState;
  cameraOn: boolean;
  /** You, drawn by the call: your camera, or your picture. */
  self: React.ReactNode;
  /** The picture on the wall stands in for the drawing. */
  hasWallpaper: boolean;
}) {
  return (
    <div data-alone-in-room className={cn("flex min-h-full flex-col items-center", !hasWallpaper && "overflow-hidden rounded-panel border border-line bg-surface")}>
      {hasWallpaper ? (
        <div data-alone-self className={cn("my-auto", cameraOn ? "aspect-video w-full max-w-2xl" : "size-32 sm:size-40")}>{self}</div>
      ) : (
        <div className="relative my-auto w-full max-w-5xl">
          <RoomDrawing sign={sign} door={door} className="block w-full" />
          {/* Standing on the drawing's floor. */}
          <div data-alone-self style={{ bottom: `${((DRAWING_HEIGHT - DRAWING_FLOOR) / DRAWING_HEIGHT) * 100}%` }}
            className={cn("absolute left-1/2 -translate-x-1/2", cameraOn ? "aspect-video w-[40%] min-w-40" : "aspect-square w-[14%] min-w-16")}>
            {self}
          </div>
        </div>
      )}
    </div>
  );
}
