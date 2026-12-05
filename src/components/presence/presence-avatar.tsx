"use client";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { PRESENCE_DOT, PRESENCE_LABEL, type VisiblePresence } from "@/lib/presence";
import { avatarTint, initials } from "@/lib/avatar";
import { cn } from "@/lib/utils";

/** A standalone status dot, for rows that already show a face. */
export function PresenceDot({
  status,
  className,
  ring = "ring-surface",
}: {
  status: VisiblePresence;
  className?: string;
  /** The colour the dot is cut out of, so it reads as a hole in the avatar. */
  ring?: string;
}) {
  // The offline dot is hollow (see PRESENCE_DOT), so its centre is the ground
  // the dot is cut out of — the same colour the ring names. Without this the
  // centre would be the avatar's photo showing through the outline. Spelled
  // out so Tailwind's scanner sees every fill it has to generate.
  const ground =
    ring === "ring-raised" ? "bg-raised" : ring === "ring-canvas" ? "bg-canvas" : "bg-surface";
  return (
    <span
      role="img"
      aria-label={PRESENCE_LABEL[status]}
      className={cn(
        "block rounded-full ring-2 transition-colors duration-200", // design-allow: a status light is round
        status === "offline" ? cn(PRESENCE_DOT[status], ground) : PRESENCE_DOT[status],
        ring,
        className
      )}
    />
  );
}

interface PresenceAvatarProps {
  name: string;
  seed: string;
  avatarUrl?: string | null;
  status?: VisiblePresence;
  size?: "sm" | "md" | "lg" | "xl";
  /** The surface the avatar sits on, so the dot's cut-out matches it. */
  ring?: string;
  className?: string;
}

const SIZES = {
  sm: { avatar: "h-7 w-7", text: "text-[11px]", dot: "h-2.5 w-2.5 -bottom-px -right-px" },
  md: { avatar: "h-9 w-9", text: "text-[12px]", dot: "h-3 w-3 -bottom-0.5 -right-0.5" },
  lg: { avatar: "h-11 w-11", text: "text-[14px]", dot: "h-3.5 w-3.5 -bottom-0.5 -right-0.5" },
  // The floor, where faces are the main event.
  xl: { avatar: "h-14 w-14", text: "text-[17px]", dot: "h-4 w-4 bottom-0 right-0" },
};

export function PresenceAvatar({
  name,
  seed,
  avatarUrl,
  status,
  size = "md",
  ring = "ring-surface",
  className,
}: PresenceAvatarProps) {
  const dimensions = SIZES[size];
  return (
    <span className={cn("relative inline-flex shrink-0", className)}>
      <Avatar aria-hidden className={cn(dimensions.avatar, "rounded-sm")}>
        <AvatarImage src={avatarUrl ?? undefined} alt="" />
        <AvatarFallback style={avatarTint(seed)} className={cn("avatar-tint font-semibold text-ink", dimensions.text)}>
          {initials(name)}
        </AvatarFallback>
      </Avatar>
      {status ? <PresenceDot status={status} ring={ring} className={cn("absolute", dimensions.dot)} /> : null}
    </span>
  );
}
