"use client";

import { useEffect } from "react";
import { useCall } from "@/components/office/call-provider";
import { reportCallHere } from "@/lib/update-check";
import { usePresence } from "./presence-provider";

/**
 * Tells presence whether this tab is in a call, so someone talking in a
 * meeting is not shown as Away for not touching the keyboard, and the update
 * band, so it warns that reloading drops the call. Mounted inside
 * `CallProvider`, which is itself inside `PresenceProvider`.
 */
export function CallPresence() {
  const { joined } = useCall();
  const { reportConnected } = usePresence();
  const connected = joined !== null;
  useEffect(() => { reportConnected(connected); reportCallHere(connected); }, [connected, reportConnected]);
  useEffect(() => () => { reportConnected(false); reportCallHere(false); }, [reportConnected]);
  return null;
}
