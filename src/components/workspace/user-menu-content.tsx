"use client";

import { useState, useSyncExternalStore } from "react";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { signOut } from "@/actions/auth";
import {
  chatSoundsMuted,
  setChatSoundsMuted,
  subscribeToChatSounds,
} from "@/lib/audio/chat-sounds";
import { disablePush, enablePush, releasePush, type PushState } from "@/lib/push/client";
import { usePushState } from "@/components/push/push-prompt";
import Link from "next/link";
import { LogOut, ShieldCheck } from "lucide-react";

// Why the switch cannot be flipped, or what it is doing, under its label.
const PUSH_HINT: Partial<Record<PushState, string>> = {
  install: "Add Huddle Cafe to your Home Screen to get these",
  denied: "Blocked in your browser's site settings",
  working: "Updating…",
};

interface UserMenuContentProps {
  name: string;
  email: string;
  /** Whether to offer Instance settings: only to the install's admins. */
  instanceAdmin?: boolean;
}

/**
 * The signed-in user's menu: who they are, whether chat makes a sound or
 * sends notifications, Instance settings for the install's admins, and Sign
 * out. Shared by the workspace rail and the voice panel.
 */
export function UserMenuContent({ name, email, instanceAdmin = false }: UserMenuContentProps) {
  // The preference lives in this browser; the server always renders "on".
  const muted = useSyncExternalStore(subscribeToChatSounds, chatSoundsMuted, () => false);
  const push = usePushState();
  const [pushError, setPushError] = useState<string | null>(null);
  const pushHint = pushError ?? PUSH_HINT[push];

  return (
    <DropdownMenuContent side="right" align="end" className="w-60">
      <DropdownMenuLabel>
        <div className="flex flex-col">
          <span>{name}</span>
          <span className="text-xs font-normal text-muted-foreground">{email}</span>
        </div>
      </DropdownMenuLabel>
      <DropdownMenuSeparator />
      <DropdownMenuCheckboxItem
        checked={!muted}
        onCheckedChange={(checked) => setChatSoundsMuted(!checked)}
        onSelect={(event) => event.preventDefault()}
      >
        Chat sounds
      </DropdownMenuCheckboxItem>
      {push === "unsupported" ? null : <DropdownMenuCheckboxItem
        checked={push === "on"}
        disabled={push === "install" || push === "denied" || push === "working"}
        // The browser's permission prompt needs this click as its gesture.
        onCheckedChange={async (checked) => { setPushError(null); setPushError(await (checked ? enablePush() : disablePush())); }}
        onSelect={(event) => event.preventDefault()}
      >
        <div className="flex flex-col">
          <span>Message notifications</span>
          <span className="text-xs font-normal text-muted-foreground">{pushHint ?? "When Huddle Cafe isn't open"}</span>
        </div>
      </DropdownMenuCheckboxItem>}
      <DropdownMenuSeparator />
      {instanceAdmin ? (
        <DropdownMenuItem asChild>
          <Link href="/admin">
            <ShieldCheck className="mr-2 h-4 w-4" />
            Instance settings
          </Link>
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        onClick={async () => { await releasePush().catch(() => {}); await signOut(); }}
        className="text-shut focus:text-shut"
      >
        <LogOut className="mr-2 h-4 w-4" />
        Sign out
      </DropdownMenuItem>
    </DropdownMenuContent>
  );
}
