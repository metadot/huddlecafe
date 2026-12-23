"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { getConversation, getLatestUnreadConversation } from "@/actions/messages";
import { readLastConversation, forgetConversation } from "@/lib/last-conversation";
import { MessageCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { conversationPath, useChatPanel } from "@/components/chat/chat-panel";
import { useNavDrawer } from "@/components/layout/nav-drawer";

/**
 * What stands in the main view until a conversation is chosen. Where the
 * Messages column is a drawer rather than a column, the list is behind it, so
 * there is a button here to pull it open.
 */
export function NoConversation() {
  const chat = useChatPanel();
  const drawer = useNavDrawer();
  const router = useRouter();
  const userId = chat.user.id;
  const workspaceId = chat.directoryWorkspace?.id;
  const workspaceSlug = chat.directoryWorkspace?.slug;
  const dmNavigationVersion = chat.dmNavigationVersion;
  useEffect(() => {
    if (!workspaceId || !workspaceSlug) return;
    const saved = readLastConversation(userId, workspaceId);
    const version = dmNavigationVersion();
    let cancelled = false;
    const cancel = () => { cancelled = true; };
    // App Router keeps this page mounted while the next page is loading.
    // Honour the person's navigation or button action before effect cleanup.
    const onNavigate = (event: MouseEvent) => {
      if (event.button !== 0 || !(event.target instanceof Element)) return;
      const link = event.target.closest<HTMLAnchorElement>("a[href]");
      if (link) {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if ((!link.target || link.target === "_self") && !link.hasAttribute("download") && link.href !== window.location.href) cancel();
      } else if (event.target.closest("[data-chat-recipient]") || event.target.closest("button")) cancel();
    };
    document.addEventListener("click", onNavigate, true);
    window.addEventListener("popstate", cancel);
    void (async () => {
      try {
        // A message waiting for you comes before the thread you last read.
        // Both are asked at once, so having nothing unread costs no time.
        const last = saved ? getConversation(saved) : null;
        last?.catch(() => {});
        const waiting = await getLatestUnreadConversation(workspaceId).catch(() => null);
        if (cancelled || version !== dmNavigationVersion()) return;
        if (waiting?.success && waiting.data) {
          router.replace(waiting.data.workspaceId === null
            ? `/chat/${encodeURIComponent(waiting.data.id)}`
            : conversationPath(workspaceSlug, waiting.data.id));
          return;
        }
        if (!saved || !last) return;
        const result = await last;
        if (cancelled || version !== dmNavigationVersion()) return;
        if (result.success) {
          if (result.data.workspaceId === workspaceId) {
            router.replace(conversationPath(workspaceSlug, result.data.id));
          } else if (result.data.workspaceId === null) {
            router.replace(`/chat/${encodeURIComponent(result.data.id)}`);
          } else {
            forgetConversation(userId, workspaceId, saved);
          }
        } else if (["FORBIDDEN", "NOT_FOUND", "INVALID_INPUT"].includes(result.code)) {
          forgetConversation(userId, workspaceId, saved);
        }
      } catch { /* Keep the last choice through a temporary outage. */ }
    })();
    return () => {
      cancel();
      document.removeEventListener("click", onNavigate, true);
      window.removeEventListener("popstate", cancel);
    };
  }, [userId, workspaceId, workspaceSlug, router, dmNavigationVersion]);
  // Only once the list has actually come back, and only if it came back at
  // all: until then "none" is a guess, and guessing it wrong tells somebody
  // with a year of conversations that they have never had one.
  const failed = !chat.recents.length && !!chat.summaryError;
  const empty = !chat.recents.length && !chat.summaryLoading && !failed;
  return (
    <div data-standalone-chat className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-canvas p-6 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-panel border border-line bg-surface shadow-panel">
        <MessageCircle aria-hidden className="h-5 w-5 text-accent-text" />
      </span>
      <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-ink">
        {failed ? "Couldn’t load your conversations" : empty ? "No conversations yet" : "Choose a conversation"}
      </h1>
      <p role={failed ? "status" : undefined} className="max-w-[20rem] text-[13px] leading-6 text-ink-2">
        {failed
          ? chat.summaryError
          : empty
            ? `Start one with a colleague in ${chat.directoryWorkspace?.name ?? "your workspace"}, or from anyone's profile on the floor.`
            : "Private messages stay between the two of you. Pick someone from the list to carry on."}
      </p>
      {failed ? (
        <Button variant="secondary" onClick={chat.retryUnread}
          className="h-9 bg-raised text-[13px] text-ink hover:bg-raised-hover">
          Retry
        </Button>
      ) : null}
      <Button variant="secondary" onClick={() => drawer.setOpen(true)}
        className="h-9 bg-raised text-[13px] text-ink hover:bg-raised-hover md:hidden">
        Open the message list
      </Button>
    </div>
  );
}
