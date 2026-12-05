import { useSyncExternalStore } from "react";

let compact = false;
const listeners = new Set<() => void>();
export function setCompactRoomNavigation(value: boolean) {
  if (compact === value) return;
  compact = value;
  document.documentElement.toggleAttribute("data-extras-compact", value);
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useCompactRoomNavigation() {
  return useSyncExternalStore(
    subscribe,
    () => compact,
    () => false,
  );
}
