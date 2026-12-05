"use client";

import { useSyncExternalStore } from "react";

const DESKTOP = "(min-width: 1024px) and (hover: hover) and (pointer: fine)";
type Device = {
  userAgent?: string;
  maxTouchPoints?: number;
  userAgentData?: { mobile?: boolean };
};

export function supportsRoomExtras(device: Device, wide: boolean): boolean {
  if (!wide) return false;
  const agent = device.userAgent ?? "";
  // Match the app's desktop-device policy, including desktop-mode iPads and
  // Android tablets whose userAgentData.mobile is false.
  if (/iPhone|iPad|iPod|Android/i.test(agent)) return false;
  if (/Macintosh/.test(agent) && (device.maxTouchPoints ?? 0) > 1) return false;
  // Android's desktop-site mode can identify as Linux. Exclude touch-enabled
  // Linux agents conservatively, including when a tablet has a mouse attached.
  if (/Linux/i.test(agent) && (device.maxTouchPoints ?? 0) > 1) return false;
  return device.userAgentData?.mobile !== true;
}

function subscribe(change: () => void) {
  const query = window.matchMedia(DESKTOP);
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
}
function snapshot() {
  return supportsRoomExtras(navigator, window.matchMedia(DESKTOP).matches);
}
const serverSnapshot = () => false;

export function useDesktopRoomExtras() {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}
