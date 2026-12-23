"use client";

import { useState } from "react";
import { ImageIcon, UserPlus } from "lucide-react";
import type { DoorState } from "@/lib/doors";
import { statusWords } from "@/lib/presence";
import { cn } from "@/lib/utils";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { usePresence } from "@/components/presence/presence-provider";
import { InviteButton, InviteMemberToRoomDialog } from "./invite-member-to-room-dialog";
import { DRAWING_FLOOR, DRAWING_HEIGHT, RoomDrawing } from "./room-drawing";
import type { RoomPerson } from "./use-room-people";

/** How many people are offered by name; everyone else is one press further. */
const AROUND_LIMIT = 5;

/** What to expect of the door while you sit here, in words. */
export function doorWords(door: DoorState | undefined, isMine: boolean): { title: string; detail: string } {
  if (door && isMine) {
    if (door === "ask") return { title: "People knock first", detail: "You’ll hear a knock, and choose whether to let them in." };
    if (door === "closed") return { title: "Your door is shut", detail: "Nobody can walk in or knock until you open it." };
    return { title: "Your door is open", detail: "Anyone can walk in, and you’ll hear them arrive." };
  }
  return { title: "You’re the first one here", detail: "You’ll hear it when someone walks in." };
}

/**
 * A room with only you in it. It used to be one tile with your own initials the
 * size of the screen. It is the room now, with you in it, what your door says,
 * and who is around to ask in.
 */
export function AloneInRoom({ sign, door, isMine, cameraOn, self, hasWallpaper, people, currentUserId, workspaceId, workspaceSlug, officeId, officeName, onWallpaper }: {
  sign: string;
  door?: DoorState;
  isMine: boolean;
  cameraOn: boolean;
  /** You, drawn by the call: your camera, or your picture. */
  self: React.ReactNode;
  /** The picture on the wall stands in for the drawing. */
  hasWallpaper: boolean;
  /** Everyone in the workspace, or null until they have been read. */
  people: RoomPerson[] | null;
  currentUserId: string;
  workspaceId: string;
  workspaceSlug: string;
  officeId: string;
  officeName: string;
  /** Absent for someone who may not decorate this room. */
  onWallpaper?: (trigger: HTMLElement) => void;
}) {
  const presence = usePresence();
  // One name for this sitting's invites, so a retry never sends twice.
  const [session] = useState(() => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);
  const [asked, setAsked] = useState<string[]>([]);
  // Do not disturb means "not to be pulled into a room", so they are not offered here.
  const around = (people ?? []).filter((person) => person.id !== currentUserId && presence.statusOf(person.id) === "online");
  const known = people !== null && presence.loaded;
  const words = doorWords(door, isMine);

  return (
    <div data-alone-in-room className="flex min-h-full flex-col gap-4 lg:flex-row">
      <div className={cn("flex min-w-0 flex-1 flex-col items-center justify-end", !hasWallpaper && "overflow-hidden rounded-panel border border-line bg-surface")}>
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

      <section aria-label="While you’re alone here" className="shrink-0 self-stretch rounded-panel border border-line bg-surface p-5 lg:w-80 lg:self-start">
        <h3 className="text-base font-semibold text-ink">{words.title}</h3>
        <p className="mt-1 text-sm leading-6 text-ink-2">{words.detail}</p>

        <h4 className="annot annot-caps mt-5 border-t border-line pt-4 text-ink-3">Around now</h4>
        {around.length > 0 ? (
          <ul className="mt-2 space-y-1">
            {around.slice(0, AROUND_LIMIT).map((person) => (
              <li key={person.id} className="flex items-center gap-3 py-1.5">
                <PresenceAvatar name={person.name} seed={person.id} avatarUrl={person.avatarUrl} status="online" ring="ring-surface" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-ink">{person.name}</p>
                  <p className="truncate text-xs text-ink-2">{presence.callOf(person.id) ? `In ${presence.callOf(person.id)}` : statusWords("online", presence.lineOf(person.id))}</p>
                </div>
                <InviteButton officeId={officeId} memberId={person.id} memberName={person.name} session={session} label="Ask in"
                  sent={asked.includes(person.id)} onSent={(id) => setAsked((sent) => [...sent, id])} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm leading-6 text-ink-2">
            {known ? "Nobody else is online. Ask anyway and they’ll get a message with the way here." : "Looking for people…"}
          </p>
        )}
        <div className="mt-3 flex flex-col items-start gap-1">
          <InviteMemberToRoomDialog workspaceId={workspaceId} workspaceSlug={workspaceSlug} officeId={officeId} officeName={officeName}>
            <button type="button" className="inline-flex min-h-8 items-center gap-1.5 text-sm font-medium text-accent-text underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-accent-text">
              <UserPlus aria-hidden className="h-4 w-4" />
              {around.length > 0 ? "Ask someone else" : "Ask someone who’s away"}
            </button>
          </InviteMemberToRoomDialog>
          {onWallpaper ? (
            <button type="button" data-alone-wallpaper onClick={(event) => onWallpaper(event.currentTarget)}
              className="inline-flex min-h-8 items-center gap-1.5 text-sm font-medium text-accent-text underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-accent-text">
              <ImageIcon aria-hidden className="h-4 w-4" />
              {hasWallpaper ? "Change the wallpaper" : "Hang a wallpaper"}
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}
