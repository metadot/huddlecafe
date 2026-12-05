"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Loader2, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { avatarTint, initials } from "@/lib/avatar";
import { cn } from "@/lib/utils";
import type { MessageWithSender } from "@/actions/messages";
import type { ChatImage } from "@/lib/chat-images";
import { chatImageUrl } from "@/lib/chat-image-upload";
import { motion } from "motion/react";
import { riseVariants } from "@/lib/motion";

interface ChatMessageListProps {
  messages: MessageWithSender[];
  isLoading: boolean;
  hasMore: boolean;
  onLoadMore: () => Promise<boolean>;
  isLoadingMore: boolean;
  onDisplayed: (ids: string[]) => void;
  visibilityVersion: number;
  layoutVersion: number;
  jumpRequest: { id: string; version: number } | null;
  label: string;
  /** Change the words of your own message. Resolves false when it was refused. */
  onEdit?: (id: string, content: string) => Promise<boolean>;
  /** Withdraw a message. Resolves false when it was refused. */
  onDelete?: (id: string) => Promise<boolean>;
  /** Whether the reader may withdraw other people's messages here. */
  canModerate?: boolean;
}

function formatMessageTime(date: Date): string {
  const now = new Date();
  const messageDate = new Date(date);
  const diffDays = Math.floor(
    (now.getTime() - messageDate.getTime()) / (1000 * 60 * 60 * 24)
  );

  if (diffDays === 0) {
    return messageDate.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  } else if (diffDays === 1) {
    return `Yesterday ${messageDate.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    })}`;
  } else if (diffDays < 7) {
    return messageDate.toLocaleDateString([], {
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } else {
    return messageDate.toLocaleDateString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }
}

function formatDateSeparator(date: Date): string {
  const now = new Date();
  const messageDate = new Date(date);
  const diffDays = Math.floor(
    (now.getTime() - messageDate.getTime()) / (1000 * 60 * 60 * 24)
  );

  if (diffDays === 0) {
    return "Today";
  } else if (diffDays === 1) {
    return "Yesterday";
  } else {
    return messageDate.toLocaleDateString([], {
      weekday: "long",
      month: "long",
      day: "numeric",
      year:
        messageDate.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
    });
  }
}

function shouldShowDateSeparator(
  currentMessage: MessageWithSender,
  previousMessage: MessageWithSender | undefined
): boolean {
  if (!previousMessage) return true;

  const currentDate = new Date(currentMessage.createdAt).toDateString();
  const previousDate = new Date(previousMessage.createdAt).toDateString();

  return currentDate !== previousDate;
}

/**
 * Consecutive messages from one person within five minutes read as a single
 * utterance: only the first carries a face, a name and a time.
 */
function startsGroup(
  currentMessage: MessageWithSender,
  previousMessage: MessageWithSender | undefined
): boolean {
  if (!previousMessage) return true;
  if (currentMessage.senderId !== previousMessage.senderId) return true;
  const currentTime = new Date(currentMessage.createdAt).getTime();
  const previousTime = new Date(previousMessage.createdAt).getTime();
  return Math.abs(currentTime - previousTime) > 5 * 60 * 1000;
}

/**
 * Pictures sent with a message. The stored size reserves the space before the
 * bytes arrive, so a thread never jumps as they load; a click opens the full
 * image in its own tab.
 */
function MessageImages({ images, from, own }: { images: ChatImage[]; from: string; own: boolean }) {
  const several = images.length > 1;
  // Several pictures share a two-column grid that narrows with the panel; one
  // keeps its own shape. Either way the space is reserved before it loads.
  return <div className={cn(several ? "grid w-[min(18rem,100%)] grid-cols-2 gap-1" : "flex", own && "ml-auto justify-end")}>
    {images.map((image, index) => {
      const url = chatImageUrl(image.id);
      return <a key={image.id} href={url} target="_blank" rel="noopener"
        aria-label={`Open image ${index + 1}${several ? ` of ${images.length}` : ""} from ${from}`}
        className="block overflow-hidden rounded-panel border border-line bg-raised focus-visible:outline-2 focus-visible:outline-accent-text">
        {/* Served by our own authenticated route; next/image would proxy it for nothing. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt="" loading="lazy" decoding="async" width={image.width} height={image.height}
          style={several ? undefined : { aspectRatio: `${image.width} / ${image.height}` }}
          className={cn("block object-cover", several ? "h-32 w-full" : "h-auto max-h-72 w-auto max-w-[min(18rem,100%)]")} />
      </a>;
    })}
  </div>;
}

function linkedText(content: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of content.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    const start = match.index!;
    let end = match[0].length;
    while (end > 0 && ".,!?;:".includes(match[0][end - 1])) end--;
    let text = match[0].slice(0, end);
    let excessClosers = 0;
    for (const character of text) {
      if (character === ")") excessClosers++;
      else if (character === "(") excessClosers--;
    }
    end = text.length;
    while (excessClosers > 0 && text[end - 1] === ")") { end--; excessClosers--; }
    text = text.slice(0, end);
    try {
      const url = new URL(text);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    } catch { continue; }
    parts.push(content.slice(offset, start));
    parts.push(<a key={`${start}-${text}`} className="chat-link" href={text} target="_blank" rel="noopener noreferrer">{text}<span className="sr-only"> (opens in a new tab)</span></a>);
    offset = start + text.length;
  }
  parts.push(content.slice(offset));
  return parts;
}

/**
 * Editing a message in place. Enter saves and Escape cancels, the same keys
 * the composer uses, so a correction is one line of typing rather than a trip
 * to a dialog. Pictures are not touched: an edit is about the words.
 */
function MessageEditor({ message, onSave, onCancel }: {
  message: MessageWithSender;
  onSave: (content: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [text, setText] = useState(message.content);
  const [saving, setSaving] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  // The words this editor opened on, held as state so it can be read while
  // rendering. Comparing against the live prop instead would let an untouched
  // Save write the old text back over a newer edit made in another tab.
  const [baseline] = useState(message.content);

  useEffect(() => {
    const node = field.current;
    if (!node) return;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  }, []);

  // Changed underneath us, and nothing typed here: show the new words rather
  // than keep offering to save the old ones.
  const changedElsewhere = message.content !== baseline && text === baseline;
  useEffect(() => { if (changedElsewhere) onCancel(); }, [changedElsewhere, onCancel]);

  const save = async () => {
    const content = text.trim();
    // An unchanged message is a cancel, not a pointless write.
    if (content === baseline.trim()) { onCancel(); return; }
    if (!content && !message.images?.length) return;
    setSaving(true);
    if (!await onSave(content)) setSaving(false);
  };

  return (
    <div className="w-[min(22rem,100%)] text-left">
      <Textarea
        ref={field}
        value={text}
        disabled={saving}
        aria-label="Edit your message"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // Mid-composition these keys belong to the input method: Enter
          // confirms a candidate and Escape abandons it, as in the composer.
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") { event.preventDefault(); onCancel(); }
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void save(); }
        }}
        className="min-h-16 resize-none rounded-panel border-line bg-raised text-[14px] leading-6 text-ink"
      />
      <div className="mt-1 flex items-center gap-2">
        <Button type="button" onClick={() => void save()} disabled={saving}
          className="h-8 bg-accent px-3 text-[12px] text-accent-ink hover:bg-accent-hover">
          {saving ? "Saving…" : "Save"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}
          className="h-8 px-3 text-[12px] text-ink-2 hover:bg-raised hover:text-ink">
          Cancel
        </Button>
        <span className="text-[11px] text-ink-3">Enter to save, Escape to cancel</span>
      </div>
    </div>
  );
}

/** Edit and Delete for one message, shown on hover and reachable by keyboard. */
function MessageActions({ canEdit, canDelete, onEdit, onDelete, from }: {
  canEdit: boolean;
  canDelete: boolean;
  onEdit: () => void;
  onDelete: () => void;
  from: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Message from ${from}: more actions`}
          className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xs text-ink-3 opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent-text group-hover/message:opacity-100 data-[state=open]:opacity-100"
        >
          <MoreHorizontal aria-hidden className="h-4 w-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-36">
        {canEdit ? (
          <DropdownMenuItem onSelect={onEdit}>
            <Pencil aria-hidden className="mr-2 h-3.5 w-3.5" />
            Edit
          </DropdownMenuItem>
        ) : null}
        {canDelete ? (
          <DropdownMenuItem onSelect={onDelete} className="text-shut focus:text-shut">
            <Trash2 aria-hidden className="mr-2 h-3.5 w-3.5" />
            Delete
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type Anchor = { id: string; offset: number };

export function ChatMessageList({ messages, isLoading, hasMore, onLoadMore, isLoadingMore,
  onDisplayed, visibilityVersion, layoutVersion, jumpRequest, label,
  onEdit, onDelete, canModerate = false }: ChatMessageListProps) {
  const container = useRef<HTMLDivElement>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  // The id, never a copy of the message: the dialog must show what would
  // actually be withdrawn, not what the message said when it was opened.
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const wasAtBottom = useRef(true);
  const positioned = useRef(false);
  const readingAnchor = useRef<Anchor | null>(null);
  const loadingAnchor = useRef<Anchor | null>(null);

  const captureAnchor = useCallback((): Anchor | null => {
    const node = container.current;
    if (!node) return null;
    const top = node.getBoundingClientRect().top;
    const first = [...node.querySelectorAll<HTMLElement>("[data-message-id]")].find((row) => row.getBoundingClientRect().bottom > top);
    return first ? { id: first.dataset.messageId!, offset: first.getBoundingClientRect().top - top } : null;
  }, []);

  const reportDisplayed = useCallback(() => {
    const node = container.current;
    if (!node || document.visibilityState !== "visible") return;
    const bounds = node.getBoundingClientRect();
    if (bounds.height <= 0 || bounds.width <= 0) return;
    // A transcript may itself be clipped by a short panel or keyboard.
    // Receipts describe the part actually on screen, not its full box.
    const viewport = window.visualViewport;
    const clip = { top: Math.max(bounds.top, viewport?.offsetTop ?? 0),
      bottom: Math.min(bounds.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight)),
      left: Math.max(bounds.left, viewport?.offsetLeft ?? 0),
      right: Math.min(bounds.right, (viewport?.offsetLeft ?? 0) + (viewport?.width ?? window.innerWidth)) };
    for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      const rect = ancestor.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) { clip.top = Math.max(clip.top, rect.top); clip.bottom = Math.min(clip.bottom, rect.bottom); }
      if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) { clip.left = Math.max(clip.left, rect.left); clip.right = Math.min(clip.right, rect.right); }
    }
    const ids = [...node.querySelectorAll<HTMLElement>("[data-message-id]")].filter((row) => {
      const rect = row.getBoundingClientRect();
      return Math.min(rect.bottom, clip.bottom) > Math.max(rect.top, clip.top)
        && Math.min(rect.right, clip.right) > Math.max(rect.left, clip.left);
    }).map((row) => row.dataset.messageId!);
    onDisplayed(ids);
  }, [onDisplayed]);

  const keepPosition = useCallback(() => {
    const node = container.current;
    if (!node) return;
    if (!positioned.current && !isLoading) {
      node.scrollTop = node.scrollHeight;
      positioned.current = true;
    } else {
      const anchor = loadingAnchor.current ?? (!wasAtBottom.current ? readingAnchor.current : null);
      if (anchor) {
        const row = [...node.querySelectorAll<HTMLElement>("[data-message-id]")].find((item) => item.dataset.messageId === anchor.id);
        if (row) node.scrollTop += row.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.offset;
      } else if (wasAtBottom.current) node.scrollTop = node.scrollHeight;
    }
    loadingAnchor.current = null;
    readingAnchor.current = captureAnchor();
    reportDisplayed();
  }, [captureAnchor, isLoading, reportDisplayed]);

  useLayoutEffect(() => { keepPosition(); }, [messages, hasMore, isLoadingMore, layoutVersion, editingId, keepPosition]);
  useEffect(() => { reportDisplayed(); }, [messages, visibilityVersion, reportDisplayed]);
  useEffect(() => {
    const node = container.current;
    if (!node) return;
    const onFocus = () => reportDisplayed();
    const observer = new ResizeObserver(() => keepPosition());
    observer.observe(node);
    window.addEventListener("focus", onFocus);
    window.addEventListener("scroll", onFocus, true);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("scroll", onFocus, true);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [keepPosition, reportDisplayed]);

  useLayoutEffect(() => {
    if (!jumpRequest) return;
    const node = container.current;
    const row = node ? [...node.querySelectorAll<HTMLElement>("[data-message-id]")].find((item) => item.dataset.messageId === jumpRequest.id) : undefined;
    if (node && row) {
      node.scrollTop += row.getBoundingClientRect().top - node.getBoundingClientRect().top;
      wasAtBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
      readingAnchor.current = captureAnchor();
      reportDisplayed();
    }
  }, [jumpRequest, captureAnchor, reportDisplayed]);

  const present = new Set(messages.map((message) => message.id));
  if (editingId && !present.has(editingId)) setEditingId(null);
  if (deletingId && !present.has(deletingId)) { setDeletingId(null); setDeletePending(false); }
  const deleting = messages.find((message) => message.id === deletingId) ?? null;

  const loadOlder = async () => {
    loadingAnchor.current = captureAnchor();
    if (!await onLoadMore()) loadingAnchor.current = null;
  };

  return (
    <div ref={container} role="region" aria-label={label} tabIndex={0}
      className="chat-transcript min-h-0 flex-1 overflow-y-auto px-3 py-3 outline-offset-[-2px] focus-visible:outline-2 focus-visible:outline-accent-text"
      style={{ overflowAnchor: "none" }}
      onScroll={() => {
        const node = container.current;
        if (!node) return;
        wasAtBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
        readingAnchor.current = captureAnchor();
        reportDisplayed();
      }}>
      {isLoading ? <div role="status" className="flex h-full min-h-24 items-center justify-center gap-2 text-[13px] text-ink-3"><Loader2 aria-hidden className="h-4 w-4 animate-spin motion-reduce:animate-none" />Loading messages…</div> : null}
      {!isLoading && !messages.length ? <div className="flex h-full min-h-24 flex-col items-center justify-center gap-1 px-6 text-center">
        <p className="text-[13px] font-semibold text-ink-2">No messages yet</p>
        <p className="text-[12px] leading-5 text-ink-3">Say hello, or drop the link you were about to paste.</p>
      </div> : null}
      {hasMore ? <div className="mb-3 flex justify-center"><Button type="button" variant="ghost" onClick={() => void loadOlder()} disabled={isLoadingMore}
        className="h-8 rounded-sm bg-raised px-3 text-[12px] text-ink-2 hover:bg-raised-hover hover:text-ink">{isLoadingMore ? "Loading older messages…" : "Load older messages"}</Button></div> : null}
      <ol aria-label="Messages in chronological order">
        {messages.map((message, index) => {
          const previous = messages[index - 1];
          const dateBreak = shouldShowDateSeparator(message, previous);
          const opensGroup = dateBreak || startsGroup(message, previous);
          const editing = editingId === message.id;
          // Your own words are yours to change; a room's owner and admins can
          // take anything out of it, but never rewrite it.
          const canEdit = !!onEdit && message.isOwn;
          const canDelete = !!onDelete && (message.isOwn || canModerate);
          return <motion.li layout="position" variants={riseVariants} initial="hidden" animate="visible" key={message.id} className={cn(opensGroup && index > 0 && "mt-3", !opensGroup && "mt-0.5")}>
            {dateBreak ? <div className="mb-3 mt-4 flex items-center gap-3 text-[11px] font-medium text-ink-3 first:mt-0"><span className="h-px flex-1 bg-line" /><span className="shrink-0">{formatDateSeparator(message.createdAt)}</span><span className="h-px flex-1 bg-line" /></div> : null}
            <article data-message-id={message.id} data-own={message.isOwn ? "true" : "false"}
              aria-label={`${message.isOwn ? "You" : message.senderName}, ${formatMessageTime(message.createdAt)}${message.editedAt ? ", edited" : ""}`}
              className={cn("group/message flex items-start gap-2", message.isOwn ? "flex-row-reverse" : "flex-row")}>
              {!message.isOwn ? <div aria-hidden className="w-7 shrink-0">{opensGroup ? <Avatar className="h-7 w-7"><AvatarImage src={message.senderAvatarUrl ?? undefined} /><AvatarFallback style={avatarTint(message.senderId)} className="avatar-tint text-[11px] font-semibold text-ink">{initials(message.senderName)}</AvatarFallback></Avatar> : null}</div> : null}
              <div className={cn("min-w-0 max-w-[85%]", message.isOwn ? "text-right" : "text-left")}>
                {opensGroup ? <div className={cn("mb-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5", message.isOwn && "justify-end")}>
                  <span className="text-[12px] font-semibold text-ink-2">{message.isOwn ? "You" : message.senderName}</span>
                  <time className="text-[11px] tabular-nums text-ink-3" dateTime={new Date(message.createdAt).toISOString()}>{formatMessageTime(message.createdAt)}</time>
                </div> : null}
                {editing ? (
                  <MessageEditor
                    message={message}
                    onCancel={() => setEditingId(null)}
                    onSave={async (content) => {
                      const saved = await onEdit!(message.id, content);
                      if (saved) setEditingId(null);
                      return saved;
                    }}
                  />
                ) : (
                  <>
                    {message.images?.length ? <MessageImages images={message.images} from={message.isOwn ? "you" : message.senderName} own={message.isOwn} /> : null}
                    {message.content ? <div className={cn("inline-block rounded-panel px-3 py-1.5 text-left text-[14px] leading-6",
                      message.isOwn ? "bg-accent text-accent-ink" : "bg-raised text-ink",
                      message.images?.length && "mt-1",
                      // Only the bubble that opens a group points at its speaker.
                      opensGroup && !message.images?.length && (message.isOwn ? "rounded-tr-sm" : "rounded-tl-sm"))}>
                      <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                        {linkedText(message.content)}
                        {message.editedAt ? (
                          <span className="ml-1.5 align-baseline text-[11px] opacity-70"
                            title={`Edited ${formatMessageTime(message.editedAt)}`}>(edited)</span>
                        ) : null}
                      </p>
                    </div> : null}
                  </>
                )}
              </div>
              {!editing && (canEdit || canDelete) ? (
                <MessageActions
                  from={message.isOwn ? "you" : message.senderName}
                  canEdit={canEdit}
                  canDelete={canDelete}
                  onEdit={() => setEditingId(message.id)}
                  onDelete={() => setDeletingId(message.id)}
                />
              ) : null}
            </article>
          </motion.li>;
        })}
      </ol>

      {/* Deleting cannot be undone, so it asks once. */}
      <Dialog open={deleting !== null} onOpenChange={(open) => { if (!open && !deletePending) setDeletingId(null); }}>
        <DialogContent className="bg-surface border-line">
          <DialogHeader>
            <DialogTitle className="text-ink">Delete this message?</DialogTitle>
            <DialogDescription className="text-ink-2">
              {deleting?.isOwn
                ? "It disappears for everyone in this conversation. This cannot be undone."
                : `${deleting?.senderName}'s message disappears for everyone in this room. This cannot be undone.`}
            </DialogDescription>
          </DialogHeader>
          {deleting?.content ? (
            <p className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-panel bg-raised px-3 py-2 text-[13px] leading-6 text-ink-2 [overflow-wrap:anywhere]">
              {deleting.content}
            </p>
          ) : null}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="ghost" disabled={deletePending}
              onClick={() => setDeletingId(null)}
              className="text-ink-2 hover:bg-raised hover:text-ink">
              Cancel
            </Button>
            <Button type="button" disabled={deletePending}
              onClick={async () => {
                if (!deleting) return;
                setDeletePending(true);
                const removed = await onDelete!(deleting.id);
                setDeletePending(false);
                if (removed) setDeletingId(null);
              }}
              variant="destructive">
              {deletePending ? "Deleting…" : "Delete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
