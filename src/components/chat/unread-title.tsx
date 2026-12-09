"use client";

import { useEffect, useRef, useState } from "react";

import { createSharedBadge } from "@/lib/app-badge";

const PREFIX = /^\(\d+\+?\)\s*/;

/**
 * A sound only reaches someone who has this tab open and focused. The tab
 * strip is the other half: a count in the title and a dot on the favicon say
 * something is waiting while they are reading something else.
 */
export function UnreadTitle({ count }: { count: number }) {
  useEffect(() => {
    const label = count > 0 ? `(${count > 99 ? "99+" : count}) ` : "";

    const apply = () => {
      // Never make a <title> of our own: with none yet, the route's is still
      // streaming in, and it would land ahead of ours — the browser shows the
      // first one, so the tab would read with no count.
      if (!document.querySelector("title")) return;
      const current = document.title;
      const base = current.replace(PREFIX, "");
      const wanted = `${label}${base}`;
      if (current !== wanted) document.title = wanted;
    };

    apply();
    // Next renders the title from route metadata, so it overwrites an
    // imperative change on hydration and on every navigation, sometimes with
    // a new element rather than new text. Watching the whole head, not one
    // title node, puts the count back each time rather than fighting over
    // who wrote last. Writing an unchanged title is a no-op, so this settles.
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { childList: true, characterData: true, subtree: true });

    return () => {
      observer.disconnect();
      if (document.querySelector("title")) document.title = document.title.replace(PREFIX, "");
    };
  }, [count]);

  // Repaint when the palette changes, not only when the count does: an admin switching
  // the workspace theme leaves the unread count alone, and the badge would otherwise keep
  // the previous theme's colours until the next message arrived.
  // An installed app (Dock, Home Screen) has no tab strip: its icon carries the
  // count instead. Browsers without app badges, or ones that refuse (the page
  // is not installed, iOS without notification permission), keep the title
  // and favicon above.
  // Other windows of the app share the icon, so the count goes through them
  // (createSharedBadge): a window with nothing unread must not clear theirs.
  const badge = useRef<{ set(count: number): void; close(): void } | null>(null);
  useEffect(() => {
    // No app badges here (most desktop browsers outside an installed app):
    // nothing to share, so no channel to keep open.
    if (typeof navigator === "undefined" || !("setAppBadge" in navigator)) return;
    if (typeof BroadcastChannel === "undefined") {
      badge.current = { set: setAppBadge, close: () => setAppBadge(0) };
    } else {
      badge.current = createSharedBadge({
        channel: new BroadcastChannel("huddlecafe:app-badge"),
        id: crypto.randomUUID(),
        setBadge: setAppBadge,
      });
    }
    const shared = badge.current;
    // A closing window runs no effect cleanup: say goodbye on the way out.
    const leave = () => shared.close();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      shared.close();
      if (badge.current === shared) badge.current = null;
    };
  }, []);
  useEffect(() => {
    badge.current?.set(count);
  }, [count]);

  const [themeTick, setThemeTick] = useState(0);
  useEffect(() => {
    const root = document.documentElement;
    const observer = new MutationObserver(() => setThemeTick((tick) => tick + 1));
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')];
    // Nothing to badge, or a browser without canvas: the title still carries it.
    if (!count) return;

    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext("2d");
    if (!context) return;

    const source = links[0]?.href;
    const previous = links.map((link) => ({ link, href: link.href }));
    let cancelled = false;

    const paint = (image?: CanvasImageSource) => {
      if (cancelled) return;
      context.clearRect(0, 0, 64, 64);
      if (image) context.drawImage(image, 0, 0, 64, 64);
      // Canvas cannot read a custom property, so the badge reads the resolved values off
      // the document and falls back to the default theme's. Hardcoding them meant the
      // favicon kept the old brand purple on a navy ring no matter which theme was on.
      const token = (name: string, fallback: string) =>
        getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
      context.beginPath();
      context.arc(46, 18, 17, 0, Math.PI * 2);
      context.fillStyle = token("--accent-text", "#7aa2f7");
      context.fill();
      context.lineWidth = 5;
      context.strokeStyle = token("--canvas", "#16161e");
      context.stroke();
      const badged = canvas.toDataURL("image/png");
      for (const { link } of previous) link.href = badged;
    };

    if (source) {
      const image = new Image();
      image.onload = () => paint(image);
      // A favicon the canvas refuses to read still gets the plain dot.
      image.onerror = () => paint();
      image.src = source;
    } else {
      paint();
    }

    return () => {
      cancelled = true;
      for (const { link, href } of previous) link.href = href;
    };
  }, [count, themeTick]);

  return null;
}

type BadgingNavigator = {
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

/** Put `count` on the installed app's icon, or take the badge off at zero. */
function setAppBadge(count: number): void {
  if (typeof navigator === "undefined") return;
  const badging = navigator as BadgingNavigator;
  try {
    const done = count > 0 ? badging.setAppBadge?.(count) : badging.clearAppBadge?.();
    // Not installed, or no permission: the title and favicon still say it.
    void done?.catch(() => {});
  } catch {
    // A browser that throws instead of rejecting is the same case.
  }
}
