/**
 * Is Huddle Cafe running as an installed app, and if not, how does this browser
 * install it?
 *
 * There is no single "am I installed" API. An installed web app is told apart
 * by how it is displayed: the manifest asks for `standalone`, so a launch from
 * the icon matches that display mode (or a cousin of it — a desktop app with
 * the title bar customised reports `window-controls-overlay`). iPhone and iPad
 * Safari predate the media query and set `navigator.standalone` instead, and an
 * Android app wrapping the site (a TWA) opens it with an `android-app://`
 * referrer.
 *
 * Chromium browsers also hand the page a `beforeinstallprompt` event, which
 * turns "install" into one click. Everyone else needs the steps spelled out, so
 * `installGuide` writes them per platform.
 */

import { readStorageItem } from "@/lib/browser-storage";

/** The display modes an installed app opens in; a tab is always `browser`. */
const APP_DISPLAY_MODES = ["standalone", "fullscreen", "minimal-ui", "window-controls-overlay"] as const;

export interface DisplayEnvironment {
  matchMedia: (query: string) => { matches: boolean };
  navigator: { standalone?: boolean };
  referrer: string;
}

export function isInstalledApp(env: DisplayEnvironment): boolean {
  if (env.navigator.standalone === true) return true;
  if (env.referrer.startsWith("android-app://")) return true;
  return APP_DISPLAY_MODES.some((mode) => env.matchMedia(`(display-mode: ${mode})`).matches);
}

export type InstallPlatform =
  | "ios"
  | "android"
  | "mac-safari"
  | "chromium-desktop"
  | "firefox-desktop"
  | "other";

export interface BrowserIdentity {
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
}

export function installPlatform({ userAgent: ua, platform = "", maxTouchPoints = 0 }: BrowserIdentity): InstallPlatform {
  // iPadOS reports itself as a Mac; touch points tell them apart.
  const ipadAsMac = (platform === "MacIntel" || /Macintosh/.test(ua)) && maxTouchPoints > 1;
  if (/iPhone|iPad|iPod/.test(ua) || ipadAsMac) return "ios";
  if (/Android/.test(ua)) return "android";
  if (/Firefox\//.test(ua)) return "firefox-desktop";
  if (/Chrome\/|Chromium\/|Edg\//.test(ua)) return "chromium-desktop";
  if (/Macintosh/.test(ua) && /Version\/[\d.]+.*Safari\//.test(ua)) return "mac-safari";
  return "other";
}

/** A step is prose with the names of buttons and menus picked out. */
export type StepPart = string | { ui: string } | { icon: "share" | "menu-vertical" | "menu-horizontal" | "install" };
export type InstallStep = StepPart[];

export interface InstallGuide {
  /** What the band and the guide call the device: "Install Huddle Cafe on your …". */
  device: "phone" | "iPad" | "computer";
  intro: string;
  steps: InstallStep[];
}

export function installGuide(platform: InstallPlatform, { ipad = false }: { ipad?: boolean } = {}): InstallGuide {
  switch (platform) {
    case "ios":
      return {
        device: ipad ? "iPad" : "phone",
        intro: "Huddle Cafe gets its own icon on your Home Screen, opens full screen, and can notify you when someone messages you.",
        steps: [
          ["Tap the Share button ", { icon: "share" }, ". In Safari it is in the toolbar, or under the ", { icon: "menu-horizontal" }, " button."],
          ["Scroll down and tap ", { ui: "Add to Home Screen" }, ". If it is not in the list, tap ", { ui: "View More" }, " first."],
          ["Leave ", { ui: "Open as Web App" }, " switched on, then tap ", { ui: "Add" }, "."],
          ["Open Huddle Cafe from the new icon on your Home Screen."],
        ],
      };
    case "android":
      return {
        device: "phone",
        intro: "Huddle Cafe gets its own icon on your home screen and opens without the browser around it.",
        steps: [
          ["Open your browser's menu ", { icon: "menu-vertical" }, " (top right in Chrome, bottom bar in Samsung Internet)."],
          ["Tap ", { ui: "Add to Home screen" }, " or ", { ui: "Install app" }, "."],
          ["Tap ", { ui: "Install" }, " to confirm."],
          ["Open Huddle Cafe from your home screen or app drawer."],
        ],
      };
    case "chromium-desktop":
      return {
        device: "computer",
        intro: "Huddle Cafe opens in its own window with its own icon, so the office is not one tab among forty.",
        steps: [
          ["Click the install icon ", { icon: "install" }, " at the right end of the address bar."],
          ["Click ", { ui: "Install" }, "."],
          ["No icon? In Chrome open the menu ", { icon: "menu-vertical" }, " → ", { ui: "Cast, save, and share" }, " → ", { ui: "Install page as app…" },
            "; in Edge open ", { icon: "menu-horizontal" }, " → ", { ui: "Apps" }, " → ", { ui: "Install this site as an app" }, "."],
          ["Pin Huddle Cafe to your Dock or taskbar so it is one click away."],
        ],
      };
    case "mac-safari":
      return {
        device: "computer",
        intro: "Huddle Cafe gets its own window and a place in your Dock, like any other Mac app.",
        steps: [
          ["In the menu bar, choose ", { ui: "File" }, " → ", { ui: "Add to Dock…" }, " (or the Share button ", { icon: "share" }, " → ", { ui: "Add to Dock" }, ")."],
          ["Click ", { ui: "Add" }, "."],
          ["Open Huddle Cafe from the Dock or Launchpad."],
        ],
      };
    case "firefox-desktop":
      return {
        device: "computer",
        intro: "Firefox cannot install web apps on most computers yet, but any other major browser can.",
        steps: [
          ["Open Huddle Cafe in Chrome, Edge or Safari."],
          ["Click the install icon ", { icon: "install" }, " in the address bar (Chrome, Edge), or choose ", { ui: "File" }, " → ", { ui: "Add to Dock…" }, " (Safari)."],
          ["Open Huddle Cafe from its new icon from then on."],
        ],
      };
    case "other":
      return {
        device: "computer",
        intro: "Huddle Cafe can live in its own window with its own icon, outside your browser tabs.",
        steps: [
          ["Open your browser's menu."],
          ["Look for ", { ui: "Install" }, ", ", { ui: "Install app" }, " or ", { ui: "Add to Home Screen" }, " and choose it."],
          ["Open Huddle Cafe from its new icon from then on."],
        ],
      };
  }
}

/*
 * The band's state in this tab. A module-level store rather than component
 * state, because `beforeinstallprompt` can fire before React has mounted
 * anything to hear it; the listener goes on as soon as this module loads.
 */

/** Chromium's install prompt. Not in the DOM typings; this is the part we use. */
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export type InstallBandState =
  /** Installed, dismissed lately, or rendering on the server. */
  | "hidden"
  /** The browser will install on a click. */
  | "prompt"
  /** Only the step-by-step guide can help. */
  | "steps";

export const DISMISSED_KEY = "huddlecafe.install.dismissedAt";
/**
 * When this device last ran Huddle Cafe as the installed app. A link from email
 * opens a browser tab even where the app is installed, and that tab should
 * not ask to install it again. Opening the app refreshes it; an app nobody
 * has opened for a month may have been removed, so the band may come back.
 */
export const INSTALLED_KEY = "huddlecafe.install.installedAt";
/** "Not now" means a month, not forever: the band comes back after this. */
export const DISMISS_FOR_MS = 30 * 24 * 60 * 60 * 1000;

let deferred: BeforeInstallPromptEvent | null = null;
let installedHere = false;
/** When this tab said "Not now", for a window that refuses storage. */
let dismissedHereAt = 0;
let listening = false;
let pending: Promise<PromptOutcome> | null = null;
const listeners = new Set<() => void>();

type PromptOutcome = "accepted" | "dismissed" | "unavailable";

function rememberInstalled(now = Date.now()): void {
  try {
    window.localStorage.setItem(INSTALLED_KEY, String(now));
  } catch {
    // Without storage only this tab knows; installedHere still covers it.
  }
}

export function runningAsApp(): boolean {
  return isInstalledApp({ matchMedia: (query) => window.matchMedia(query), navigator: navigator as Navigator & { standalone?: boolean }, referrer: document.referrer });
}

function notify(): void {
  for (const listener of listeners) listener();
}

function listen(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("beforeinstallprompt", (event) => {
    // Our band replaces Chrome's own mini-infobar on Android.
    event.preventDefault();
    deferred = event as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    installedHere = true;
    deferred = null;
    rememberInstalled();
    notify();
  });
  // Another tab dismissing the band, or installing the app, hides it here too.
  window.addEventListener("storage", (event) => { if (event.key === DISMISSED_KEY || event.key === INSTALLED_KEY) notify(); });
  for (const mode of APP_DISPLAY_MODES) {
    window.matchMedia?.(`(display-mode: ${mode})`).addEventListener?.("change", notify);
  }
  // Nothing re-renders the band when a month's "Not now" runs out; coming
  // back to the tab is when it matters, so recheck then.
  document.addEventListener?.("visibilitychange", notify);
  // Not `fullscreen`: an ordinary browser window in F11 can match it, and
  // would hide the band in every tab for a month.
  if (isInstalledApp({ matchMedia: (query) => query === "(display-mode: fullscreen)" ? { matches: false } : window.matchMedia(query),
    navigator: navigator as Navigator & { standalone?: boolean }, referrer: document.referrer })) rememberInstalled();
}

listen();

export function subscribeToInstallBand(listener: () => void): () => void {
  listen();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A stamp from the last month. One from the future (a clock set ahead) does not count. */
function within(at: number, now: number): boolean {
  return Number.isFinite(at) && at > 0 && at <= now && now - at < DISMISS_FOR_MS;
}

function stored(key: string): number {
  try {
    return Number(readStorageItem(window.localStorage, key));
  } catch {
    return 0;
  }
}

function dismissedRecently(now: number): boolean {
  return within(dismissedHereAt, now) || within(stored(DISMISSED_KEY), now);
}

export function installBandState(now = Date.now()): InstallBandState {
  if (typeof window === "undefined") return "hidden";
  if (installedHere || runningAsApp() || within(stored(INSTALLED_KEY), now)) return "hidden";
  if (dismissedRecently(now)) return "hidden";
  return deferred ? "prompt" : "steps";
}

export function dismissInstallBand(now = Date.now()): void {
  try {
    window.localStorage.setItem(DISMISSED_KEY, String(now));
  } catch {
    // A private window may refuse storage; the band then only hides for this tab.
  }
  dismissedHereAt = now;
  notify();
}

/**
 * Show the browser's own install dialog. Each prompt can be shown once; a
 * second click while it is up gets the same answer rather than "unavailable",
 * which would open the written steps over the browser's dialog.
 */
export function promptInstall(): Promise<PromptOutcome> {
  if (pending) return pending;
  const event = deferred;
  if (!event) return Promise.resolve("unavailable");
  deferred = null;
  pending = (async (): Promise<PromptOutcome> => {
    try {
      await event.prompt();
      const { outcome } = await event.userChoice;
      if (outcome === "accepted") installedHere = true;
      return outcome;
    } catch {
      // A stale or refused prompt (no user gesture, already shown): the
      // written steps still work, and the band offers them instead.
      return "unavailable";
    } finally {
      pending = null;
      notify();
    }
  })();
  return pending;
}
