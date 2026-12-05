import { MessageCircle } from "lucide-react";

/** Messages without a workspace to belong to: there is no scoped list to show. */
export function NoConversationRedirect() {
  return (
    <div data-standalone-chat className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-canvas p-6 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-panel border border-line bg-surface shadow-panel">
        <MessageCircle aria-hidden className="h-5 w-5 text-accent-text" />
      </span>
      <h1 className="text-[17px] font-semibold text-ink">No workspace yet</h1>
      <p className="max-w-[20rem] text-[13px] leading-6 text-ink-2">
        Private messages belong to a workspace. Join or create one, and Messages will live under it.
      </p>
    </div>
  );
}
