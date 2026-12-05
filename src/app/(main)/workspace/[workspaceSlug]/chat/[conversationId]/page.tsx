import { getCurrentUser } from "@/lib/auth";
import { getConversation } from "@/actions/messages";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { redirect } from "next/navigation";
import { workspacePath } from "@/lib/slug";
import { ChatView, ChatUnavailable } from "./chat-view";

interface ChatPageProps {
  params: Promise<{ workspaceSlug: string; conversationId: string }>;
}

export default async function WorkspaceChatPage({ params }: ChatPageProps) {
  const { workspaceSlug, conversationId } = await params;
  const user = await getCurrentUser();

  if (!user) {
    redirect("/login");
  }

  const workspaceResult = await resolveWorkspace(workspaceSlug);

  if (!workspaceResult.success || !workspaceResult.data) {
    redirect("/");
  }

  const workspace = workspaceResult.data;

  if (!workspace.canonical) {
    redirect(workspacePath(workspace.slug, "chat", conversationId));
  }

  const conversationResult = await getConversation(conversationId);

  if (!conversationResult.success) {
    if (conversationResult.code === "UNAUTHENTICATED") redirect("/login");
    if (conversationResult.code === "UNAVAILABLE") return <ChatUnavailable message={conversationResult.error} />;
    redirect(workspacePath(workspace.slug));
  }

  const conversation = conversationResult.data;

  // A thread lives in its own workspace: a link naming another one settles
  // on the workspace the thread actually belongs to, and a pre-scoping
  // thread keeps its old address.
  if (conversation.workspaceId !== workspace.id) {
    if (conversation.workspaceSlug) {
      redirect(workspacePath(conversation.workspaceSlug, "chat", conversation.id));
    }
    redirect(`/chat/${encodeURIComponent(conversation.id)}`);
  }

  return (
    <div data-standalone-chat className="min-w-0 flex-1 flex flex-col bg-canvas">
      <ChatView
        conversationId={conversation.id}
        participant={conversation.otherParticipant}
        workspaceId={conversation.workspaceId}
      />
    </div>
  );
}
