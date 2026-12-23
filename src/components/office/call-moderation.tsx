"use client";

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MicOff, PhoneOff } from "lucide-react";
import { moderateParticipant, type ModerationAction } from "@/actions/call-moderation";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { userIdFromIdentity } from "@/lib/livekit";

/** Someone in a call, as the surface that drew them knows them. */
export interface PersonInCall {
  officeId: string;
  identity: string;
  name: string;
  micOn: boolean;
}

interface CallModeration {
  /** Whether there is anything to offer for this person: never for yourself. */
  canActOn: (identity: string) => boolean;
  /** Right-click: the menu for this person, at the pointer. */
  openMenu: (event: { clientX: number; clientY: number; preventDefault: () => void }, person: PersonInCall) => void;
  act: (action: ModerationAction, person: PersonInCall) => Promise<void>;
}

/** Null for everyone but an instance admin; the server checks again. */
const CallModerationContext = createContext<CallModeration | null>(null);
export function useCallModeration(): CallModeration | null {
  return useContext(CallModerationContext);
}

/** How long "Muted Sam." stays up. */
const RESULT_MS = 5000;

/**
 * What an instance admin can do to someone in a call, from wherever that
 * person is listed or drawn: mute or disconnect. One menu for the whole app, so opening it inside a tile never reaches the tile's own
 * click.
 */
export function CallModerationProvider({ canModerate, currentUserId, children }: {
  canModerate: boolean; currentUserId: string; children: ReactNode;
}) {
  // `opener` is where the keyboard was: the menu hangs off a point, which cannot take it back.
  const [menu, setMenu] = useState<{ x: number; y: number; person: PersonInCall; opener: HTMLElement | null } | null>(null);
  const [result, setResult] = useState<{ text: string } | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(null), RESULT_MS);
    return () => window.clearTimeout(timer);
  }, [result]);

  const canActOn = useCallback((identity: string) => userIdFromIdentity(identity) !== currentUserId, [currentUserId]);
  const openMenu = useCallback<CallModeration["openMenu"]>((event, person) => {
    if (!canActOn(person.identity)) return;
    event.preventDefault();
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMenu({ x: event.clientX, y: event.clientY, person, opener });
  }, [canActOn]);
  const act = useCallback<CallModeration["act"]>(async (action, person) => {
    try {
      const done = await moderateParticipant(action, person.officeId, userIdFromIdentity(person.identity));
      setResult({ text: done.success ? done.message : done.error });
    } catch {
      setResult({ text: "That did not go through. Try again." });
    }
  }, []);

  const value = canModerate ? { canActOn, openMenu, act } : null;
  return (
    <CallModerationContext.Provider value={value}>
      {children}
      {value && menu ? (
        // Keyed by the point, so a second right-click moves the menu there.
        <DropdownMenu key={`${menu.x}:${menu.y}`} open modal={false} onOpenChange={(open: boolean) => { if (!open) setMenu(null); }}>
          {createPortal(
            <DropdownMenuTrigger asChild>
              <span aria-hidden className="pointer-events-none fixed h-0 w-0" style={{ left: menu.x, top: menu.y }} />
            </DropdownMenuTrigger>,
            document.body,
          )}
          <DropdownMenuContent
            align="start"
            aria-label={`Actions for ${menu.person.name}`}
            className="min-w-48"
            onCloseAutoFocus={(event: Event) => { event.preventDefault(); menu.opener?.focus({ preventScroll: true }); }}
          >
            <DropdownMenuLabel className="max-w-60 truncate">{menu.person.name}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {menu.person.micOn ? (
              <DropdownMenuItem onSelect={() => act("mute", menu.person)}><MicOff aria-hidden />Mute</DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={() => act("disconnect", menu.person)} className="text-shut focus:text-shut">
              <PhoneOff aria-hidden />Disconnect
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {value && result ? (
        <p role="status" data-moderation-result
          className="pointer-events-none fixed left-1/2 top-4 z-50 -translate-x-1/2 rounded-row border border-line bg-surface px-3 py-2 text-[13px] text-ink shadow-pop">
          {result.text}
        </p>
      ) : null}
    </CallModerationContext.Provider>
  );
}
