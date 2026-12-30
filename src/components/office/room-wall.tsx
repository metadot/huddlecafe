"use client";

import { AnimatePresence, motion } from "motion/react";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { usePresence } from "@/components/presence/presence-provider";
import type { DoorState } from "@/lib/doors";
import { cn } from "@/lib/utils";
import { parseWallpaper, photoCardAddress, uploadCardAddress, wallpaperMood } from "@/lib/wallpapers";
import { PatternStill } from "./pattern-still";
import { RoomDrawing } from "./room-drawing";
import { patternGround } from "./wallpaper-layer";

/** How much of a wall's colour is left with the lights off. */
const LIGHTS_OFF = 0.4;
const MOST_FACES = 4;

/**
 * What tints a card from the room's wallpaper: put both on the card itself.
 * A plain wall, or an upload nobody measured, leaves the theme's own surface.
 */
export function moodProps(wallpaper: string | null, lightsOff: boolean): { className?: string; style?: React.CSSProperties } {
  const mood = wallpaperMood(wallpaper);
  if (!mood) return {};
  const chroma = lightsOff ? Math.round(mood.chroma * LIGHTS_OFF * 1000) / 1000 : mood.chroma;
  return { className: "mood", style: { "--mood-h": mood.hue, "--mood-c": chroma } as React.CSSProperties };
}

/**
 * The room as it looks from the floor: its wallpaper, or a drawing of the room
 * on a plain wall, with whoever is inside standing in it. Decoration, so it
 * carries no words except on a ground of their own, and it looks the same for
 * a room that hides its people whether or not anyone is in there. Where a
 * neighbour makes the card taller, the wall takes the extra height.
 */
export function RoomWall({ officeId, wallpaper: value, sign, door, lightsOff, people }: {
  officeId: string;
  wallpaper: string | null;
  /** The word on the door, or a shared room's whole name. */
  sign: string;
  door?: DoorState;
  lightsOff: boolean;
  /** Only those this viewer may see. */
  people: { identity: string; name: string; avatarUrl?: string | null }[];
}) {
  const presence = usePresence();
  const wallpaper = parseWallpaper(value);
  const more = people.length - MOST_FACES;
  return (
    <div data-room-wall data-lights={lightsOff ? "off" : "on"} className="relative min-h-32 flex-1 overflow-hidden rounded-t-panel border-b border-line bg-canvas">
      <div aria-hidden className={cn(
        "absolute transition-opacity duration-300 motion-reduce:transition-none",
        // Extend photos past the clipped wall so the blur stays solid at the edges.
        wallpaper?.kind === "photo" || wallpaper?.kind === "upload" ? "-inset-3 blur-xs" : "inset-0",
        lightsOff && "opacity-40 saturate-50"
      )}>
        {wallpaper?.kind === "motion" ? (
          <div className="absolute inset-0" style={patternGround(wallpaper.pattern, wallpaper.settings)}>
            <PatternStill pattern={wallpaper.pattern} settings={wallpaper.settings} width={160} height={64} />
          </div>
        ) : wallpaper ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={wallpaper.kind === "photo" ? photoCardAddress(wallpaper.photo.id) : uploadCardAddress(officeId, wallpaper.version)}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            className="absolute inset-0 h-full w-full object-cover"
          />
        ) : (
          <RoomDrawing sign={sign} door={door} className="absolute inset-x-0 bottom-0 mx-auto w-full max-w-90 overflow-visible" />
        )}
      </div>
      {people.length > 0 ? (
        // Beside each other, never stacked: an overlapped face covers the
        // previous face's presence dot. Past two they step down a size, so four fit.
        <div data-in-room className="absolute inset-x-3 bottom-3 flex items-end justify-center gap-2">
          <AnimatePresence initial={false}>
            {people.slice(0, MOST_FACES).map((person) => (
              <motion.span key={person.identity} initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.8 }}
                transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }} className="inline-flex rounded-sm ring-2 ring-surface">
                <PresenceAvatar
                  size={people.length > 2 ? "lg" : "xl"}
                  name={person.name}
                  seed={person.identity}
                  avatarUrl={person.avatarUrl}
                  status={presence.statusOf(person.identity)}
                  ring="ring-surface"
                />
              </motion.span>
            ))}
          </AnimatePresence>
          {more > 0 ? <span className="annot rounded-xs bg-surface px-1.5 py-0.5 text-ink-2">+{more}</span> : null}
        </div>
      ) : null}
    </div>
  );
}
