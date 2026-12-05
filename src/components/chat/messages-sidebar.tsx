"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Loader2, MessageCircle, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AnimatedBadge } from "@/components/motion/animated";
import { Input } from "@/components/ui/input";
import { TypingDots, conversationPath, useChatPanel } from "./chat-panel";
import { PushPrompt } from "@/components/push/push-prompt";
import { useDrawerHidden, useNavDrawer } from "@/components/layout/nav-drawer";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { usePresence } from "@/components/presence/presence-provider";
import { getChatWorkspaceMembers } from "@/actions/office-messages";
import type { ChatPerson } from "@/actions/messages";
import { daysAgoLabel, mergeChatPeople } from "@/lib/chat-recency";
import { createPollGate } from "@/lib/poll-gate";
import { statusWords, type VisiblePresence } from "@/lib/presence";
import { cn } from "@/lib/utils";

/**
 * The Messages column. It stands where a workspace's room list stands, and
 * holds one list, not two: everyone in the workspace, with your recent
 * chats folded in at the top. A person you have chatted with carries the
 * age of that chat ("3 days ago") and links to its page; a person you
 * have never chatted with shows no age, and choosing them starts the
 * conversation. There is no separate picker to navigate to and back from.
 */
export function MessagesSidebar({ workspaceSlug }: { workspaceSlug?: string } = {}) {
  // Off the screen in the closed drawer: visible to nobody, so not tabbable.
  const drawerHidden = useDrawerHidden();
  return (
    <div
      data-messages-sidebar
      data-nav-column
      inert={drawerHidden}
      className="flex w-64 shrink-0 flex-col border-r border-line bg-surface"
    >
      <MessagesList workspaceSlug={workspaceSlug} />
    </div>
  );
}

type Line = { text: string; emoji: string | null };

/** One person in the list: face, name, how they are, trailing slot. */
function PersonRow({ person, status, line, selected, unread, lastChat, busy, disabled, label, href, onClick, trailing, typing }: {
  person: ChatPerson; status: VisiblePresence; line?: Line | null;
  selected?: boolean; unread?: number;
  lastChat?: string | null;
  busy?: boolean; disabled?: boolean; label: string; href?: string; onClick?: () => void; trailing?: ReactNode; typing?: boolean;
}) {
  const className = cn("group flex min-h-12 w-full items-center gap-2.5 rounded-row px-2 py-1.5 text-left transition-colors",
    "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-text disabled:opacity-50",
    selected ? "bg-raised" : "hover:bg-raised-hover");
  // Under the name: typing, else how they are (never their address; the
  // email is for search only).
  let supporting: ReactNode;
  if (typing) {
    supporting = <span className="flex items-center gap-1.5 truncate text-[12px] leading-4 text-accent-text"><TypingDots />typing…</span>;
  } else {
    supporting = <span className={cn("block truncate text-[12px] leading-4", line ? "text-ink-2" : "text-ink-3")}>{statusWords(status, line)}</span>;
  }
  const body = <>
    <PresenceAvatar name={person.name} seed={person.id} avatarUrl={person.avatarUrl} status={status}
      ring={selected ? "ring-raised" : "ring-surface"} />
    <span className="min-w-0 flex-1">
      <span className={cn("block truncate text-[13px] leading-5 text-ink", unread ? "font-bold" : "font-semibold")}>{person.name}</span>
      {supporting}
    </span>
    {lastChat ? <span aria-hidden className="annot shrink-0 text-ink-3">{lastChat}</span> : null}
    {unread ? <AnimatedBadge value={unread > 99 ? "99+" : unread} className="shrink-0 items-center justify-center rounded-xs bg-accent px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-accent-ink" /> : null}
    {trailing}
  </>;
  if (href) {
    return <Link href={href} data-chat-recipient aria-label={label} aria-current={selected ? "page" : undefined} className={className}>{body}</Link>;
  }
  return <button type="button" data-chat-recipient onClick={onClick} aria-label={label}
    aria-current={selected ? "true" : undefined} aria-busy={busy} disabled={disabled} className={className}>{body}</button>;
}

/**
 * The workspace directory, kept fresh while the column is on screen.
 * State is tagged with the workspace it answers to: after a switch the
 * previous workspace's people are never shown as this one's, not even
 * while the new directory loads or when it fails.
 */
function useColleagues(workspaceId: string | null, retryKey: number) {
  const [state, setState] = useState<{ workspaceId: string | null; people: ChatPerson[]; loading: boolean; error: string | null }>(
    { workspaceId, people: [], loading: !!workspaceId, error: null });
  useEffect(() => {
    if (!workspaceId) return;
    let cancelled = false;
    let stopped = false;
    const gate = createPollGate();
    const load = async () => {
      if (cancelled || stopped || document.visibilityState !== "visible") return;
      const token = gate.begin();
      if (token === null) return;
      try {
        const result = await getChatWorkspaceMembers(workspaceId);
        if (cancelled || !gate.isCurrent(token)) return;
        if (result.success) setState({ workspaceId, people: result.data, loading: false, error: null });
        else {
          stopped = ["FORBIDDEN", "NOT_FOUND", "UNAUTHENTICATED"].includes(result.code);
          if (stopped) window.clearInterval(timer);
          setState((previous) => ({ workspaceId, people: stopped || previous.workspaceId !== workspaceId ? [] : previous.people, loading: false, error: result.error }));
        }
      } catch { if (!cancelled && gate.isCurrent(token)) setState((previous) => ({ workspaceId, people: previous.workspaceId === workspaceId ? previous.people : [], loading: false, error: "The colleague directory could not be loaded. Please try again." })); }
      finally { gate.end(token); }
    };
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    const resume = () => { void load(); };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => { cancelled = true; window.clearInterval(timer); window.removeEventListener("focus", resume); document.removeEventListener("visibilitychange", resume); };
  }, [workspaceId, retryKey]);
  return state;
}

function MessagesList({ workspaceSlug }: { workspaceSlug?: string }) {
  const chat = useChatPanel();
  const presence = usePresence();
  const pathname = usePathname();
  const drawer = useNavDrawer();
  const [query, setQuery] = useState("");
  const [retry, setRetry] = useState(0);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const workspace = chat.directoryWorkspace;
  const directoryState = useColleagues(workspace?.id ?? null, retry);
  // People, loading and error only count while they answer to this workspace.
  const directory = directoryState.workspaceId === (workspace?.id ?? null)
    ? directoryState
    : { people: [], loading: !!workspace, error: null };

  const needle = query.trim().toLocaleLowerCase();
  const rows = mergeChatPeople(workspace ? directory.people : [], chat.recents)
    .filter((row) => `${row.person.name} ${row.person.email}`.toLocaleLowerCase().includes(needle))
    .filter((row) => !unreadOnly || row.unreadCount > 0);

  return <>
    <div className="shrink-0 border-b border-line px-3 py-3">
      <h2 data-chat-heading tabIndex={-1} className="truncate rounded-sm text-[15px] font-semibold tracking-[-0.01em] text-ink focus-visible:outline-2 focus-visible:outline-accent-text">
        Messages
      </h2>
      <div className="mt-0.5 flex items-center justify-between gap-2">
        <p className="truncate text-[11px] text-ink-3">
          {chat.totalUnread
            ? `${chat.totalUnread} unread`
            : "Private, one to one"}
        </p>
        <span className="flex shrink-0 items-center gap-1.5">
          <span aria-hidden className="text-[11px] font-medium text-ink-2">Unread</span>
          <button
            type="button"
            role="switch"
            aria-checked={unreadOnly}
            aria-label="Show unread only"
            onClick={() => setUnreadOnly((value) => !value)}
            className={cn(
              "flex h-5 w-9 shrink-0 items-center rounded-sm px-0.5 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text active:scale-[0.96]",
              unreadOnly ? "bg-accent" : "bg-raised hover:bg-raised-hover",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "h-4 w-4 rounded-xs transition-transform duration-150",
                unreadOnly ? "translate-x-4 bg-accent-ink" : "translate-x-0 bg-ink-3",
              )}
            />
          </button>
        </span>
      </div>
      <div className="relative mt-2.5">
        <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-3" />
        <label htmlFor="chat-colleague-search" className="sr-only">Search colleagues</label>
        <Input id="chat-colleague-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search by name or email"
          className="h-9 rounded-row border-line bg-raised pl-8 text-[13px] text-ink placeholder:text-ink-3 focus-visible:ring-accent-text md:text-[13px]" />
      </div>
      {!workspace ? <p className="mt-2 text-[12px] leading-5 text-ink-3">You are not in a workspace yet. Your existing conversations are still here.</p> : null}
      {chat.navigationError ? <p role="status" className="mt-2 text-[12px] leading-5 text-ink-2">{chat.navigationError}</p> : null}
    </div>
    <section className="chat-recents flex min-h-0 flex-1 flex-col" aria-label="Messages">
      {chat.summaryError ? <div role="status" className="mx-2 mt-2 rounded-row border border-line bg-raised px-3 py-2 text-[12px] leading-5 text-ink-2">
        <p>{chat.summaryError}</p>
        <Button variant="secondary" className="mt-2 h-8 bg-raised text-[12px] text-ink hover:bg-raised-hover" onClick={chat.retryUnread}>Retry</Button>
      </div> : null}
      {directory.error ? <div role="status" className="mx-2 mt-2 rounded-row border border-line bg-raised px-3 py-2 text-[12px] leading-5 text-ink-2">
        <p>{directory.error}</p>
        <Button variant="secondary" className="mt-2 h-8 bg-raised text-[12px] text-ink hover:bg-raised-hover" onClick={() => setRetry((value) => value + 1)}>Retry</Button>
      </div> : null}
      {/* Once there is someone to hear from, offer to hear from them while away. */}
      {chat.recents.length ? <div className="pt-2"><PushPrompt /></div> : null}
      {/* Clear of the fixed user bar at the column's foot, like the room list. */}
      <div className="chat-recent-scroll min-h-0 flex-1 overflow-y-auto px-2 pt-2 [padding-bottom:calc(var(--voice-panel-height,4.5rem)+0.5rem)]">
        {!rows.length && (directory.loading || chat.summaryLoading) ? <p role="status" className="px-2 py-3 text-[12px] text-ink-3">Loading…</p> : null}
        {!rows.length && !directory.loading && !chat.summaryLoading && !directory.error && !chat.summaryError ? <p className="px-2 py-4 text-[12px] leading-5 text-ink-3">{needle
          ? "No matching colleagues. Try another name or email."
          : unreadOnly
            ? "No unread messages. You're all caught up."
            : "There are no other colleagues in this workspace yet."}</p> : null}
        {rows.map((row) => {
          const lastChat = daysAgoLabel(row.lastMessageAt);
          const typing = row.conversationId
            ? chat.typistsFor({ kind: "dm", id: row.conversationId }).length > 0
            : false;
          const status = presence.statusOf(row.person.id);
          const line = presence.lineOf?.(row.person.id) ?? null;
          // The aria-label is the row's whole name, so it says what the row shows.
          const label = `${row.person.name}, ${statusWords(status, line)}${typing ? ", typing" : ""}${row.unreadCount ? `, ${row.unreadCount} unread` : ""}${lastChat ? `, last chat ${lastChat.toLowerCase()}` : ""}`;
          if (row.conversationId) {
            // A thread links through its own workspace; a pre-scoping one
            // keeps its legacy address wherever this list is shown.
            const href = row.workspaceId && workspaceSlug
              ? conversationPath(workspaceSlug, row.conversationId)
              : `/chat/${encodeURIComponent(row.conversationId)}`;
            return <PersonRow key={row.conversationId} person={row.person} status={status} line={line}
              // The resolved id as well as the path: an old alias link renders
              // this conversation under a URL that does not name it.
              selected={chat.visibleDM === row.conversationId || pathname === href}
              unread={row.unreadCount} typing={typing} lastChat={lastChat}
              label={label}
              href={href} />;
          }
          return <PersonRow key={row.person.id} person={row.person} status={status} line={line}
            label={label} busy={chat.openingDM === row.person.id} disabled={!!chat.openingDM}
            onClick={() => void chat.openDM(row.person.id).then((opened) => { if (opened) drawer.setOpen(false); })}
            trailing={chat.openingDM === row.person.id
              ? <Loader2 aria-hidden className="h-4 w-4 shrink-0 animate-spin text-ink-3 motion-reduce:animate-none" />
              : <MessageCircle aria-hidden className="h-4 w-4 shrink-0 text-ink-3 opacity-0 transition-opacity group-hover:opacity-100" />} />;
        })}
        {chat.hasMoreRecents ? <Button variant="ghost" className="mt-1 h-9 w-full text-[12px] text-ink-2 hover:bg-raised-hover hover:text-ink" disabled={chat.summaryLoading} onClick={chat.loadMoreRecents}>{chat.summaryLoading ? "Loading…" : "Load older conversations"}</Button> : null}
      </div>
    </section>
  </>;
}
