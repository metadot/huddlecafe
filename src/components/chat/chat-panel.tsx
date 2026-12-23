"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { MessageCircle, X, Hash } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ChatView } from "./chat-view";
import { getConversationsWithUnread, getOrCreateConversation, getWorkspaceDmUnread, sendMessage, sendDirectMessage,
  type ChatFailure, type ChatPerson, type ChatResult, type ConversationWithParticipant, type MessageWithSender } from "@/actions/messages";
import { getOfficeUnreadCount, sendOfficeMessage } from "@/actions/office-messages";
import { getVisibleTyping, type TypingFeed } from "@/actions/typing";
import { TYPING_POLL_MS, type Typist } from "@/lib/typing";
import { playChatSound } from "@/lib/audio/chat-sounds";
import { UnreadTitle } from "./unread-title";
import { subscribeToWaitingKnocks, waitingKnocks } from "@/lib/knock-count";
import { chatImageProblem, CHAT_IMAGES_PER_MESSAGE, discardChatImage, uploadChatImage } from "@/lib/chat-image-upload";
import { focusComposer } from "@/lib/composer-focus";
import { cn } from "@/lib/utils";
import { workspacePath } from "@/lib/slug";
import { createPollGate } from "@/lib/poll-gate";

export type OfficeTarget = { kind: "office"; id: string; name: string; workspaceId: string; workspaceName: string };
export type ChatTarget = OfficeTarget | { kind: "dm"; id: string; person: ChatPerson; workspaceId?: string | null };
type DraftTarget = ChatTarget | { kind: "person"; id: string; workspaceId?: string | null };
/**
 * Drafts are per person *per workspace*: the same colleague has a thread in
 * every workspace you share, and a draft written in one must never surface
 * — or send — in another. Callers that know the thread's workspace say so;
 * the rest share the "any" bucket.
 */
export function chatDraftKey(target: DraftTarget) {
  if (target.kind === "office") return `office:${target.id}`;
  return `person:${target.workspaceId ?? "any"}:${target.kind === "dm" ? target.person.id : target.id}`;
}
/** Where a private conversation lives: its own page, beside the Messages column. */
export const messagesPath = (workspaceSlug: string) => workspacePath(workspaceSlug, "chat");
export const conversationPath = (workspaceSlug: string, conversationId: string) =>
  workspacePath(workspaceSlug, "chat", encodeURIComponent(conversationId));
/** Whether a path is one of the private-message pages, scoped or legacy. */
export const isMessagesPath = (pathname: string) =>
  pathname === "/chat" || pathname.startsWith("/chat/") || /^\/workspace\/[^/]+\/chat(\/|$)/.test(pathname);
/**
 * An image in the composer. It uploads as soon as it is added, so `id` is set
 * once the server has it; `preview` is a local URL for the thumbnail.
 */
export type DraftImage = { key: string; id?: string; preview: string; status: "uploading" | "ready" | "failed"; error?: string };
export type ChatDraft = { text: string; revision: number; images?: DraftImage[]; notice?: string;
  /** Person drafts only: the workspace the draft was written in, so sending resolves there, not wherever the person has wandered since. */
  workspaceId?: string;
  attempt?: { id: string; body: string; images: string[]; revision: number; pending: boolean; error?: string } };
export const EMPTY_DRAFT: ChatDraft = { text: "", revision: 0 };
type WorkspaceOption = { id: string; name: string; slug: string };
type OfficeInput = { id: string; name: string; workspaceId: string };
/** The threads on screen, so an arrival in one is left to its own, quieter cue. */
type WatchedThreads = { dm: string | null; office: string | null };

interface ChatContextValue {
  user: ChatPerson; workspaces: WorkspaceOption[];
  /** Whether the room-chat panel is on screen. Private messages are a page. */
  open: boolean; office: OfficeTarget | null;
  drafts: Record<string, ChatDraft>; deniedTargets: Record<string, string>;
  /** Every private conversation, newest first: what the Messages column lists. */
  recents: ConversationWithParticipant[];
  totalUnread: number; /** Unread private messages per workspace, for the rail avatars. Room chat never counts. */ unreadByWorkspace: Record<string, number>; officeUnread: number; officeSummaryError: string | null; summaryLoading: boolean; summaryError: string | null; hasMoreRecents: boolean;
  navigationError: string | null; openingDM: string | null; focusVersion: number;
  /** The conversation on screen, as the page resolved it: an alias URL does not name it. */
  visibleDM: string | null;
  /** Who is composing, anywhere this person can see. Polled once for the app. */
  typing: TypingFeed;
  typistsFor: (target: { kind: "office" | "dm"; id: string }) => Typist[];
  /** The workspace whose colleagues the picker lists: the one last looked at. */
  directoryWorkspace: WorkspaceOption | null;
  /** An explicitly visited workspace; the directory's first-workspace fallback is not a visit. */
  lastVisitedWorkspaceId: string | null;
  /** Pending remembered-thread restores yield to a newer explicit DM navigation. */
  dmNavigationVersion: () => number;
  openOffice: (office?: OfficeInput, opener?: HTMLElement) => void;
  /** Resolve the conversation with someone in a workspace and open its page. A push click may name the thread's workspace by its URL. */
  openDM: (personId: string, url?: string) => Promise<boolean>;
  /** Forget a conversation this person has changed their mind about opening. */
  cancelOpenDM: () => void;
  close: () => void;
  reportConnectedOffice: (office: OfficeInput) => void; reportDisconnectedOffice: (officeId: string) => void;
  /** The conversation page telling the provider which thread it is showing. */
  reportVisibleDM: (conversationId: string | null) => void;
  editDraft: (target: DraftTarget, text: string) => void;
  /** Pasted, dropped or picked files; each starts uploading at once. */
  addImages: (target: DraftTarget, files: File[]) => void;
  removeImage: (target: DraftTarget, key: string) => void;
  sendDraft: (target: DraftTarget) => Promise<ChatResult<MessageWithSender>>;
  refreshUnread: () => Promise<void>; retryUnread: () => void; loadMoreRecents: () => void;
  denyTarget: (key: string, failure: ChatFailure) => void; retryTarget: (key: string) => void;
}
const ChatContext = createContext<ChatContextValue | null>(null);

export function useChatPanel() {
  const context = useContext(ChatContext);
  if (!context) throw new Error("Chat components require ChatPanelProvider");
  return context;
}

export function ChatPanelProvider({ user, workspaces, children }: { user: ChatPerson; workspaces: WorkspaceOption[]; children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [panelOpen, setPanelOpen] = useState(false);
  /**
   * Room chat belongs to a room, and private messages now have pages of their
   * own, so the panel stands down on one rather than floating a second
   * conversation over the one being read. It is derived rather than closed in
   * an effect, which also means the panel is still there on the way back to
   * the floor, as it is across every other navigation.
   */
  const messagesPage = isMessagesPath(pathname);
  const open = panelOpen && !messagesPage;
  const [office, setOffice] = useState<OfficeTarget | null>(null);
  const [callOfficeId, setCallOfficeId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  const [deniedTargets, setDeniedTargets] = useState<Record<string, string>>({});
  const [recents, setRecents] = useState<ConversationWithParticipant[]>([]);
  const [totalUnread, setTotalUnread] = useState(0);
  const [unreadByWorkspace, setUnreadByWorkspace] = useState<Record<string, number>>({});
  const [officeSummary, setOfficeSummary] = useState<{ officeId: string; count: number; error: string | null } | null>(null);
  const officeUnread = officeSummary && officeSummary.officeId === office?.id ? officeSummary.count : 0;
  const officeSummaryError = officeSummary && officeSummary.officeId === office?.id ? officeSummary.error : null;
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [hasMoreRecents, setHasMoreRecents] = useState(false);
  const [openingDM, setOpeningDM] = useState<string | null>(null);
  const [navigationError, setNavigationError] = useState<string | null>(null);
  const [focusVersion, setFocusVersion] = useState(0);
  const [typing, setTyping] = useState<TypingFeed>({ dm: {}, office: {} });
  const officeRef = useRef<OfficeTarget | null>(null);
  const workspaceRef = useRef(workspaces);
  const draftRef = useRef<Record<string, ChatDraft>>({});
  // The workspace Messages currently answers to, for callbacks defined before it is derived.
  const directoryRef = useRef<WorkspaceOption | null>(null);
  const openRef = useRef(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const openRequest = useRef(0);
  const pathRef = useRef(pathname);
  const desiredRecents = useRef(20);
  const summaryGate = useRef(createPollGate());
  const summaryQueued = useRef(false);
  const summaryBlocked = useRef(false);
  const blockedOffice = useRef<string | null>(null);
  const mounted = useRef(true);
  const previousOpen = useRef(false);
  // null until the first summary lands: existing unread is history, not news.
  const knownUnread = useRef<{ byConversation: Map<string, number>; office: number } | null>(null);
  // The threads on screen, so their arrivals are left to the open view's own,
  // quieter cue instead of being announced twice.
  const watchedThread = useRef<WatchedThreads>({ dm: null, office: null });
  useEffect(() => { workspaceRef.current = workspaces; }, [workspaces]);
  useEffect(() => { pathRef.current = pathname; }, [pathname]);

  const storeDraft = useCallback((key: string, draft: ChatDraft) => {
    const next = { ...draftRef.current, [key]: draft };
    draftRef.current = next;
    setDrafts(next);
  }, []);

  const denyTarget = useCallback((key: string, failure: ChatFailure) => {
    if (!["FORBIDDEN", "NOT_FOUND", "UNAUTHENTICATED"].includes(failure.code)) return;
    if (key.startsWith("office:")) {
      blockedOffice.current = key.slice(7);
      setOfficeSummary((previous) => previous?.officeId === key.slice(7) ? null : previous);
    }
    setDeniedTargets((previous) => previous[key] === failure.error ? previous : { ...previous, [key]: failure.error });
  }, []);
  const retryTarget = useCallback((key: string) => {
    if (key === `office:${blockedOffice.current}`) blockedOffice.current = null;
    setDeniedTargets((previous) => { const next = { ...previous }; delete next[key]; return next; });
  }, []);

  const refreshUnread = useCallback(async function refresh() {
    if (!mounted.current || summaryBlocked.current || document.visibilityState !== "visible") return;
    // A refresh that never settles must not wedge every later one behind
    // it: past the gate's stale bound a fresh refresh takes over, and the
    // lost one's token stops its late answer being applied.
    const token = summaryGate.current.begin();
    if (token === null) { summaryQueued.current = true; return; }
    setSummaryLoading(true);
    const selectedOffice = officeRef.current;
    let officeArrivals: number | null = null;
    try {
      const officeRequest = selectedOffice && selectedOffice.id !== blockedOffice.current ? getOfficeUnreadCount(selectedOffice.id) : Promise.resolve(null);
      // The workspace this refresh answers to, resolved from the path first:
      // directoryRef only catches up in an effect, so it can still name the
      // workspace the person just left.
      const scopeForPath = () => {
        const slug = pathRef.current.match(/^\/workspace\/([^/]+)/)?.[1];
        return (workspaceRef.current.find((workspace) => workspace.slug === slug)
          ?? directoryRef.current
          ?? workspaceRef.current[0])?.id;
      };
      const scopedWorkspaceId = scopeForPath();
      // A refresh that lands after a workspace switch must not install the
      // old workspace's threads; drop it and let the queued re-run answer
      // for the workspace now on screen.
      const stale = () => scopeForPath() !== scopedWorkspaceId;
      const firstRequest = scopedWorkspaceId
        ? getConversationsWithUnread(undefined, Math.min(100, desiredRecents.current), scopedWorkspaceId)
        : Promise.resolve({ success: true as const, data: { conversations: [], totalUnread: 0, nextCursor: undefined as string | undefined } });
      // Pre-scoping threads have no workspace; they ride along in their own
      // bucket so their unread still counts and they stay listed.
      const legacyRequest = getConversationsWithUnread(undefined, Math.min(100, desiredRecents.current), null);
      const [first, officeResult, legacyResult] = await Promise.allSettled([firstRequest, officeRequest, legacyRequest]);
      if (stale()) { summaryQueued.current = true; return; }
      if (!mounted.current || !summaryGate.current.isCurrent(token)) return;
      // Pages are landing, so this refresh is alive: the gate's stale
      // bound runs from here, not from the refresh's start.
      summaryGate.current.touch(token);
      if (selectedOffice && officeRef.current?.id === selectedOffice.id && (officeResult.status === "rejected" || officeResult.value)) {
        if (officeResult.status === "fulfilled" && officeResult.value?.success) {
          officeArrivals = officeResult.value.data.unreadCount;
          setOfficeSummary({ officeId: selectedOffice.id, count: officeResult.value.data.unreadCount, error: null });
        } else if (officeResult.status === "fulfilled" && officeResult.value && !officeResult.value.success && ["FORBIDDEN", "NOT_FOUND", "UNAUTHENTICATED"].includes(officeResult.value.code)) {
          denyTarget(`office:${selectedOffice.id}`, officeResult.value);
        } else {
          const error = officeResult.status === "fulfilled" && officeResult.value && !officeResult.value.success
            ? officeResult.value.error : "Office unread status could not be refreshed. Please try again.";
          setOfficeSummary((previous) => ({ officeId: selectedOffice.id, count: previous?.officeId === selectedOffice.id ? previous.count : 0, error }));
        }
      }
      if (first.status === "rejected") { setSummaryError("Recent conversations could not be loaded. Please try again."); return; }
      if (!first.value.success) {
        if (first.value.code === "UNAUTHENTICATED") {
          summaryBlocked.current = true;
          setRecents([]);
          setTotalUnread(0);
          setHasMoreRecents(false);
        }
        setSummaryError(first.value.error);
        return;
      }
      let page = first.value.data;
      const collected = [...page.conversations];
      // A failed legacy bucket never sinks the workspace's own list.
      const legacy = legacyResult.status === "fulfilled" && legacyResult.value.success
        ? legacyResult.value.data : { conversations: [], totalUnread: 0 };
      collected.push(...legacy.conversations);
      const total = page.totalUnread + legacy.totalUnread;
      while (page.nextCursor && collected.length < desiredRecents.current && document.visibilityState === "visible") {
        const next = await getConversationsWithUnread(page.nextCursor, Math.min(100, desiredRecents.current - collected.length), scopedWorkspaceId);
        if (!mounted.current || !summaryGate.current.isCurrent(token)) return;
        if (stale()) { summaryQueued.current = true; return; }
        if (!next.success) { setSummaryError(next.error); return; }
        summaryGate.current.touch(token);
        page = next.data;
        collected.push(...page.conversations);
      }
      let legacyCursor = legacyResult.status === "fulfilled" && legacyResult.value.success
        ? legacyResult.value.data.nextCursor : undefined;
      while (legacyCursor && collected.length < desiredRecents.current && document.visibilityState === "visible") {
        const nextLegacy = await getConversationsWithUnread(legacyCursor, Math.min(100, desiredRecents.current - collected.length), null);
        if (!mounted.current || !summaryGate.current.isCurrent(token)) return;
        if (stale()) { summaryQueued.current = true; return; }
        if (!nextLegacy.success) break;
        summaryGate.current.touch(token);
        collected.push(...nextLegacy.data.conversations);
        legacyCursor = nextLegacy.data.nextCursor;
      }
      if (document.visibilityState !== "visible") return;
      setRecents([...new Map(collected.map((conversation) => [conversation.id, conversation])).values()]);
      // Announce only what arrived somewhere this person is not reading. The
      // open thread has its own, quieter cue; counting it here too would make
      // a focused conversation the loudest thing in the app.
      const office = officeArrivals ?? knownUnread.current?.office ?? 0;
      const byConversation = new Map(collected.map((conversation) => [conversation.id, conversation.unreadCount]));
      const previous = knownUnread.current;
      if (previous) {
        // Always leave an open thread's arrival to its own view, which picks
        // receive or notify by focus. Gating on focus here made an unfocused
        // window play notify twice for one message.
        const watched = watchedThread.current;
        const elsewhere = [...byConversation].some(([id, count]) =>
          count > (previous.byConversation.get(id) ?? 0) && watched.dm !== id);
        const officeElsewhere = office > previous.office
          && !(selectedOffice && watched.office === selectedOffice.id);
        if (elsewhere || officeElsewhere) playChatSound("notify");
      }
      knownUnread.current = { byConversation, office };
      setTotalUnread(total);
      setHasMoreRecents(!!page.nextCursor || !!legacyCursor);
      setSummaryError(null);
    } catch { if (mounted.current && summaryGate.current.isCurrent(token)) setSummaryError("Recent conversations could not be loaded. Please try again."); }
    finally {
      // Only the refresh that still owns the gate clears the loading state
      // and drains the queue; a superseded one leaves both to its successor.
      if (summaryGate.current.end(token)) {
        if (mounted.current) setSummaryLoading(false);
        if (summaryQueued.current) { summaryQueued.current = false; void refresh(); }
      }
    }
  }, [denyTarget]);
  const retryUnread = useCallback(() => { summaryBlocked.current = false; void refreshUnread(); }, [refreshUnread]);

  // Composer previews are blob URLs that live until the document does unless
  // released. Strict Mode and Fast Refresh unmount and remount at once, so wait
  // a tick and let go only if this shell did not come back (sign-out did it).
  useEffect(() => () => {
    setTimeout(() => {
      if (mounted.current) return;
      for (const draft of Object.values(draftRef.current)) {
        for (const image of draft.images ?? []) {
          URL.revokeObjectURL(image.preview);
          // Uploaded but never sent: nobody will send it now.
          if (image.id) discardChatImage(image.id);
        }
      }
      // An upload still in flight now finds its image gone and discards it.
      draftRef.current = {};
    }, 0);
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refreshUnread();
    const timer = window.setInterval(() => void refreshUnread(), 5000);
    const resume = () => { void refreshUnread(); };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [refreshUnread]);

  // The conversation page reports itself rather than being read off the
  // pathname: the URL may be a legacy alias, while unread counts are keyed by
  // the conversation it resolved to, and a URL that failed to load has no view
  // to play the quieter cue in its place.
  const [visibleDM, setVisibleDM] = useState<string | null>(null);
  const reportVisibleDM = useCallback((conversationId: string | null) => { setVisibleDM(conversationId); }, []);
  useEffect(() => {
    watchedThread.current = { dm: visibleDM, office: open && office ? office.id : null };
  }, [open, office, visibleDM]);

  useEffect(() => {
    let cancelled = false;
    const gate = createPollGate();
    const load = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      const token = gate.begin();
      if (token === null) return;
      try {
        const result = await getVisibleTyping();
        if (!cancelled && gate.isCurrent(token) && result.success) setTyping(result.data);
      } catch {
        // A hint that fails to load is simply absent.
      } finally {
        gate.end(token);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), TYPING_POLL_MS);
    const resume = () => { void load(); };
    document.addEventListener("visibilitychange", resume);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, []);
  // The rail's per-workspace badges: one grouped count, polled like typing.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      try {
        const result = await getWorkspaceDmUnread();
        if (!cancelled && result.success) setUnreadByWorkspace(result.data);
      } catch { /* a badge that fails to load is simply stale */ }
    };
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    const resume = () => { void load(); };
    document.addEventListener("visibilitychange", resume);
    return () => { cancelled = true; window.clearInterval(timer); document.removeEventListener("visibilitychange", resume); };
  }, []);

  const typistsFor = useCallback(
    (target: { kind: "office" | "dm"; id: string }) => typing[target.kind][target.id] ?? [],
    [typing]
  );

  const captureOpener = useCallback((opener?: HTMLElement) => {
    if (!openRef.current) openerRef.current = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    openRef.current = true;
    setPanelOpen(true);
  }, []);
  const cancelNavigation = useCallback(() => { openRequest.current++; setOpeningDM(null); setNavigationError(null); }, []);
  const dmNavigationVersion = useCallback(() => openRequest.current, []);
  const close = useCallback(() => { cancelNavigation(); openRef.current = false; setPanelOpen(false); }, [cancelNavigation]);
  useEffect(() => {
    if (!open && previousOpen.current) {
      // The room's Chat button is the one way into the panel, and an inert
      // ancestor matters: focus() on inert content silently does nothing and
      // leaves the page on <body>.
      const reachable = (node: HTMLElement | null | undefined) =>
        !!node && !node.closest("[inert]")
        && (node.checkVisibility?.({ checkVisibilityCSS: true } as CheckVisibilityOptions)
          ?? node.getClientRects().length > 0);
      // After the frame: the room's header settles once the panel is gone.
      const restore = requestAnimationFrame(() => {
        const previous = openerRef.current?.isConnected ? openerRef.current : null;
        const opener = reachable(previous)
          ? previous
          : [...document.querySelectorAll<HTMLElement>("[data-chat-office]")].find(reachable);
        opener?.focus({ preventScroll: true });
      });
      previousOpen.current = open;
      return () => cancelAnimationFrame(restore);
    }
    previousOpen.current = open;
  }, [open]);

  const officeTarget = useCallback((input: OfficeInput): OfficeTarget => ({ ...input, kind: "office", workspaceName: workspaceRef.current.find((workspace) => workspace.id === input.workspaceId)?.name ?? "Workspace" }), []);
  const openOffice = useCallback((input?: OfficeInput, opener?: HTMLElement) => {
    cancelNavigation();
    const target = input ? officeTarget(input) : officeRef.current;
    if (target) { officeRef.current = target; setOffice(target); retryTarget(`office:${target.id}`); }
    captureOpener(opener);
    setFocusVersion((value) => value + 1);
  }, [cancelNavigation, officeTarget, retryTarget, captureOpener]);
  const openDM = useCallback(async (personId: string, url?: string) => {
    cancelNavigation();
    const request = openRequest.current;
    // A push click names the conversation itself in its URL. Open that
    // thread — the page authorizes and resolves it — rather than resolving
    // a different one by person in whatever workspace is on screen.
    const named = url?.match(/^\/(?:workspace\/[^/]+\/chat|chat)\/([^/?#]+)$/);
    if (named) {
      router.push(url!);
      void refreshUnread();
      return true;
    }
    // Otherwise the workspace on screen (or last looked at) is the one
    // being messaged in.
    const slugFromUrl = url?.match(/^\/workspace\/([^/]+)\/chat(?:\/|$)/)?.[1];
    const workspace = (slugFromUrl ? workspaceRef.current.find((item) => item.slug === slugFromUrl) : undefined)
      ?? directoryRef.current ?? workspaceRef.current[0];
    if (!workspace) { setNavigationError("Join a workspace to send private messages."); return false; }
    // Where it was asked for. This provider outlives every page, so a slow
    // answer would otherwise still take somebody to a conversation they
    // chose two pages ago.
    const askedFrom = pathRef.current;
    setOpeningDM(personId);
    setNavigationError(null);
    try {
      const result = await getOrCreateConversation(personId, workspace.id);
      if (!mounted.current || request !== openRequest.current) return false;
      if (pathRef.current !== askedFrom) return false;
      if (!result.success) { setNavigationError(result.error); return false; }
      retryTarget(`dm:${result.data.id}`);
      router.push(conversationPath(workspace.slug, result.data.id));
      void refreshUnread();
      return true;
    } catch { if (request === openRequest.current) setNavigationError("The conversation could not be opened. Please try again."); return false; }
    finally { if (request === openRequest.current) setOpeningDM(null); }
  }, [cancelNavigation, retryTarget, refreshUnread, router]);
  const reportConnectedOffice = useCallback((input: OfficeInput) => {
    const target = officeTarget(input);
    officeRef.current = target;
    setOffice(target);
    setCallOfficeId(target.id);
    void refreshUnread();
  }, [officeTarget, refreshUnread]);
  const reportDisconnectedOffice = useCallback((id: string) => { setCallOfficeId((previous) => previous === id ? null : previous); }, []);

  const editDraft = useCallback((target: DraftTarget, text: string) => {
    const key = chatDraftKey(target);
    const previous = draftRef.current[key] ?? EMPTY_DRAFT;
    if (previous.attempt?.pending || previous.text === text) return;
    // A new revision drops the old attempt and any notice; the pictures stay.
    // A person draft remembers the workspace it was started in (first write
    // wins), because the send must land in that workspace's thread.
    const workspaceId = target.kind === "person"
      ? previous.workspaceId ?? target.workspaceId ?? (directoryRef.current ?? workspaceRef.current[0])?.id
      : previous.workspaceId ?? (target.kind === "dm" ? target.workspaceId ?? undefined : undefined);
    storeDraft(key, { text, revision: previous.revision + 1, images: previous.images, workspaceId });
  }, [storeDraft]);
  // Images change the draft like typing does: a new revision, so a retry of
  // the old attempt can never send a different set of pictures under its key.
  const updateImages = useCallback((key: string, change: (images: DraftImage[]) => DraftImage[], notice?: string) => {
    const previous = draftRef.current[key] ?? EMPTY_DRAFT;
    storeDraft(key, { text: previous.text, revision: previous.revision + 1, images: change(previous.images ?? []), notice, workspaceId: previous.workspaceId });
  }, [storeDraft]);
  const addImages = useCallback((target: DraftTarget, files: File[]) => {
    const key = chatDraftKey(target);
    const draft = draftRef.current[key] ?? EMPTY_DRAFT;
    if (!files.length) return;
    if (draft.attempt?.pending) { storeDraft(key, { ...draft, notice: "Wait for the message to finish sending, then add images." }); return; }
    const room = CHAT_IMAGES_PER_MESSAGE - (draft.images?.length ?? 0);
    const problems = files.map(chatImageProblem).filter(Boolean);
    const accepted = files.filter((file) => !chatImageProblem(file)).slice(0, Math.max(room, 0));
    const notice = problems[0] ?? (files.length - problems.length > accepted.length ? `A message can carry up to ${CHAT_IMAGES_PER_MESSAGE} images.` : undefined);
    if (!accepted.length) { storeDraft(key, { ...draft, notice }); return; }
    const added = accepted.map((file) => ({ file, image: { key: crypto.randomUUID(), preview: URL.createObjectURL(file), status: "uploading" as const } }));
    updateImages(key, (images) => [...images, ...added.map(({ image }) => image)], notice);
    for (const { file, image } of added) {
      const settle = (patch: Partial<DraftImage>) => {
        const current = draftRef.current[key];
        // Removed while uploading: the server copy is nobody's now.
        if (!current?.images?.some((item) => item.key === image.key)) { if (patch.id) discardChatImage(patch.id); return; }
        storeDraft(key, { ...current, images: current.images.map((item) => item.key === image.key ? { ...item, ...patch } : item) });
      };
      void (async () => {
        try {
          const { id } = await uploadChatImage(file);
          settle({ id, status: "ready" });
        } catch (error) {
          settle({ status: "failed", error: error instanceof Error ? error.message : "The image could not be uploaded." });
        }
      })();
    }
  }, [storeDraft, updateImages]);
  const removeImage = useCallback((target: DraftTarget, imageKey: string) => {
    const key = chatDraftKey(target);
    const draft = draftRef.current[key] ?? EMPTY_DRAFT;
    const image = draft.images?.find((item) => item.key === imageKey);
    if (!image || draft.attempt?.pending) return;
    URL.revokeObjectURL(image.preview);
    if (image.id) discardChatImage(image.id);
    updateImages(key, (images) => images.filter((item) => item.key !== imageKey));
  }, [updateImages]);
  const sendDraft = useCallback(async (target: DraftTarget): Promise<ChatResult<MessageWithSender>> => {
    const key = chatDraftKey(target);
    const draft = draftRef.current[key] ?? EMPTY_DRAFT;
    if (draft.attempt?.pending) return { success: false, code: "CONFLICT", error: "This message is still sending." };
    const body = draft.text.trim();
    const images = draft.images ?? [];
    if (images.some((image) => image.status === "uploading")) return { success: false, code: "CONFLICT", error: "Wait for the images to finish uploading." };
    if (images.some((image) => image.status === "failed")) return { success: false, code: "INVALID_INPUT", error: "Remove the images that could not be uploaded." };
    const imageIds = images.map((image) => image.id!);
    if ((!body && !imageIds.length) || body.length > 4000) return { success: false, code: "INVALID_INPUT", error: "Enter a message of 1–4,000 characters, or attach an image." };
    const personWorkspace = target.kind === "person"
      ? (workspaceRef.current.find((workspace) => workspace.id === (target.workspaceId ?? draft.workspaceId)) ?? directoryRef.current ?? workspaceRef.current[0])
      : undefined;
    if (target.kind === "person" && !personWorkspace) {
      return { success: false, code: "INVALID_INPUT", error: "Join a workspace to send private messages." };
    }
    const attempt = draft.attempt && draft.attempt.body === body && draft.attempt.revision === draft.revision
      && draft.attempt.images.join() === imageIds.join()
      ? { ...draft.attempt, pending: true, error: undefined }
      : { id: crypto.randomUUID(), body, images: imageIds, revision: draft.revision, pending: true, error: undefined };
    storeDraft(key, { ...draft, notice: undefined, attempt });
    let result: ChatResult<MessageWithSender>;
    try {
      result = target.kind === "office" ? await sendOfficeMessage(target.id, body, attempt.id, imageIds)
        : target.kind === "person" ? await sendDirectMessage(target.id, body, attempt.id, imageIds, personWorkspace!.id) : await sendMessage(target.id, body, attempt.id, imageIds);
    } catch { result = { success: false, code: "UNAVAILABLE", error: "Check your connection and try again." }; }
    if (!mounted.current) return result;
    const current = draftRef.current[key] ?? EMPTY_DRAFT;
    if (current.attempt?.id === attempt.id) {
      if (result.success) {
        // The sent pictures now live in the message; anything added while it
        // was sending stays in the composer.
        const sent = new Set(imageIds);
        for (const image of current.images ?? []) if (image.id && sent.has(image.id)) URL.revokeObjectURL(image.preview);
        const remaining = (current.images ?? []).filter((image) => !image.id || !sent.has(image.id));
        storeDraft(key, current.revision === attempt.revision && current.text.trim() === body
          ? { text: "", revision: current.revision + 1, images: remaining }
          : { text: current.text, revision: current.revision, images: remaining });
      } else {
        storeDraft(key, { ...current, attempt: { ...attempt, pending: false, error: result.error } });
        if (target.kind !== "person") denyTarget(`${target.kind}:${target.id}`, result);
      }
    }
    if (result.success) {
      // Here rather than in the thread view: the profile popup's quick send
      // commits a message too, and it was silent.
      playChatSound("send");
      void refreshUnread();
    }
    return result;
  }, [storeDraft, denyTarget, refreshUnread]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (!open || event.key !== "Escape" || event.isComposing || event.defaultPrevented || event.target instanceof HTMLSelectElement) return;
      if (document.querySelector('[data-radix-popper-content-wrapper] [data-state="open"], [role="dialog"][data-state="open"], [role="menu"][data-state="open"]')) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener("keydown", handleKey, true);
    return () => window.removeEventListener("keydown", handleKey, true);
  }, [open, close]);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const resize = () => {
      document.documentElement.style.setProperty("--chat-visible-height", `${viewport.height}px`);
      document.documentElement.style.setProperty("--chat-visible-top", `${viewport.offsetTop}px`);
    };
    resize();
    viewport.addEventListener("resize", resize);
    viewport.addEventListener("scroll", resize);
    return () => { viewport.removeEventListener("resize", resize); viewport.removeEventListener("scroll", resize); };
  }, []);

  // The picker lists the colleagues of the workspace on screen. There is no
  // workspace chooser, and the Messages pages sit outside every workspace, so
  // the last one looked at keeps answering for them.
  const activeWorkspace = workspaces.find((workspace) => pathname === `/workspace/${workspace.slug}` || pathname.startsWith(`/workspace/${workspace.slug}/`));
  const [lastWorkspaceId, setLastWorkspaceId] = useState<string | null>(null);
  // Adjusted while rendering rather than in an effect: it is state derived
  // from where the person is, and an effect would list the picker against the
  // wrong workspace for a frame.
  if (activeWorkspace && activeWorkspace.id !== lastWorkspaceId) setLastWorkspaceId(activeWorkspace.id);
  const knocksWaiting = useSyncExternalStore(subscribeToWaitingKnocks, waitingKnocks, () => 0);
  const directoryWorkspace = activeWorkspace
    ?? workspaces.find((workspace) => workspace.id === lastWorkspaceId)
    ?? (workspaces.length ? workspaces[0] : null);
  useEffect(() => { directoryRef.current = directoryWorkspace; }, [directoryWorkspace]);
  // Recents answer to the workspace on screen (plus legacy threads, which
  // belong nowhere): threads from the workspace just left stay hidden even
  // before the next refresh lands, mirroring the directory's tagging.
  const visibleRecents = recents.filter((conversation) => !conversation.workspaceId || conversation.workspaceId === directoryWorkspace?.id);
  const value: ChatContextValue = { user, workspaces, open, office, drafts, deniedTargets, recents: visibleRecents, totalUnread, officeUnread, officeSummaryError,
    summaryLoading, summaryError, hasMoreRecents, navigationError, openingDM, focusVersion, directoryWorkspace, lastVisitedWorkspaceId: activeWorkspace?.id ?? lastWorkspaceId, visibleDM,
    typing, typistsFor, unreadByWorkspace,
    openOffice, openDM, dmNavigationVersion, cancelOpenDM: cancelNavigation, close,
    reportConnectedOffice, reportDisconnectedOffice, reportVisibleDM, editDraft, addImages, removeImage, sendDraft, refreshUnread, retryUnread, denyTarget, retryTarget,
    loadMoreRecents: () => { desiredRecents.current += 20; void refreshUnread(); } };
  return <ChatContext.Provider value={value}><div className="chat-shell flex bg-canvas" data-chat-open={open ? "true" : "false"}
    data-chat-call={callOfficeId ? "true" : "false"}>
    {children}
    {/* One badge for the tab: unread messages plus knocks waiting at your door (KnockInbox). */}
    <UnreadTitle count={totalUnread + knocksWaiting} />
    <span role="status" aria-live="polite" className="sr-only">{totalUnread ? `${totalUnread} unread private ${totalUnread === 1 ? "message" : "messages"}` : "No unread private messages"}</span>
  </div></ChatContext.Provider>;
}

/** Three dots, for a list row that has no space for a sentence. */
export function TypingDots({ className }: { className?: string }) {
  return <span aria-hidden className={cn("chat-typing-dots inline-flex items-end gap-[3px]", className)}>
    <span /><span /><span />
  </span>;
}

/**
 * On a phone the rail lives behind the drawer, so Messages would be two taps
 * away. This is the one-tap way there; CSS hides it wherever the rail is on
 * screen.
 */
export function ChatLauncher() {
  const chat = useChatPanel();
  const pathname = usePathname();
  // Not over the room-chat sheet, and not over the page it would lead to.
  if (chat.open || isMessagesPath(pathname) || !chat.directoryWorkspace) return null;
  return <Link href={messagesPath(chat.directoryWorkspace.slug)} data-chat-launcher
    aria-label={`Messages${chat.totalUnread ? `, ${chat.totalUnread} unread` : ""}`}
    className="fixed bottom-4 right-4 z-[36] hidden h-12 w-12 items-center justify-center rounded-sm bg-accent text-accent-ink shadow-pop transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text">
    <MessageCircle aria-hidden className="h-5 w-5" />
    {chat.totalUnread ? <span className="absolute -right-0.5 -top-0.5 min-w-5 rounded-xs bg-shut px-1 py-px text-[10px] font-bold tabular-nums text-canvas">{chat.totalUnread > 99 ? "99+" : chat.totalUnread}</span> : null}
  </Link>;
}

/**
 * The room's chat, floating beside the room it belongs to. Private messages
 * are not here: they have their own column and page, so a conversation is
 * never the thing covering the call you are in.
 */
export function ChatPanel() {
  const chat = useChatPanel();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { if (panel.current) panel.current.scrollTop = 0; }, [chat.office?.id]);
  // The room whose chat was asked for and has not had its message box focused
  // yet. Walking into another room with the panel open asks for nothing: focus
  // there would take the room's own keys (M, V, H) away.
  const wanted = useRef<string | null>(null);
  const officeId = chat.office?.id ?? null;
  const officeRef = useRef(officeId);
  useEffect(() => { officeRef.current = officeId; }, [officeId]);
  const onComposerReady = useCallback((field: HTMLTextAreaElement) => {
    if (!wanted.current || wanted.current !== officeRef.current) return;
    wanted.current = null;
    focusComposer(field, null);
  }, []);
  useEffect(() => {
    if (chat.open) {
      const composer = panel.current?.querySelector<HTMLTextAreaElement>("textarea.chat-textarea:not(:disabled)");
      if (composer) { wanted.current = null; composer.focus({ preventScroll: true }); return; }
      wanted.current = officeRef.current;
      const heading = panel.current?.querySelector<HTMLElement>(".chat-thread [data-chat-heading]")
        ?? panel.current?.querySelector<HTMLElement>("[data-chat-heading]");
      heading?.focus({ preventScroll: true });
    }
  }, [chat.open, chat.focusVersion]);
  if (!chat.open) return null;
  const target = chat.office;
  const targetKey = target ? `office:${target.id}` : "";
  const error = chat.deniedTargets[targetKey];
  return <aside id="huddlecafe-chat-panel" ref={panel} data-chat-panel className="chat-panel chat-surface min-h-0 min-w-0 flex-col border-l border-line bg-surface" aria-label="Room chat">
    {chat.officeSummaryError ? <div role="status" className="mx-2 mt-2 shrink-0 rounded-row border border-line bg-raised px-3 py-2 text-[12px] leading-5 text-ink-2">
      <p>{chat.officeSummaryError}</p>
      <Button variant="secondary" className="mt-2 h-8 bg-raised text-[12px] text-ink hover:bg-raised-hover" onClick={chat.retryUnread}>Retry</Button>
    </div> : null}
    {target ? <ChatView key={`${targetKey}:${error ? "denied" : "allowed"}`} target={target}
      draft={chat.drafts[chatDraftKey(target)] ?? EMPTY_DRAFT} onDraftChange={chat.editDraft} onSend={chat.sendDraft} onRefreshUnread={chat.refreshUnread}
      onAddImages={chat.addImages} onRemoveImage={chat.removeImage}
      onTerminal={chat.denyTarget} onRetryTarget={chat.retryTarget} terminalError={error} typists={chat.typistsFor(target)}
      onClose={chat.close} onComposerReady={onComposerReady} /> : <div className="chat-thread flex min-h-0 flex-1 flex-col">
      <header className="chat-thread-header flex shrink-0 items-center justify-end border-b border-line px-3 py-2.5">
        <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0 text-ink-3 hover:bg-raised hover:text-ink" aria-label="Close room chat" onClick={chat.close}>
          <X aria-hidden className="h-4 w-4" />
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <span className="flex h-11 w-11 items-center justify-center rounded-panel border border-line bg-raised"><Hash aria-hidden className="h-5 w-5 text-accent-text" /></span>
        <h2 data-chat-heading tabIndex={-1} className="rounded-sm text-[15px] font-semibold text-ink focus-visible:outline-2 focus-visible:outline-accent-text">No room open</h2>
        <p className="max-w-[16rem] text-[12px] leading-5 text-ink-3">Join a room to chat with everyone in it. Private conversations live under <span className="text-ink-2">Messages</span>.</p>
      </div>
    </div>}
  </aside>;
}
