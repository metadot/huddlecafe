"use client";

import { useId, useState } from "react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { EMPTY_DRAFT, chatDraftKey, useChatPanel } from "./chat-panel";
import { useCallModeration } from "@/components/office/call-moderation";
import type { ModerationAction } from "@/actions/call-moderation";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { usePresence } from "@/components/presence/presence-provider";
import { PRESENCE_LABEL } from "@/lib/presence";
import { MessageCircle, Send, Loader2, Volume2 } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";

interface UserProfilePopupProps {
  children: React.ReactNode;
  user: {
    id: string;
    name: string;
    email?: string;
    avatarUrl?: string | null;
  };
  currentUserId?: string;
  /** The room this person is sitting in, when the caller knows it and the way there. */
  voiceRoom?: { name: string; workspaceName?: string; href: string } | null;
  /**
   * For an owner or admin: the rooms this person can be moved to (only ones
   * they could walk into themselves) and how. The keyboard and screen-reader
   * path to dragging their row onto a room.
   */
  moveTo?: { rooms: { id: string; title: string }[]; onMove: (officeId: string) => void };
  /**
   * The call they are in, for an instance admin's Mute and Disconnect: the
   * keyboard and touch path to right-clicking them.
   */
  inCall?: { officeId: string; micOn: boolean };
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
}

export function UserProfilePopup({
  children,
  user,
  currentUserId,
  voiceRoom,
  moveTo,
  inCall,
  side = "right",
  align = "start",
}: UserProfilePopupProps) {
  const chat = useChatPanel();
  const presence = usePresence();
  const moderation = useCallModeration();
  const inputId = useId();
  const target = { kind: "person" as const, id: user.id, workspaceId: chat.directoryWorkspace?.id ?? null };
  const draft = chat.drafts[chatDraftKey(target)] ?? EMPTY_DRAFT;
  const message = draft.text;
  const isSending = !!draft.attempt?.pending;
  const [navigationError, setNavigationError] = useState<string | null>(null);
  const sendError = draft.attempt?.error ?? navigationError;
  const [isOpen, setIsOpen] = useState(false);
  const [isNavigating, setIsNavigating] = useState(false);
  const [moveChoice, setMoveChoice] = useState<string | null>(null);
  // The room picked, or the first on offer; a room that stopped being one
  // falls back rather than being sent.
  const moveTarget = moveTo?.rooms.find((room) => room.id === moveChoice)?.id ?? moveTo?.rooms[0]?.id ?? null;

  const isOwnProfile = currentUserId === user.id;
  const person = inCall && !isOwnProfile && moderation?.canActOn(user.id)
    ? { officeId: inCall.officeId, identity: user.id, name: user.name, micOn: inCall.micOn } : null;
  const moderate = (action: ModerationAction) => {
    if (!person) return;
    void moderation?.act(action, person);
    setIsOpen(false);
  };
  const status = presence.statusOf(user.id);
  const line = presence.lineOf?.(user.id) ?? null;
  // The caller who listed this person under a room knows that room and the
  // way there; presence only knows the name.
  const room = voiceRoom?.name ?? presence.callOf(user.id);

  const handleSendMessage = async () => {
    const body = message.trim();
    if (!body || body.length > 4000 || isSending) return;
    setNavigationError(null);
    const result = await chat.sendDraft(target);
    if (result.success) setIsOpen(false);
  };

  const handleOpenChat = async () => {
    setIsNavigating(true);
    setNavigationError(null);
    try {
      if (await chat.openDM(user.id)) setIsOpen(false);
      else setNavigationError("Could not open this conversation. Please try again.");
    } finally { setIsNavigating(false); }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      handleSendMessage();
    }
  };

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent side={side} align={align} className="w-[20rem] overflow-hidden border-line bg-surface p-0 shadow-pop">
        {/* A band of brand colour, so the card reads as a profile, not a menu */}
        <div className="h-14 bg-accent" />

        <div className="px-4 pb-3">
          <div className="-mt-8 mb-2.5">
            <span className="inline-block rounded-sm ring-4 ring-surface">
              <PresenceAvatar
                size="xl"
                name={user.name}
                seed={user.id}
                avatarUrl={user.avatarUrl}
                status={status}
                ring="ring-surface"
              />
            </span>
          </div>
          <h3 className="truncate text-[17px] font-semibold tracking-[-0.01em] text-ink">{user.name}</h3>
          {/* How they are, where an address used to sit: their line first, then where they are. */}
          {line ? (
            <p data-status-line className="mt-0.5 break-words text-[13px] leading-5 text-ink-2">
              {line.emoji ? <span aria-hidden className="mr-1">{line.emoji}</span> : null}
              {line.text}
            </p>
          ) : null}
          <p className={cn("mt-1 text-[11px] font-medium", room ? "text-open" : "text-ink-3")}>
            {room ? `In ${room}` : PRESENCE_LABEL[status]}
          </p>
        </div>

        {room ? (
          <div className="mx-3 rounded-row bg-raised p-3">
            <p className="annot annot-caps text-ink-3">In voice</p>
            <p className="mt-1.5 flex items-center gap-1.5 text-[13px] font-medium text-ink">
              <Volume2 aria-hidden className="h-4 w-4 shrink-0 text-ink-2" />
              <span className="truncate">{room}</span>
            </p>
            {voiceRoom?.workspaceName ? (
              <p className="mt-0.5 truncate pl-5.5 text-[12px] text-ink-3">in {voiceRoom.workspaceName}</p>
            ) : null}
            {voiceRoom ? (
              <Button
                asChild
                variant="secondary"
                className="mt-2.5 h-9 w-full justify-center rounded-row bg-surface text-[13px] font-medium text-ink hover:bg-raised-hover"
              >
                <Link href={voiceRoom.href} onClick={() => setIsOpen(false)}>
                  Go to {room}
                </Link>
              </Button>
            ) : null}
            {moveTo && moveTarget ? (
              <div className="mt-2.5 flex gap-2">
                <select
                  aria-label={`Move ${user.name} to`}
                  value={moveTarget}
                  onChange={(event) => setMoveChoice(event.target.value)}
                  className="h-9 min-w-0 flex-1 rounded-row border border-line bg-surface px-2 text-[13px] text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
                >
                  {moveTo.rooms.map((option) => (
                    <option key={option.id} value={option.id}>{option.title}</option>
                  ))}
                </select>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    moveTo.onMove(moveTarget);
                    setIsOpen(false);
                  }}
                  className="h-9 shrink-0 rounded-row bg-surface px-3 text-[13px] font-medium text-ink hover:bg-raised-hover"
                >
                  Move
                </Button>
              </div>
            ) : null}
            {person ? (
              <div className="mt-2.5 flex gap-2">
                {person.micOn ? (
                  <Button type="button" variant="secondary" onClick={() => moderate("mute")}
                    className="h-9 min-w-0 flex-1 rounded-row bg-surface px-3 text-[13px] font-medium text-ink hover:bg-raised-hover">
                    Mute
                  </Button>
                ) : null}
                <Button type="button" variant="secondary" onClick={() => moderate("disconnect")}
                  className="h-9 min-w-0 flex-1 rounded-row bg-surface px-3 text-[13px] font-medium text-shut hover:bg-raised-hover">
                  Disconnect
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="mt-3 border-t border-line" />

        {isOwnProfile ? (
          <p className="px-4 py-3 text-center text-[12px] text-ink-3">This is you</p>
        ) : (
          <div className="space-y-2.5 p-3">
            <Button
              variant="secondary"
              className="h-9 w-full justify-center gap-2 rounded-row bg-raised text-[13px] font-medium text-ink hover:bg-raised-hover"
              onClick={handleOpenChat}
              disabled={isNavigating}
            >
              {isNavigating ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <MessageCircle className="h-4 w-4" />
              )}
              Open conversation
            </Button>

            {sendError ? <p role="status" className="text-[12px] leading-5 text-ink-2">{sendError} Your draft is preserved.</p> : null}
            <label htmlFor={inputId} className="sr-only">Message {user.name} · Private</label>
            <div className="flex items-end gap-1.5 rounded-row border border-line bg-raised p-1.5 focus-within:border-accent-text/60 focus-within:ring-2 focus-within:ring-accent-text/25">
              <Textarea id={inputId} maxLength={4000} disabled={isSending} rows={1}
                placeholder={`Message ${user.name}`}
                value={message}
                onChange={(e) => { chat.editDraft(target, e.target.value); setNavigationError(null); }}
                onKeyDown={handleKeyDown}
                className="chat-quick-input h-9 min-h-9 max-h-32 min-w-0 flex-1 resize-y border-0 bg-transparent px-1.5 py-1.5 text-[13px] text-ink placeholder:text-ink-3 focus-visible:ring-0 md:text-[13px]"
              />
              <Button
                size="icon"
                onClick={handleSendMessage}
                disabled={!message.trim() || isSending}
                aria-label={`Send private message to ${user.name}`}
                className="h-8 w-8 shrink-0 rounded-row bg-accent text-accent-ink hover:bg-accent-hover disabled:bg-raised disabled:text-ink-3 disabled:opacity-100"
              >
                {isSending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
              </Button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
