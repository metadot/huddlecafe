import { readStorageItem, removeStorageItem } from "@/lib/browser-storage";

/** Browser-local conversation memory, isolated by account and stable workspace id. */
const key = (userId: string, workspaceId: string) =>
  `huddlecafe.lastConversation.v1:${JSON.stringify([userId, workspaceId])}`;

export function readLastConversation(userId: string, workspaceId: string): string | null {
  try {
    const id = readStorageItem(window.localStorage, key(userId, workspaceId));
    return id && id.length <= 128 ? id : null;
  } catch { return null; }
}

export function rememberConversation(userId: string, workspaceId: string, conversationId: string): void {
  try { window.localStorage.setItem(key(userId, workspaceId), conversationId); } catch { /* Storage may be blocked. */ }
}

export function forgetConversation(userId: string, workspaceId: string, expectedId: string): void {
  try {
    const name = key(userId, workspaceId);
    // Another tab may already have chosen a different conversation.
    if (readStorageItem(window.localStorage, name) === expectedId) removeStorageItem(window.localStorage, name);
  } catch { /* Opening chat must still work when storage is blocked. */ }
}
