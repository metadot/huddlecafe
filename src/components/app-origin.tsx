"use client";

import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";

// The server has no window, so links rendered there use the install's
// configured address (APP_URL), handed down by the (main) layout.
const AppOrigin = createContext("");

export function AppOriginProvider({ origin, children }: { origin: string; children: ReactNode }) {
  return <AppOrigin.Provider value={origin}>{children}</AppOrigin.Provider>;
}

const subscribeToNothing = () => () => {};

/** This tab's origin in the browser; the configured app address on the server. */
export function useAppOrigin(): string {
  const configured = useContext(AppOrigin);
  return useSyncExternalStore(subscribeToNothing, () => window.location.origin, () => configured);
}
