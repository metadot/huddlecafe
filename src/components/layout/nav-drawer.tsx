"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Menu, X } from "lucide-react";
import { useCompactRoomNavigation } from "./compact-room-navigation";

/**
 * On a narrow viewport the workspace rail and the room list stop being columns
 * and become one drawer over the content: two fixed sidebars would otherwise
 * eat a phone's whole width and leave the room itself a sliver.
 *
 * The open state is published on <html data-nav-open>, so the layout rules
 * live in CSS next to the rest of the responsive behaviour instead of being
 * threaded through every column as props.
 */

interface NavDrawerValue {
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
}

const NavDrawerContext = createContext<NavDrawerValue>({ open: false, setOpen: () => {}, toggle: () => {} });

export function useNavDrawer() {
  return useContext(NavDrawerContext);
}

const PHONE = "(max-width: 767px)";
const watchPhone = (notify: () => void) => {
  const query = window.matchMedia(PHONE);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
};

/** Whether the columns are currently a drawer rather than columns. */
export function useIsPhone(): boolean {
  return useSyncExternalStore(watchPhone, () => window.matchMedia(PHONE).matches, () => false);
}

/**
 * Whether a drawer column is off the screen right now. A column translated
 * out of view is still in the tab order, so its owner marks it `inert`.
 * React drives this rather than an effect over the DOM: the room list streams
 * in with its route, long after any effect here would have run.
 */
export function useDrawerHidden(): boolean {
  const phone = useIsPhone();
  const compact = useCompactRoomNavigation();
  const { open } = useNavDrawer();
  return (phone || compact) && !open;
}

export function NavDrawerProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const previous = useRef(pathname);
  const compact = useCompactRoomNavigation();
  const phone = useIsPhone();
  // A drawer state must not outlive the layout that provides its controls.
  if (open && !phone && !compact) setOpen(false);

  useEffect(() => {
    document.documentElement.dataset.navOpen = open ? "true" : "false";
    return () => { delete document.documentElement.dataset.navOpen; };
  }, [open]);

  // Choosing a room is the reason the drawer was opened: get out of the way.
  useEffect(() => {
    if (previous.current !== pathname) {
      previous.current = pathname;
      setOpen(false);
    }
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // The drawer's columns mark themselves inert while they are off the screen
  // (useDrawerHidden). The other direction is here, because what sits behind
  // the open drawer belongs to the route: a scrim stops a pointer but not a
  // Tab, so the room, the room chat and a private conversation are made inert
  // while the drawer is over them.
  useEffect(() => {
    const phone = window.matchMedia(PHONE);
    const behind = () => document.querySelectorAll<HTMLElement>("[data-office-area],[data-chat-panel],[data-standalone-chat]");
    const apply = () => {
      for (const node of behind()) node.toggleAttribute("inert", (phone.matches || compact) && open);
    };
    apply();
    phone.addEventListener("change", apply);
    return () => {
      phone.removeEventListener("change", apply);
      for (const node of behind()) node.removeAttribute("inert");
    };
  }, [open, pathname, compact]);

  const toggle = useCallback(() => setOpen((value) => !value), []);

  return (
    <NavDrawerContext.Provider value={{ open, setOpen, toggle }}>
      {children}
    </NavDrawerContext.Provider>
  );
}

/** The button that opens the drawer. Hidden by CSS where the columns fit. */
export function NavDrawerToggle() {
  const drawer = useNavDrawer();
  return (
    <button
      type="button"
      data-nav-toggle
      aria-expanded={drawer.open}
      aria-controls="huddlecafe-nav-drawer"
      aria-label={drawer.open ? "Close navigation" : "Open navigation"}
      onClick={drawer.toggle}
      className="fixed left-2 top-2 z-[60] hidden h-10 w-10 items-center justify-center rounded-row border border-line bg-surface/90 text-ink-2 shadow-panel backdrop-blur transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
    >
      {drawer.open ? <X aria-hidden className="h-5 w-5" /> : <Menu aria-hidden className="h-5 w-5" />}
    </button>
  );
}

/**
 * Tapping beside the drawer closes it. Only rendered while it is open, and a
 * plain div rather than a button: the toggle above is the labelled control,
 * and a focusable element that unmounts on click drops focus to the body.
 */
export function NavDrawerScrim() {
  const drawer = useNavDrawer();
  if (!drawer.open) return null;
  return (
    <div
      data-nav-scrim
      aria-hidden
      onClick={() => drawer.setOpen(false)}
      className="fixed inset-0 z-40 hidden bg-black/55 backdrop-blur-[2px]"
    />
  );
}
