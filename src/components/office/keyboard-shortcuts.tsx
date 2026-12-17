"use client";

import { useEffect } from "react";

interface KeyboardShortcutsProps {
  onToggleMic?: () => void;
  onToggleVideo?: () => void;
  onToggleHand?: () => void;
  onLeave?: () => void;
}

export function useKeyboardShortcuts({
  onToggleMic,
  onToggleVideo,
  onToggleHand,
  onLeave,
}: KeyboardShortcutsProps) {
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target instanceof HTMLElement && event.target.closest?.("[data-room-radio]")) return;
      // Ignore if user is typing in an input
      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
      ) {
        return;
      }

      switch (event.key.toLowerCase()) {
        case "m":
          event.preventDefault();
          onToggleMic?.();
          break;
        case "v":
          event.preventDefault();
          onToggleVideo?.();
          break;
        case "h":
          event.preventDefault();
          onToggleHand?.();
          break;
        case "escape":
          // Drawer dismissal must win regardless of listener registration order.
          if (document.documentElement.dataset.navOpen === "true") return;
          event.preventDefault();
          onLeave?.();
          break;
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onToggleMic, onToggleVideo, onToggleHand, onLeave]);
}

export function KeyboardShortcutsHelp() {
  return (
    <div className="text-xs text-ink-3 space-y-1">
      <p>
        <kbd className="px-1.5 py-0.5 bg-raised rounded-sm text-ink-2">M</kbd>{" "}
        Toggle microphone
      </p>
      <p>
        <kbd className="px-1.5 py-0.5 bg-raised rounded-sm text-ink-2">V</kbd>{" "}
        Toggle video
      </p>
      <p>
        <kbd className="px-1.5 py-0.5 bg-raised rounded-sm text-ink-2">H</kbd>{" "}
        Raise or lower your hand
      </p>
      <p>
        <kbd className="px-1.5 py-0.5 bg-raised rounded-sm text-ink-2">Esc</kbd>{" "}
        Leave room
      </p>
    </div>
  );
}

