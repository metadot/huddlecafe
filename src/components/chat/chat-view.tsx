"use client";

import { WorkspaceRecovery } from "@/components/workspace/workspace-state-provider";
import { useWorkspaceState, useWorkspaceUnavailable } from "@/components/workspace/workspace-state-store";
import { WorkspaceStateNotice } from "@/components/workspace/workspace-state-notice";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChatHeader } from "./chat-header";
import { ChatInput } from "./chat-input";
import { ChatMessageList } from "./chat-message-list";
import { Button } from "@/components/ui/button";
import { deleteMessage, editMessage, getMessages, markConversationAsRead,
  type ChatFailure, type ChatResult, type MessageChange, type MessageWithSender } from "@/actions/messages";
import { deleteOfficeMessage, editOfficeMessage, getOfficeMessages, markOfficeMessagesAsRead } from "@/actions/office-messages";
import { reportTyping } from "@/actions/typing";
import { TYPING_REPORT_MS, typingMessage, type Typist } from "@/lib/typing";
import { playChatSound } from "@/lib/audio/chat-sounds";
import { createPollGate } from "@/lib/poll-gate";
import type { ChatDraft, ChatTarget } from "./chat-panel";

interface ChatViewProps {
  target: ChatTarget;
  draft: ChatDraft;
  onDraftChange: (target: ChatTarget, text: string) => void;
  onSend: (target: ChatTarget) => Promise<ChatResult<MessageWithSender>>;
  onAddImages: (target: ChatTarget, files: File[]) => void;
  onRemoveImage: (target: ChatTarget, key: string) => void;
  onRefreshUnread: () => Promise<void>;
  onTerminal: (key: string, failure: ChatFailure) => void;
  onRetryTarget: (key: string) => void;
  terminalError?: string;
  /** Put the thread away. The room-chat panel is the only thing that can be. */
  onClose?: () => void;
  /** Who is composing in this thread, from the panel's shared poll. */
  typists?: Typist[];
  /** The message box can be typed in; whoever opened this chat decides whether it takes focus. */
  onComposerReady?: (field: HTMLTextAreaElement, openedFrom: Element | null) => void;
}

const terminal = (failure: ChatFailure) => ["FORBIDDEN", "NOT_FOUND", "UNAUTHENTICATED"].includes(failure.code);

/** How many changes to remember for messages a view has not loaded. */
const CHANGES_AHEAD_LIMIT = 500;

/**
 * How many times a copy of a message has changed. It orders two copies of the
 * same message, which `editedAt` cannot: that is stored to the second, so two
 * edits inside one second carry the same time.
 */
const revisionOf = (message: { revision?: number }) => message.revision ?? 0;

/** Three dots and a name, in the strip right above the composer. */
function TypingIndicator({ people }: { people: Typist[] }) {
  const message = typingMessage(people);
  return (
    <p role="status" aria-live="polite"
      className="chat-typing flex shrink-0 items-center gap-1.5 px-3 text-[11px] leading-4 text-ink-3"
      data-typing={message ? "true" : "false"}>
      {message ? (
        <>
          <span aria-hidden className="chat-typing-dots flex items-end gap-[3px]">
            <span /><span /><span />
          </span>
          <span className="truncate">{message}</span>
        </>
      ) : null}
    </p>
  );
}

export function ChatView({ target, draft, onDraftChange, onSend, onAddImages, onRemoveImage, onRefreshUnread, onTerminal,
  onRetryTarget, terminalError, onClose, onComposerReady, typists = [] }: ChatViewProps) {
  const key = `${target.kind}:${target.id}`;
  const name = target.kind === "office" ? target.name : target.person.name;
  const recipient = `To: ${name} · ${target.kind === "office" ? "Room chat" : "Private message"}`;
  const [messages, setMessages] = useState<MessageWithSender[]>([]);
  const [loading, setLoading] = useState(!terminalError);
  const [historyError, setHistoryError] = useState<{ message: string; operation: "refresh" | "older" } | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [visibilityVersion, setVisibilityVersion] = useState(0);
  const [newBatch, setNewBatch] = useState<Map<string, number>>(() => new Map());
  const [jumpRequest, setJumpRequest] = useState<{ id: string; version: number } | null>(null);
  // Whether this reader may withdraw other people's messages here.
  const [canModerate, setCanModerate] = useState(false);
  const workspaceState = useWorkspaceState(target.workspaceId);
  const workspaceLost = useWorkspaceUnavailable(target.workspaceId);
  const workspaceBlocked = workspaceState?.status === "suspended" || workspaceLost;
  const workspaceClosed = workspaceState?.status === "closed";
  const wasBlocked = useRef(false);
  useEffect(() => {
    if (wasBlocked.current && !workspaceBlocked) onRetryTarget(key);
    wasBlocked.current = workspaceBlocked;
  }, [key, onRetryTarget, workspaceBlocked]);
  // A refused edit or deletion, shown in the same strip as a failed refresh.
  const [actionError, setActionError] = useState<string | null>(null);
  // Counted, because dragenter/dragleave fire for every child crossed.
  const [dragDepth, setDragDepth] = useState(0);

  const messageRef = useRef<MessageWithSender[]>([]);
  /**
   * Changes that arrived for messages this view did not have.
   *
   * A page served before a change can still land after it: loading older
   * history runs beside the catch-up poll, and so does a send. Without this,
   * such a page would put back words that were edited, or a message somebody
   * withdrew, and nothing would ever report it again — the watermark has
   * moved past it.
   */
  const changesAhead = useRef(new Map<string, MessageChange>());

  /**
   * Keep the newest thing known about a message, so no response served
   * earlier can put back what it says — whether the change came from the feed
   * or from an edit or deletion made here. Only ever the newest: an older
   * change can have nothing to add, and letting one in would undo the
   * protection. The least recently learned go first when there are too many.
   */
  const remember = useCallback((change: MessageChange) => {
    const known = changesAhead.current.get(change.id);
    if (known && known.revision >= change.revision) return;
    // Re-inserting keeps the map ordered by what was learned last.
    changesAhead.current.delete(change.id);
    changesAhead.current.set(change.id, change);
    while (changesAhead.current.size > CHANGES_AHEAD_LIMIT) {
      const oldest = changesAhead.current.keys().next().value!;
      // Forgetting one leaves a line under which no response can be trusted:
      // a page served before it may carry a message this view can no longer
      // tell has since been edited or withdrawn.
      forgotten.current = Math.max(forgotten.current, changesAhead.current.get(oldest)!.revision);
      changesAhead.current.delete(oldest);
    }
  }, []);
  /**
   * The highest revision whose change has been forgotten. Zero until the
   * store has had to drop one, which takes more changes to messages this view
   * has never loaded than it can hold.
   */
  const forgotten = useRef(0);
  /** Whether a response was served before something this view can no longer reconcile. */
  const tooOld = useCallback((page: { revision?: number }) => (page.revision ?? 0) < forgotten.current, []);
  const initialized = useRef(false);
  const latestCursor = useRef<string | undefined>(undefined);
  // Catching up by cursor can never report a change to a message already held,
  // so each page also asks for everything above the revision last seen.
  const revision = useRef<number | undefined>(undefined);
  const olderCursor = useRef<string | undefined>(undefined);
  const alive = useRef(true);
  const loadingOlderRef = useRef(false);
  const pendingReads = useRef(new Set<string>());
  const displayedRef = useRef<string[]>([]);
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  const lastTypingReport = useRef(0);
  const reportedTyping = useRef(false);

  useLayoutEffect(() => { messageRef.current = messages; }, [messages]);

  const merge = useCallback((incoming: MessageWithSender[]) => {
    if (!incoming.length) return;
    setMessages((previous) => {
      const rows = new Map(previous.map((message) => [message.id, message]));
      for (const message of incoming) {
        // Three things can describe this message: the page that just arrived,
        // the copy already on screen, and a change learned before the message
        // itself. The highest revision is the truth — any older one can only
        // undo it, and nothing would report it again, because the watermark
        // has moved past it.
        const held = rows.get(message.id);
        const ahead = changesAhead.current.get(message.id);
        const arrived = revisionOf(message);
        const onScreen = held ? revisionOf(held) : -1;
        const learned = ahead ? ahead.revision : -1;
        if (learned > onScreen && learned > arrived) {
          if (ahead!.deleted) { rows.delete(message.id); continue; }
          rows.set(message.id, { ...message, content: ahead!.content, editedAt: ahead!.editedAt, revision: ahead!.revision });
        } else if (onScreen > arrived) {
          rows.set(message.id, { ...message, content: held!.content, editedAt: held!.editedAt, revision: held!.revision });
        } else {
          rows.set(message.id, message);
        }
      }
      return [...rows.values()].sort((a, b) => a.sequence - b.sequence);
    });
  }, []);

  const page = useCallback((cursor: string | undefined, direction: "older" | "after") =>
    target.kind === "office"
      ? getOfficeMessages(target.id, cursor, 50, direction, revision.current)
      : getMessages(target.id, cursor, 50, direction, revision.current),
  [target.kind, target.id]);

  /**
   * Apply a page's edits and withdrawals, and move the watermark on.
   *
   * Loading older history runs beside the catch-up poll, so a response can
   * arrive carrying a revision the other one has already passed. Such a page
   * says nothing new, and everything in it is superseded, so it is ignored
   * rather than allowed to put old words back and wind the watermark back
   * with them.
   */
  const applyChanges = useCallback((page: { revision?: number; changed?: MessageChange[] }) => {
    const seen = revision.current ?? 0;
    const reached = page.revision ?? 0;
    if (reached < seen) return false;
    revision.current = reached;
    const changes = page.changed;
    // Whether this page moved the watermark on, which is what tells the
    // catch-up loop there may be more to fetch. Asking again from a revision
    // that did not move could only return the same page.
    const advanced = reached > seen;
    if (!changes?.length) return advanced;
    const gone = new Set(changes.flatMap((change) => change.deleted ? [change.id] : []));
    // A withdrawal is always worth remembering: nothing else can say a
    // message that is no longer on screen must stay off it. An edit to a
    // message this view holds is not — the copy on screen already outranks
    // any page served before it — and remembering those would spend the
    // budget that the withdrawals need.
    const held = new Set(messageRef.current.map((message) => message.id));
    for (const change of changes) {
      if (change.deleted || !held.has(change.id)) remember(change);
    }
    setMessages((previous) => {
      const rows = new Map(previous.map((message) => [message.id, message]));
      for (const change of changes) {
        if (change.deleted) { rows.delete(change.id); continue; }
        const existing = rows.get(change.id);
        // Only what the sender changed: a message's place and its pictures
        // are not part of an edit. An older change than the copy on screen
        // cannot have anything to add.
        if (existing && change.revision > revisionOf(existing)) {
          rows.set(change.id, { ...existing, content: change.content, editedAt: change.editedAt, revision: change.revision });
        }
      }
      return [...rows.values()].sort((a, b) => a.sequence - b.sequence);
    });
    // A withdrawn message is no longer waiting to be read.
    if (gone.size) {
      setNewBatch((previous) => {
        if (![...gone].some((id) => previous.has(id))) return previous;
        const next = new Map(previous);
        for (const id of gone) next.delete(id);
        return next;
      });
    }
    return advanced;
  }, [remember]);

  const failed = useCallback((failure: ChatFailure, operation: "refresh" | "older" = "refresh") => {
    if (terminal(failure)) {
      setMessages([]);
      onTerminal(key, failure);
    } else setHistoryError({ message: failure.error, operation });
  }, [key, onTerminal]);

  useEffect(() => {
    alive.current = true;
    let cancelled = false;
    const gate = createPollGate();
    async function refresh() {
      if (cancelled || workspaceBlocked || terminalError || document.visibilityState !== "visible") return;
      // A refresh that never settles must not wedge the thread behind it:
      // past the gate's stale bound a fresh refresh takes over, and the
      // checks below stop the lost one applying its pages over the new one.
      const token = gate.begin();
      if (token === null) return;
      const initial = !initialized.current;
      if (initial) setLoading(true);
      try {
        if (initial) {
          const result = await page(undefined, "older");
          if (cancelled || !gate.isCurrent(token)) return;
          if (!result.success) { failed(result); return; }
          merge(result.data.messages);
          latestCursor.current = result.data.latestCursor;
          olderCursor.current = result.data.nextCursor;
          applyChanges(result.data);
          setCanModerate(result.data.canModerate);
          setHasOlder(result.data.hasMore);
          initialized.current = true;
        } else {
          // Only this contiguous catch-up cursor advances. A send response can
          // merge its own row, but must never jump over intervening messages.
          let more = true;
          while (more && !cancelled && gate.isCurrent(token) && document.visibilityState === "visible") {
            const result = await page(latestCursor.current, "after");
            if (cancelled || !gate.isCurrent(token)) return;
            if (!result.success) { failed(result); return; }
            // A page landed, so this catch-up is alive: the gate's stale
            // bound runs from here, not from the refresh's start.
            gate.touch(token);
            // A page from before something this view has forgotten cannot be
            // trusted to describe its messages, but its changes are still
            // news. Take those and leave the cursor, so the messages are
            // asked for again once catching up has passed that point —
            // refusing the whole page would stop this thread for good.
            const describesMessages = !tooOld(result.data);
            if (describesMessages) {
              const known = new Set(messageRef.current.map((message) => message.id));
              const incoming = result.data.messages.filter((message) => !message.isOwn && !known.has(message.id));
              if (incoming.length) {
                // One cue per batch, and only once this view has its history:
                // the first page is a transcript, not an arrival.
                playChatSound(document.hasFocus() ? "receive" : "notify");
                setNewBatch((previous) => {
                  const next = new Map(previous);
                  for (const message of incoming) next.set(message.id, message.sequence);
                  return next;
                });
              }
              merge(result.data.messages);
            }
            const caughtUpMore = applyChanges(result.data);
            setCanModerate(result.data.canModerate);
            if (describesMessages && result.data.latestCursor) latestCursor.current = result.data.latestCursor;
            // Keep going while either the messages or the changes are behind.
            more = (describesMessages && result.data.hasMore) || caughtUpMore;
          }
        }
        if (!cancelled && gate.isCurrent(token)) { setHistoryError((previous) => previous?.operation === "older" ? previous : null); setVisibilityVersion((value) => value + 1); }
      } catch {
        if (!cancelled && gate.isCurrent(token)) setHistoryError({ message: "Messages could not be refreshed. Please try again.", operation: "refresh" });
      } finally {
        // Only the refresh that still owns the gate may clear loading; a
        // superseded one leaves it to its successor, which is still loading.
        if (gate.end(token) && !cancelled) setLoading(false);
      }
    }
    refreshRef.current = refresh;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3000);
    const resume = () => { void refresh(); };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      cancelled = true;
      alive.current = false;
      refreshRef.current = null;
      window.clearInterval(timer);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [page, failed, merge, applyChanges, tooOld, terminalError, workspaceBlocked]);

  // Telling the other side you stopped is worth one request; letting the
  // signal expire on its own would leave the dots up for six seconds.
  const announceTyping = useCallback((typing: boolean) => {
    if (workspaceBlocked || workspaceClosed || terminalError) return;
    const now = Date.now();
    if (typing) {
      if (reportedTyping.current && now - lastTypingReport.current < TYPING_REPORT_MS) return;
      reportedTyping.current = true;
      lastTypingReport.current = now;
    } else {
      if (!reportedTyping.current) return;
      reportedTyping.current = false;
    }
    void reportTyping(target.kind, target.id, typing).catch(() => {});
  }, [target.kind, target.id, terminalError, workspaceBlocked, workspaceClosed]);

  useEffect(() => () => {
    if (reportedTyping.current) {
      reportedTyping.current = false;
      void reportTyping(target.kind, target.id, false).catch(() => {});
    }
  }, [target.kind, target.id]);

  const loadOlder = useCallback(async () => {
    if (!olderCursor.current || loadingOlderRef.current || workspaceBlocked || terminalError) return false;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const result = await page(olderCursor.current, "older");
      if (!alive.current) return false;
      if (!result.success) { failed(result, "older"); return false; }
      if (tooOld(result.data)) {
        // Older than something this view has forgotten, so it may describe
        // messages as they were. Its changes are still news and still move
        // the watermark on, which is what lets a later try be trusted; the
        // messages wait, and the cursor stays where it is.
        applyChanges(result.data);
        setHistoryError({ message: "Older messages moved on while they were loading. Please try again.", operation: "older" });
        return false;
      }
      merge(result.data.messages);
      applyChanges(result.data);
      olderCursor.current = result.data.nextCursor;
      setHasOlder(result.data.hasMore);
      setHistoryError((previous) => previous?.operation === "older" ? null : previous);
      return true;
    } catch {
      if (alive.current) setHistoryError({ message: "Older messages could not be loaded. Please try again.", operation: "older" });
      return false;
    } finally {
      loadingOlderRef.current = false;
      if (alive.current) setLoadingOlder(false);
    }
  }, [page, failed, merge, applyChanges, tooOld, terminalError, workspaceBlocked]);

  const onDisplayed = useCallback((ids: string[]) => {
    displayedRef.current = ids;
    if (document.visibilityState !== "visible" || terminalError) return;
    setNewBatch((previous) => {
      if (!ids.some((id) => previous.has(id))) return previous;
      const next = new Map(previous);
      for (const id of ids) next.delete(id);
      return next;
    });
    if (!document.hasFocus()) return;
    const visible = new Set(ids);
    const incoming = messageRef.current.filter((message) => visible.has(message.id) && !message.isOwn && !message.readAt && !pendingReads.current.has(message.id)).slice(0, 100).map((message) => message.id);
    if (!incoming.length) return;
    for (const id of incoming) pendingReads.current.add(id);
    void (async () => {
      try {
        const result = target.kind === "office" ? await markOfficeMessagesAsRead(target.id, incoming) : await markConversationAsRead(target.id, incoming);
        if (!alive.current) return;
        if (!result.success) {
          if (terminal(result)) failed(result);
          else setReadError("Read status could not be updated. Your unread messages are preserved.");
          return;
        }
        const read = new Set(incoming);
        setMessages((previous) => previous.map((message) => read.has(message.id) ? { ...message, readAt: new Date() } : message));
        setReadError(null);
        void onRefreshUnread();
      } catch {
        if (alive.current) setReadError("Read status could not be updated. Your unread messages are preserved.");
      } finally {
        for (const id of incoming) pendingReads.current.delete(id);
      }
    })();
  }, [target.kind, target.id, terminalError, failed, onRefreshUnread]);

  /**
   * A refused edit or deletion. Only a lost sign-in ends the thread: the rest
   * is about one message — it was withdrawn while the editor was open, or was
   * never the caller's to change — so say so and catch up, rather than
   * emptying a transcript whose other messages are fine. Real loss of access
   * is found by the next page poll, which does end the thread.
   */
  const actionFailed = (failure: ChatFailure) => {
    if (failure.code === "UNAUTHENTICATED") { failed(failure); return; }
    setActionError(failure.error);
    void refreshRef.current?.();
  };

  const changeMessage = async (id: string, content: string) => {
    setActionError(null);
    try {
      const result = target.kind === "office"
        ? await editOfficeMessage(target.id, id, content)
        : await editMessage(target.id, id, content);
      if (!alive.current) return false;
      if (!result.success) {
        actionFailed(result);
        return false;
      }
      // Only the words: the row keeps its place, its pictures and its receipt.
      // The revision comes too, or a page served before this edit would
      // outrank it and put the old words back.
      const { content: text, editedAt, revision: edited } = result.data;
      setMessages((previous) => previous.map((message) =>
        // Unless a newer edit arrived while this one was in flight: this
        // answer describes the message as it was, and putting it back would
        // undo words no later poll will report again.
        message.id === id && edited > revisionOf(message)
          ? { ...message, content: text, editedAt, revision: edited }
          : message));
      return true;
    } catch {
      if (alive.current) setActionError("That edit could not be saved. Please try again.");
      return false;
    }
  };

  const removeMessage = async (id: string) => {
    setActionError(null);
    try {
      const result = target.kind === "office"
        ? await deleteOfficeMessage(target.id, id)
        : await deleteMessage(target.id, id);
      if (!alive.current) return false;
      if (!result.success) {
        actionFailed(result);
        return false;
      }
      // Remembered as the change feed would report it, so a page served
      // before this deletion cannot put the message back on its way past.
      remember({ id, deleted: true, revision: result.data.revision });
      setMessages((previous) => previous.filter((message) => message.id !== id));
      setNewBatch((previous) => {
        if (!previous.has(id)) return previous;
        const next = new Map(previous);
        next.delete(id);
        return next;
      });
      // It may have been somebody's unread message.
      void onRefreshUnread();
      return true;
    } catch {
      if (alive.current) setActionError("That message could not be deleted. Please try again.");
      return false;
    }
  };

  const send = async () => {
    const result = await onSend(target);
    announceTyping(false);
    if (!alive.current) return;
    if (result.success) {
      // A send always carries text or pictures, so a committed message that
      // comes back with neither is one this key sent and somebody has since
      // withdrawn. Showing it would put an empty bubble in the transcript.
      if (result.data.content || result.data.images.length) merge([result.data]);
      else void refreshRef.current?.();
    } else if (terminal(result)) failed(result);
  };

  let firstNew: string | undefined;
  let firstSequence = Infinity;
  for (const [id, sequence] of newBatch) if (sequence < firstSequence) { firstSequence = sequence; firstNew = id; }

  const composerDisabled = workspaceClosed || !!terminalError || loading || (!!historyError && !messages.length);
  // Nothing can be added while a send is in flight, so do not invite a drop.
  // A direct-message thread from before workspaces scoped them takes no
  // pictures (nothing to count them against), so it offers no way to add any.
  const takesPictures = target.kind === "office" || target.workspaceId !== null;
  const dropDisabled = composerDisabled || !!draft.attempt?.pending || !takesPictures;
  const carriesFiles = (event: React.DragEvent) => event.dataTransfer.types.includes("Files");

  if (workspaceBlocked) return <WorkspaceRecovery state={workspaceLost ? null : workspaceState} />;

  return (
    <section className="chat-surface chat-thread relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface" aria-label={`${name} ${target.kind === "office" ? "room chat" : "private conversation"}`}
      // Drop anywhere on the thread, not just on the small composer.
      // A file drag is always caught, even when it cannot be taken: otherwise
      // the browser opens the file in place of the app (and any call in it).
      onDragEnter={(event) => { if (!carriesFiles(event)) return; event.preventDefault(); if (!dropDisabled) setDragDepth((depth) => depth + 1); }}
      onDragOver={(event) => { if (!carriesFiles(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = dropDisabled ? "none" : "copy"; }}
      onDragLeave={(event) => { if (carriesFiles(event)) setDragDepth((depth) => Math.max(0, depth - 1)); }}
      onDrop={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        setDragDepth(0);
        if (!composerDisabled && takesPictures) onAddImages(target, [...event.dataTransfer.files]);
      }}>
      {dragDepth > 0 ? <div aria-hidden className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-panel border-2 border-dashed border-accent-text/70 bg-canvas/85 text-[13px] font-medium text-ink">
        Drop images to send to {name}
      </div> : null}
      <ChatHeader target={target} onClose={onClose} />
      {target.workspaceId ? <div className="shrink-0 px-3"><WorkspaceStateNotice workspaceId={target.workspaceId} /></div> : null}
      {terminalError ? <div role="status" className="min-h-0 flex-1 overflow-auto p-4 text-[13px] leading-6 text-ink-2"><p>{terminalError}</p><div className="mt-3 flex flex-wrap gap-2"><Button variant="secondary" className="h-9 bg-raised text-[13px] text-ink hover:bg-raised-hover" onClick={() => onRetryTarget(key)}>Check access again</Button><Link href="/login" className="inline-flex h-9 items-center rounded-row px-3 text-[13px] text-accent-text underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-accent-text">Sign in</Link></div></div> : <>
        {historyError || readError || actionError ? <div role="status" className="chat-feedback flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-raised px-3 py-2 text-[12px] leading-5 text-ink-2"><p className="min-w-0 flex-1">{historyError?.message ?? actionError ?? readError}</p><Button variant="secondary" className="h-8 bg-raised text-[12px] text-ink hover:bg-raised-hover" onClick={() => { if (historyError?.operation === "older") void loadOlder(); else if (historyError) void refreshRef.current?.(); else if (actionError) { setActionError(null); void refreshRef.current?.(); } else onDisplayed(displayedRef.current); }}>Retry</Button></div> : null}
        {historyError && !messages.length && !loading ? <div className="min-h-24 flex-1 p-4 text-[13px] leading-6 text-ink-3">Your conversation will appear when the connection is restored.</div> : <ChatMessageList messages={messages} isLoading={loading} hasMore={hasOlder} onLoadMore={loadOlder} isLoadingMore={loadingOlder}
          onDisplayed={onDisplayed} visibilityVersion={visibilityVersion} layoutVersion={newBatch.size ? 1 : 0} jumpRequest={jumpRequest} label={`Message history with ${name}`}
          onEdit={workspaceClosed ? undefined : changeMessage} onDelete={removeMessage} canModerate={canModerate} />}
        {newBatch.size && firstNew ? <div className="chat-new-row shrink-0 px-3 pb-1 pt-2"><Button variant="secondary" className="h-8 w-full rounded-sm bg-accent text-[12px] font-medium text-accent-ink hover:bg-accent-hover" onClick={() => setJumpRequest((previous) => ({ id: firstNew!, version: (previous?.version ?? 0) + 1 }))}>{newBatch.size} new {newBatch.size === 1 ? "message" : "messages"}</Button></div> : null}
      </>}
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">{newBatch.size ? `${newBatch.size} new ${newBatch.size === 1 ? "message" : "messages"}` : ""}</span>
      {draft.attempt?.error ? <div role="status" className="chat-send-error flex shrink-0 flex-wrap items-center gap-2 border-t border-shut bg-raised px-3 py-2 text-[12px] leading-5 text-ink"><p className="min-w-0 flex-1">Couldn’t send to {name}. {draft.attempt.error}</p><Button variant="secondary" className="h-8 bg-raised text-[12px] text-ink hover:bg-raised-hover" disabled={draft.attempt.pending || !!terminalError || workspaceClosed} onClick={() => void send()}>Retry</Button></div> : null}
      <TypingIndicator people={typists} />
      <ChatInput value={draft.text} onChange={(text) => { onDraftChange(target, text); announceTyping(text.trim().length > 0); }}
        images={draft.images ?? []}
        notice={!takesPictures && draft.images?.length ? "This conversation takes no pictures. Remove them to send." : draft.notice}
        onAddImages={takesPictures ? (files) => onAddImages(target, files) : undefined} onRemoveImage={(key) => onRemoveImage(target, key)}
        onSend={() => void send()} recipient={recipient} pending={draft.attempt?.pending}
        disabled={composerDisabled} onReady={onComposerReady} />
    </section>
  );
}
