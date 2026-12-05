// Pre-scoping threads still render at their old address; the conversation
// view itself lives with the workspace-scoped route and is shared from there.
export { ChatView, ChatUnavailable } from "../../workspace/[workspaceSlug]/chat/[conversationId]/chat-view";
