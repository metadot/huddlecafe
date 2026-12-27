"use client";

import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { GripVertical } from "lucide-react";
import { clampPosition } from "@/lib/mini-call-position";
import { RADIO_NAME } from "@/lib/room-radio/catalog";
import type { PlayerSkin, RadioLayout } from "@/lib/room-radio/player-settings";
import { cn } from "@/lib/utils";

type Point = NonNullable<RadioLayout["position"]>;
const margin = 12;
/** A press that moves less than this is a click, so it does not lift the big player out of the room. */
const threshold = 4;
const arrowSteps: Record<string, Point> = {
  ArrowLeft: { x: -16, y: 0 }, ArrowRight: { x: 16, y: 0 },
  ArrowUp: { x: 0, y: -16 }, ArrowDown: { x: 0, y: 16 },
};

function fit(point: Point, bounds: DOMRect) {
  return clampPosition(point, { width: document.documentElement.clientWidth, height: window.innerHeight }, bounds, margin);
}

/**
 * The radio's case, small or big, moved by its title bar. The mini player
 * always floats. The big one stands in the room, above the stage, until it is
 * moved; from then on it floats where it was left (`position`), until it is put
 * back.
 *
 * Lifting it out moves it to the end of the page, which replaces the element
 * under the pointer. So a drag is followed from the window, not from the grip.
 */
export function FloatingRadio({ mini, skin, artwork, position, onMove, describedBy, title, controls, children }: {
  mini: boolean; skin: PlayerSkin; artwork: boolean; position: Point | null; onMove: (point: Point) => void;
  describedBy?: string; title: ReactNode; controls: ReactNode; children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const grip = useRef<HTMLButtonElement>(null);
  const endDrag = useRef<(() => void) | null>(null);
  const refocus = useRef(false);
  // Where it is during a drag, or pushed back inside a smaller window; saved only when it is let go.
  const [held, setHeld] = useState<Point | null>(null);
  const [saved, setSaved] = useState(position);
  if (saved !== position) { setSaved(position); setHeld(null); }
  const point = held ?? position;
  const docked = !mini && !point;

  useLayoutEffect(() => {
    if (refocus.current) grip.current?.focus();
    refocus.current = false;
    const node = panel.current;
    if (!node || docked) return;
    const contain = () => {
      const rect = node.getBoundingClientRect();
      const next = fit({ x: rect.left, y: rect.top }, rect);
      if (rect.left !== next.x || rect.top !== next.y) setHeld(next);
    };
    contain();
    window.addEventListener("resize", contain);
    const observer = new ResizeObserver(contain);
    observer.observe(node);
    return () => { window.removeEventListener("resize", contain); observer.disconnect(); };
  }, [docked]);
  useLayoutEffect(() => () => endDrag.current?.(), []);

  function start(event: ReactPointerEvent<HTMLElement>) {
    // The menus open outside this bar in the page but inside it for React.
    if (!event.isPrimary || event.button !== 0 || !panel.current || !(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return;
    const pressed = event.target.closest("button");
    if (pressed && pressed !== grip.current) return;
    const { pointerId, clientX, clientY } = event;
    const rect = panel.current.getBoundingClientRect();
    // By share of the width: floating, the big player can be narrower than it was in the room.
    const share = (clientX - rect.left) / rect.width, top = clientY - rect.top;
    let last: Point | null = null;
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId || !panel.current) return;
      if (!last && Math.hypot(next.clientX - clientX, next.clientY - clientY) < threshold) return;
      const bounds = panel.current.getBoundingClientRect();
      last = fit({ x: next.clientX - share * bounds.width, y: next.clientY - top }, bounds);
      setHeld(last);
    };
    const end = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      if (next.type === "pointerup") move(next);
      endDrag.current?.();
      if (last) onMove(last);
    };
    // Let go outside the window and no pointerup arrives, only later moves with nothing pressed.
    const track = (next: PointerEvent) => next.buttons & 1 ? move(next) : end(next);
    endDrag.current?.();
    endDrag.current = () => {
      window.removeEventListener("pointermove", track);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      endDrag.current = null;
    };
    window.addEventListener("pointermove", track);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }

  function step(event: KeyboardEvent<HTMLButtonElement>) {
    const by = arrowSteps[event.key];
    if (!by || !panel.current) return;
    event.preventDefault();
    const rect = panel.current.getBoundingClientRect();
    const next = fit({ x: rect.left + by.x, y: rect.top + by.y }, rect);
    refocus.current = docked;
    setHeld(next);
    onMove(next);
  }

  const label = mini ? "Move mini player" : "Move radio";
  const player = <section ref={panel} data-room-radio data-radio-mini={mini || undefined} data-radio-floating={!docked || undefined} data-radio-skin={skin}
    data-radio-art={artwork || undefined} aria-label={RADIO_NAME} aria-describedby={describedBy}
    className={cn("radio-deck", mini ? "radio-mini" : "@container/radio", docked && "mx-3 mt-2 max-w-4xl flex-none sm:mx-4 sm:mt-3")}
    style={point ? { left: point.x, top: point.y, right: "auto", bottom: "auto" } : undefined}>
    <header className={mini ? "radio-mini-bar" : "radio-titlebar"} data-radio-handle onPointerDown={start}>
      <button ref={grip} type="button" className={mini ? "radio-mini-grip" : "radio-grip"} aria-label={label}
        aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight" title="Drag to move or use the arrow keys" onKeyDown={step}>
        <GripVertical aria-hidden />{mini && title}
      </button>
      {!mini && title}
      {controls}
    </header>
    {children}
  </section>;
  return docked ? player : createPortal(player, document.body);
}
