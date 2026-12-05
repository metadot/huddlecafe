import { getCurrentUser } from "@/lib/auth";
import { getConversation } from "@/actions/messages";
import { redirect, notFound } from "next/navigation";
import { workspacePath } from "@/lib/slug";
import { ChatView, ChatUnavailable } from "./chat-view";

interface ChatPageProps {
  params: Promise<{ conversationId: string }>;
}

export default async function ChatPage({ params }: ChatPageProps) {
  const { conversationId } = await params;
  const user = await getCurrentUser();

  if (!user) {
    redirect("/login");
  }

  const conversationResult = await getConversation(conversationId);

  if (!conversationResult.success) {
    if (conversationResult.code === "UNAUTHENTICATED") redirect("/login");
    if (conversationResult.code === "UNAVAILABLE") return <ChatUnavailable message={conversationResult.error} />;
    notFound();
  }

  // Threads live under their workspace now; only a pre-scoping thread
  // (no workspace to name) still renders at this address.
  if (conversationResult.data.workspaceSlug) {
    redirect(workspacePath(conversationResult.data.workspaceSlug, "chat", conversationResult.data.id));
  }

  return (
    <div data-standalone-chat className="min-w-0 flex-1 flex flex-col bg-canvas">
      <ChatView
        conversationId={conversationResult.data.id}
        participant={conversationResult.data.otherParticipant}
        workspaceId={conversationResult.data.workspaceId}
      />
    </div>
  );
}

