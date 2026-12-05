"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { restoreRoomFocus } from "./restore-focus";
import { useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { useRoomExtensions } from "./provider";
import { ExtensionScene } from "./scene";
import { ExtensionStopwatch } from "./stopwatch";
import { setCompactRoomNavigation } from "@/components/layout/compact-room-navigation";
import { useDesktopRoomExtras } from "./use-desktop";
import { readStorageItem } from "@/lib/browser-storage";
const HIDE_DECORATIONS_KEY = "huddlecafe.room-extensions.hide-decorations";
type RoomExtrasProps = {
  officeId: string;
  screenShareCount: number;
  onExpandedChange: (expanded: boolean) => void;
};
export function RoomExtras(props: RoomExtrasProps) {
  const desktop = useDesktopRoomExtras();
  return desktop ? <DesktopRoomExtras {...props} /> : null;
}
function DesktopRoomExtras({ officeId, screenShareCount, onExpandedChange }: RoomExtrasProps) {
  const params = useSearchParams(),
    safe = params.get("room-extras") === "off";
  const state = useRoomExtensions(officeId, !safe);
  const [hidden, setHidden] = useState<boolean | null>(null),
    [focused, setFocused] = useState(false),
    [notice, setNotice] = useState("");
  const restore = useRef<HTMLButtonElement>(null);
  const heldShareFocus = useRef(false);
  // Browser-only preference is synchronized after hydration; the server tree stays identical.
  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setHidden(
        readStorageItem(localStorage, HIDE_DECORATIONS_KEY) ===
          "true",
      );
    } catch {
      setHidden(false);
      setNotice("Your view preference could not be saved.");
    }
  }, []);
  const data = state.data;
  const enabled =
    !safe &&
    !!data &&
    data.availability !== "disabled" &&
    data.selections.length > 0 &&
    state.status !== "denied" &&
    state.status !== "incompatible";
  useEffect(() => {
    const shell = document.querySelector(".chat-shell");
    if (!enabled || !shell) {
      setCompactRoomNavigation(false);
      return;
    }
    const update = () =>
      setCompactRoomNavigation(
        shell.clientHeight <= 500 && shell.clientWidth >= 640,
      );
    const observer = new ResizeObserver(update);
    observer.observe(shell);
    update();
    return () => {
      observer.disconnect();
      setCompactRoomNavigation(false);
    };
  }, [enabled]);
  useLayoutEffect(
    () => () => {
      if (heldShareFocus.current) restoreRoomFocus();
    },
    [screenShareCount, enabled],
  );
  const expanded = focused && screenShareCount > 0 && enabled;
  useLayoutEffect(() => {
    onExpandedChange(expanded);
    return () => onExpandedChange(false);
  }, [expanded, onExpandedChange]);
  if (focused && (!screenShareCount || !enabled)) setFocused(false);
  if (!enabled) return null;
  function toggleHidden() {
    const value = !hidden;
    setHidden(value);
    try {
      localStorage.setItem(HIDE_DECORATIONS_KEY, String(value));
    } catch {
      setNotice("This view preference lasts for this visit only.");
    }
    if (!value) void state.feed.refresh();
  }
  return (
    <section
      className="room-extras"
      data-room-extras
      data-extras-focus={expanded ? "true" : "false"}
      data-extras-hidden={hidden ? "true" : "false"}
      aria-label="Room extras"
    >
      <div className="room-extras-heading">
        <span className="annot text-ink-3">ROOM EXTRAS</span>
        <div className="flex gap-2">
          {screenShareCount > 0 && (
            <Button
              ref={restore}
              onFocus={() => {
                heldShareFocus.current = true;
              }}
              onBlur={() => {
                heldShareFocus.current = false;
              }}
              type="button"
              variant="ghost"
              onClick={() => {
                setFocused(!expanded);
                restore.current?.focus();
              }}
            >
              {expanded ? "Return to room layout" : "Expand shared screen"}
            </Button>
          )}
          {!expanded &&
            data.selections.some(
              (x) => x.extensionId !== "stopwatch" && x.available,
            ) && (
              <Button
                type="button"
                data-extras-visibility
                variant="ghost"
                onClick={toggleHidden}
              >
                {hidden ? "Show decorations" : "Hide decorations"}
              </Button>
            )}
        </div>
      </div>
      <div className="room-extras-body">
        {hidden === false && !expanded && (
          <ExtensionScene selections={data.selections} />
        )}
        {data.selections.some(
          (x) => x.extensionId === "stopwatch" && x.available,
        ) && (
          <ExtensionStopwatch
            key={
              data.selections.find((x) => x.extensionId === "stopwatch")
                ?.instanceRevision
            }
            snapshot={data}
            feed={state.feed}
            authority={state.authority}
            stale={state.status !== "fresh"}
            readOnly={expanded}
          />
        )}
      </div>
      {notice && (
        <p className="text-xs text-ink-2" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
