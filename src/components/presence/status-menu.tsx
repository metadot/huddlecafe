"use client";

import { useState, useSyncExternalStore } from "react";
import { Check, Pencil } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PresenceAvatar } from "./presence-avatar";
import { usePresence } from "./presence-provider";
import { StatusLineDialog } from "./status-line-dialog";
import {
  PRESENCE_CHOICES,
  PRESENCE_DOT,
  PRESENCE_LABEL,
  STATUS_DURATIONS,
  untilLabel,
} from "@/lib/presence";
import { cn } from "@/lib/utils";

const subscribeNever = () => () => {};

/**
 * Who you are in the bottom-left bar, and the menu behind it: your status
 * line, and Online, Away, Do not disturb or Invisible, the last three for a
 * while or until you change them.
 */
export function StatusMenu({
  userId,
  userName,
  userAvatarUrl,
}: {
  userId: string;
  userName: string;
  userAvatarUrl: string | null;
}) {
  const presence = usePresence();
  const status = presence.statusOf(userId);
  const line = presence.lineOf(userId);
  // Bumped on every opening so the dialog starts from the line you have now.
  const [dialogKey, setDialogKey] = useState(0);
  const [lineOpen, setLineOpen] = useState(false);
  const [lineError, setLineError] = useState<string | null>(null);

  // The end is read from this browser's storage, which the server render
  // cannot know: shown only once mounted, so hydration matches.
  const mounted = useSyncExternalStore(subscribeNever, () => true, () => false);
  const ends = mounted && presence.preference !== "online" && presence.preferenceUntil !== null
    ? untilLabel(presence.preferenceUntil)
    : null;
  const statusWords = ends ? `${PRESENCE_LABEL[status]} · ${ends}` : PRESENCE_LABEL[status];
  const lineWords = line ? `${line.emoji ? `${line.emoji} ` : ""}${line.text}` : null;

  const editLine = (error: string | null = null) => {
    setLineError(error);
    setDialogKey((key) => key + 1);
    setLineOpen(true);
  };

  // A clear that fails is not silent: the dialog opens with the reason and
  // its own Clear to try again.
  const clearLine = async () => {
    try {
      const result = await presence.setStatusLine(null);
      if (!result.success) editLine(result.error);
    } catch {
      editLine("Your status line could not be cleared. Please try again.");
    }
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`You are ${statusWords}${line ? `, ${line.text}` : ""}. Change your status`}
            className="group flex min-w-0 flex-1 items-center gap-2 rounded-row px-1 py-1 text-left transition-colors hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          >
            <PresenceAvatar
              name={userName}
              seed={userId}
              avatarUrl={userAvatarUrl}
              status={status}
              ring="ring-surface"
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-semibold text-ink">{userName}</span>
              <span className="block truncate text-[11px] text-ink-3 group-hover:text-ink-2">
                {lineWords ?? statusWords}
              </span>
            </span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top" className="w-72">
          <DropdownMenuLabel className="text-[11px] font-medium uppercase tracking-[0.08em] text-ink-3">
            Your status
          </DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => editLine()} className="gap-2.5 py-2 pl-2">
            <span aria-hidden className="flex w-4 shrink-0 justify-center text-[14px] leading-none">
              {line?.emoji ?? <Pencil className="h-3.5 w-3.5 text-ink-3" />}
            </span>
            <span className={cn("min-w-0 flex-1 truncate text-[13px]", line ? "text-ink" : "text-ink-2")}>
              {line ? line.text : "Set a status line…"}
            </span>
          </DropdownMenuItem>
          {line ? (
            <DropdownMenuItem
              onSelect={() => void clearLine()}
              className="py-1.5 pl-8 text-[12px] text-ink-3"
            >
              Clear status line
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          {PRESENCE_CHOICES.map((choice) => {
            const current = presence.preference === choice.value;
            const row = (
              <>
                <span
                  aria-hidden
                  className={cn(
                    "mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full", // design-allow: a status light is round
                    choice.value === "invisible" ? PRESENCE_DOT.offline : PRESENCE_DOT[choice.value]
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium text-ink">
                    {choice.label}
                    {current ? <span className="sr-only"> (current)</span> : null}
                  </span>
                  <span className="block text-[11px] leading-4 text-ink-3">
                    {current && ends ? ends.replace(/^until/, "Until") : choice.hint}
                  </span>
                </span>
                {current ? <Check aria-hidden className="mt-1 h-3.5 w-3.5 shrink-0 text-accent-text" /> : null}
              </>
            );
            if (choice.value === "online") {
              return (
                <DropdownMenuItem
                  key={choice.value}
                  onSelect={() => presence.setPreference("online")}
                  className="items-start gap-2.5 py-2 pl-2"
                >
                  {row}
                </DropdownMenuItem>
              );
            }
            return (
              <DropdownMenuSub key={choice.value}>
                <DropdownMenuSubTrigger className="items-start gap-2.5 py-2 pl-2">{row}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-44">
                  {STATUS_DURATIONS.map((duration) => (
                    <DropdownMenuItem
                      key={duration.label}
                      onSelect={() => presence.setPreference(choice.value, duration.ms)}
                      className="text-[13px]"
                    >
                      {duration.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            );
          })}
          {presence.preference === "online" && status === "idle" ? (
            <>
              <DropdownMenuSeparator />
              <p className="px-2 py-1.5 text-[11px] leading-4 text-ink-3">
                Shown as Away because this tab has been idle.
              </p>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <StatusLineDialog
        key={dialogKey}
        open={lineOpen}
        onOpenChange={setLineOpen}
        current={line}
        onSave={presence.setStatusLine}
        initialError={lineError}
      />
    </>
  );
}
