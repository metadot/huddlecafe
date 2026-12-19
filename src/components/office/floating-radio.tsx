"use client";

import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { GripVertical } from "lucide-react";
import { clampPosition } from "@/lib/mini-call-position";
import type { PlayerSkin, RadioLayout } from "@/lib/room-radio/player-settings";

type Point = NonNullable<RadioLayout["position"]>;
const margin = 12;
const arrowSteps: Record<string, Point> = {
  ArrowLeft: { x: -16, y: 0 }, ArrowRight: { x: 16, y: 0 },
  ArrowUp: { x: 0, y: -16 }, ArrowDown: { x: 0, y: 16 },
};

function fit(point: Point, bounds: DOMRect) {
  return clampPosition(point, { width: document.documentElement.clientWidth, height: window.innerHeight }, bounds, margin);
}

export function FloatingRadio({ skin, artwork, position, onMove, controls, children }: {
  skin: PlayerSkin; artwork: boolean; position: Point | null; onMove: (point: Point) => void;
  controls: ReactNode; children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const grab = useRef<{ id: number; offset: Point } | null>(null);
  const [point, setPoint] = useState(position);

  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    const contain = () => {
      const rect = node.getBoundingClientRect();
      const next = fit({ x: rect.left, y: rect.top }, rect);
      if (rect.left !== next.x || rect.top !== next.y) setPoint(next);
    };
    contain();
    window.addEventListener("resize", contain);
    const observer = new ResizeObserver(contain);
    observer.observe(node);
    return () => { window.removeEventListener("resize", contain); observer.disconnect(); };
  }, []);

  function start(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0 || !panel.current) return;
    const rect = panel.current.getBoundingClientRect();
    grab.current = { id: event.pointerId, offset: { x: event.clientX - rect.left, y: event.clientY - rect.top } };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent<HTMLButtonElement>, drop = false) {
    const drag = grab.current;
    if (!drag || drag.id !== event.pointerId || !panel.current) return;
    const next = fit({ x: event.clientX - drag.offset.x, y: event.clientY - drag.offset.y }, panel.current.getBoundingClientRect());
    setPoint(next);
    if (drop) {
      grab.current = null;
      onMove(next);
    }
  }

  return createPortal(<section ref={panel} data-room-radio data-radio-mini data-radio-skin={skin}
    data-radio-art={artwork || undefined} aria-label="Room radio" className="radio-deck radio-mini"
    style={point ? { left: point.x, top: point.y, right: "auto", bottom: "auto" } : undefined}>
    <header className="radio-mini-bar">
      <button type="button" className="radio-mini-grip" aria-label="Move mini player" aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
        title="Drag to move or use the arrow keys" onPointerDown={start} onPointerMove={event => move(event)}
        onPointerUp={event => move(event, true)} onLostPointerCapture={event => {
          if (grab.current?.id !== event.pointerId || !panel.current) return;
          grab.current = null;
          const { x, y } = panel.current.getBoundingClientRect();
          onMove({ x, y });
        }}
        onKeyDown={event => {
          const step = arrowSteps[event.key];
          if (!step || !panel.current) return;
          event.preventDefault();
          const rect = panel.current.getBoundingClientRect();
          const next = fit({ x: rect.left + step.x, y: rect.top + step.y }, rect);
          setPoint(next);
          onMove(next);
        }}>
        <GripVertical aria-hidden /><span>Room radio</span>
      </button>
      {controls}
    </header>
    {children}
  </section>, document.body);
}
