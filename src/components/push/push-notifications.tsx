"use client";

import { useEffect } from "react";
import { useChatPanel } from "@/components/chat/chat-panel";
import { OPEN_DM_MESSAGE, startPush } from "@/lib/push/client";

/**
 * Mounted once in the app shell. Starts the service worker and answers
 * notification clicks by opening the thread's page in the tab that is already
 * there, which is a client-side navigation rather than a reload.
 */
export function PushNotifications({ publicKey, userId }: { publicKey: string | null; userId: string }) {
  const chat = useChatPanel();
  const openDM = chat.openDM;

  useEffect(() => { startPush({ publicKey, userId }); }, [publicKey, userId]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent<{ type?: string; personId?: unknown; url?: unknown }>) => {
      if (event.data?.type !== OPEN_DM_MESSAGE || typeof event.data.personId !== "string") return;
      void openDM(event.data.personId, typeof event.data.url === "string" ? event.data.url : undefined);
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [openDM]);

  return null;
}
