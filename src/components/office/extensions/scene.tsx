"use client";
import {
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { restoreRoomFocus } from "./restore-focus";
import { catalogIsOpen, subscribeCatalog } from "./catalog-visibility";
import {
  createSceneScheduler,
  type SceneScheduler,
} from "@/lib/room-extensions/scheduler";
import type { SavedSelection } from "@/lib/room-extensions/types";
import { activateExtension } from "./host";
import { loaders } from "./registry";
function ExtensionMount({
  entry,
  scheduler,
  reducedMotion,
  announce,
}: {
  entry: SavedSelection;
  scheduler: SceneScheduler;
  reducedMotion: boolean;
  announce: (text: string) => void;
}) {
  const mount = useRef<HTMLDivElement>(null),
    id = useId().replace(/[^a-zA-Z0-9-]/g, "");
  const [attempt, setAttempt] = useState(0),
    [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const target = mount.current;
    if (!target) return;
    let cancelled = false,
      dispose: (() => void) | undefined;
    const fail = () => {
      if (!cancelled) setFailed(true);
    };
    const load = loaders[entry.extensionId];
    if (!load) return;
    void load()
      .then((module) => {
        if (!cancelled)
          dispose = activateExtension(
            module,
            target,
            id,
            reducedMotion,
            scheduler,
            fail,
            announce,
          );
      })
      .catch(fail);
    return () => {
      const heldFocus = target.contains(document.activeElement);
      cancelled = true;
      dispose?.();
      if (heldFocus) restoreRoomFocus();
    };
  }, [
    entry.extensionId,
    entry.revision,
    id,
    reducedMotion,
    scheduler,
    attempt,
    announce,
  ]);
  return (
    <div className={`extension-slot extension-slot-${entry.extensionId}`}>
      <div ref={mount} />
      {failed && (
        <div className="extension-failure" role="status">
          <span>{entry.displayName} couldn’t load.</span>
          {attempt === 0 ? (
            <button
              type="button"
              onClick={() => {
                setFailed(false);
                setAttempt(1);
              }}
            >
              Retry {entry.displayName}
            </button>
          ) : (
            <span>Reload the page to try again.</span>
          )}
        </div>
      )}
    </div>
  );
}
export function ExtensionScene({
  selections,
  active = true,
  preview = false,
}: {
  selections: SavedSelection[];
  active?: boolean;
  preview?: boolean;
}) {
  const scene = useRef<HTMLDivElement>(null);
  const [scheduler] = useState(() => createSceneScheduler());
  const occluded = useSyncExternalStore(
    subscribeCatalog,
    catalogIsOpen,
    () => false,
  );
  const [reduced, setReduced] = useState(
      () =>
        typeof matchMedia === "function" &&
        matchMedia("(prefers-reduced-motion: reduce)").matches,
    ),
    [message, setMessage] = useState("");
  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setReduced(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    let visible = true;
    const update = () =>
      scheduler.setActive(
        active && visible && !document.hidden && (!occluded || preview),
      );
    const observer = new IntersectionObserver((entries) => {
      visible = entries[0]?.isIntersecting ?? false;
      update();
    });
    if (scene.current) observer.observe(scene.current);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      scheduler.setActive(false);
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [active, scheduler, occluded, preview]);
  // Each mount removes its callbacks; do not permanently dispose the scheduler during StrictMode's rehearsal.
  return (
    <div className="extension-scene" ref={scene}>
      {selections
        .filter((x) => x.available && loaders[x.extensionId])
        .map((entry) => (
          <ExtensionMount
            key={`${entry.extensionId}:${entry.instanceRevision}`}
            entry={entry}
            scheduler={scheduler}
            reducedMotion={reduced}
            announce={setMessage}
          />
        ))}
      <span className="sr-only" role="status" aria-live="polite">
        {message}
      </span>
    </div>
  );
}
