"use client";

import { Button } from "@/components/ui/button";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { usePresence } from "@/components/presence/presence-provider";
import { PRESENCE_LABEL } from "@/lib/presence";
import { Hash, Lock, X } from "lucide-react";
import type { ChatTarget } from "./chat-panel";

interface ChatHeaderProps {
  target: ChatTarget;
  /** Given by the floating room-chat panel, which can be put away. */
  onClose?: () => void;
}

export function ChatHeader({ target, onClose }: ChatHeaderProps) {
  const presence = usePresence();
  const name = target.kind === "office" ? target.name : target.person.name;
  const status = target.kind === "dm" ? presence.statusOf(target.person.id) : "offline";
  const room = target.kind === "dm" ? presence.callOf(target.person.id) : null;
  const line = target.kind === "dm" ? presence.lineOf?.(target.person.id) ?? null : null;
  return (
    <header className="chat-thread-header flex shrink-0 items-center gap-2.5 border-b border-line bg-surface px-3 py-2.5">
      {target.kind === "dm" ? (
        <PresenceAvatar name={name} seed={target.person.id} avatarUrl={target.person.avatarUrl} status={status} />
      ) : (
        <span aria-hidden className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm border border-line bg-raised">
          <Hash className="h-4 w-4 text-ink-3" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <h2 tabIndex={-1} data-chat-heading className="truncate rounded-sm text-[14px] font-semibold leading-5 tracking-[-0.01em] text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text">{name}</h2>
        {target.kind === "dm" ? (
          <p className="flex items-center gap-1.5 truncate text-[11px] leading-4 text-ink-3">
            <Lock aria-hidden className="h-3 w-3 shrink-0" />
            <span className="truncate">
              Private · {room ? `In ${room}` : PRESENCE_LABEL[status]}
              {line ? ` · ${line.emoji ? `${line.emoji} ` : ""}${line.text}` : null}
            </span>
          </p>
        ) : (
          <p className="truncate text-[11px] leading-4 text-ink-3">Everyone in {target.workspaceName} can read this</p>
        )}
      </div>
      {onClose ? <Button variant="ghost" size="icon" onClick={onClose}
        aria-label="Close room chat"
        className="h-8 w-8 shrink-0 text-ink-3 hover:bg-raised hover:text-ink">
        <X aria-hidden className="h-4 w-4" />
      </Button> : null}
    </header>
  );
}
