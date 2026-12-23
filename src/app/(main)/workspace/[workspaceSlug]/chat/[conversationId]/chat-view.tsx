"use client";

import { useEffect } from "react";
import { rememberConversation } from "@/lib/last-conversation";
import { focusComposer } from "@/lib/composer-focus";
import { useRouter } from "next/navigation";
import { ChatView as ConversationView } from "@/components/chat/chat-view";
import { EMPTY_DRAFT, chatDraftKey, useChatPanel, type ChatTarget } from "@/components/chat/chat-panel";
import type { ChatPerson } from "@/actions/messages";

export function ChatUnavailable({ message }: { message: string }) {
  const router = useRouter();
  return <section data-standalone-chat className="flex min-w-0 flex-1 flex-col items-start gap-4 overflow-auto bg-canvas p-6 text-[14px] leading-6 text-ink" aria-label="Private conversation">
    <h1 className="text-[19px] font-semibold tracking-[-0.01em]">Couldn’t load this conversation</h1>
    <p role="status">{message}</p>
    <button type="button" className="h-9 rounded-row bg-raised px-4 text-[13px] font-medium hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text" onClick={() => router.refresh()}>Retry</button>
  </section>;
}

export function ChatView({ conversationId, participant, workspaceId }: { conversationId: string; participant: ChatPerson; workspaceId?: string | null }) {
  const chat = useChatPanel();
  const target: ChatTarget = { kind: "dm", id: conversationId, person: participant, workspaceId: workspaceId ?? null };
  // Tell the provider which thread is on screen, so it leaves this
  // conversation's arrivals to the cue below instead of announcing them a
  // second time. The id is the one the page resolved, which a legacy alias URL
  // does not match.
  const { reportVisibleDM } = chat;
  const userId = chat.user.id;
  const memoryWorkspaceId = workspaceId ?? chat.lastVisitedWorkspaceId;
  useEffect(() => {
    reportVisibleDM(conversationId);
    if (memoryWorkspaceId) rememberConversation(userId, memoryWorkspaceId, conversationId);
    return () => reportVisibleDM(null);
  }, [reportVisibleDM, conversationId, userId, memoryWorkspaceId]);
  const key = `dm:${conversationId}`;
  const error = chat.deniedTargets[key];
  // No way back in the header: the list is the column beside this wherever the
  // columns fit, and the drawer button stands top left everywhere else.
  return <ConversationView key={`${key}:${error ? "denied" : "allowed"}`} target={target}
    draft={chat.drafts[chatDraftKey(target)] ?? EMPTY_DRAFT} onDraftChange={chat.editDraft} onSend={chat.sendDraft}
    onAddImages={chat.addImages} onRemoveImage={chat.removeImage}
    onRefreshUnread={chat.refreshUnread} onTerminal={chat.denyTarget} onRetryTarget={chat.retryTarget}
    terminalError={error} typists={chat.typistsFor(target)} onComposerReady={focusComposer} />;
}
