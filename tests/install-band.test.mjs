import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

function loadSource(relativePath, dependencies = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name), sourceModule, sourceModule.exports,
  );
  return sourceModule.exports;
}

const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
  iphoneChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/138.0.0.0 Mobile/15E148 Safari/604.1",
  // iPadOS asks for the desktop site, so its user agent is a Mac's.
  ipad: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15",
  android: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36",
  androidFirefox: "Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0",
  macSafari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15",
  macChrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36",
  windowsEdge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36 Edg/138.0.0.0",
  windowsFirefox: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0",
};

/** A browser tab: display mode `browser` unless told otherwise, with storage and window events. */
function browser(t, { displayMode = "browser", standalone, referrer = "", userAgent = UA.macChrome, maxTouchPoints = 0, storage = new Map() } = {}) {
  const handlers = new Map();
  const documentHandlers = new Map();
  const mediaHandlers = new Set();
  const env = { displayMode };
  const globals = {
    window: {
      localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
      addEventListener: (type, listener) => handlers.set(type, [...(handlers.get(type) ?? []), listener]),
      matchMedia: (query) => ({ matches: query === `(display-mode: ${env.displayMode})`, addEventListener: (_type, listener) => mediaHandlers.add(listener) }),
    },
    navigator: { userAgent, platform: /Macintosh/.test(userAgent) ? "MacIntel" : "Linux", maxTouchPoints, ...(standalone === undefined ? {} : { standalone }) },
    document: { referrer, addEventListener: (type, listener) => documentHandlers.set(type, [...(documentHandlers.get(type) ?? []), listener]) },
  };
  const previous = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    for (const [name, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  const install = loadSource("src/lib/install.ts");
  const fire = (type, event = {}) => { for (const listener of handlers.get(type) ?? []) listener(event); };
  const switchDisplay = (mode) => { env.displayMode = mode; for (const listener of mediaHandlers) listener(); };
  const fireDocument = (type) => { for (const listener of documentHandlers.get(type) ?? []) listener({}); };
  return { install, fire, fireDocument, switchDisplay, storage };
}

function promptEvent(outcome = "accepted") {
  const event = { prevented: false, prompted: 0, preventDefault() { event.prevented = true; },
    prompt: async () => { event.prompted += 1; }, userChoice: Promise.resolve({ outcome }) };
  return event;
}

test("an installed app is recognised by its display mode, iOS standalone or a TWA referrer", (t) => {
  const { install } = browser(t);
  const env = (overrides) => ({ matchMedia: () => ({ matches: false }), navigator: {}, referrer: "", ...overrides });
  assert.equal(install.isInstalledApp(env()), false, "a plain tab");
  for (const mode of ["standalone", "fullscreen", "minimal-ui", "window-controls-overlay"]) {
    assert.equal(install.isInstalledApp(env({ matchMedia: (query) => ({ matches: query === `(display-mode: ${mode})` }) })), true, mode);
  }
  assert.equal(install.isInstalledApp(env({ matchMedia: (query) => ({ matches: query === "(display-mode: browser)" }) })), false);
  assert.equal(install.isInstalledApp(env({ navigator: { standalone: true } })), true, "iOS Home Screen");
  assert.equal(install.isInstalledApp(env({ navigator: { standalone: false } })), false, "iOS Safari tab");
  assert.equal(install.isInstalledApp(env({ referrer: "android-app://com.example.huddlecafe/" })), true, "Android TWA");
});

test("each browser gets the install route it actually has", (t) => {
  const { install } = browser(t);
  const platform = (userAgent, maxTouchPoints = 0) => install.installPlatform({ userAgent, maxTouchPoints, platform: /Macintosh/.test(userAgent) ? "MacIntel" : "" });
  assert.equal(platform(UA.iphone), "ios");
  assert.equal(platform(UA.iphoneChrome), "ios", "every iOS browser installs through the share sheet");
  assert.equal(platform(UA.ipad, 5), "ios", "an iPad that reports itself as a Mac");
  assert.equal(platform(UA.android), "android");
  assert.equal(platform(UA.androidFirefox), "android");
  assert.equal(platform(UA.macSafari), "mac-safari");
  assert.equal(platform(UA.macChrome), "chromium-desktop");
  assert.equal(platform(UA.windowsEdge), "chromium-desktop");
  assert.equal(platform(UA.windowsFirefox), "firefox-desktop");
  assert.equal(platform("curl/8.0"), "other");
  // Value: protects=a non-Chromium, non-Firefox desktop browser off a Mac gets the generic guide, not the Mac-only "File → Add to Dock" steps; fails_when=the mac-safari rule stops requiring Macintosh and matches any "Version/… Safari/" UA; why_new=only curl/8.0 reached "other", which no Safari-shaped rule could ever match; seam=none; no_claim=that GNOME Web can actually install the app.
  const linuxWebKit = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
  assert.equal(platform(linuxWebKit), "other", "GNOME Web is WebKit, but it is not a Mac");

  const text = (guide) => guide.steps.map((step) => step.map((part) => typeof part === "string" ? part : part.ui ?? `[${part.icon}]`).join("")).join("\n");
  assert.equal(install.installGuide("ios").device, "phone");
  assert.equal(install.installGuide("ios", { ipad: true }).device, "iPad");
  assert.match(text(install.installGuide("ios")), /Add to Home Screen/);
  assert.match(text(install.installGuide("ios")), /\[share\]/);
  assert.match(text(install.installGuide("android")), /Add to Home screen|Install app/);
  assert.equal(install.installGuide("chromium-desktop").device, "computer");
  assert.match(text(install.installGuide("chromium-desktop")), /\[install\]/);
  assert.match(text(install.installGuide("mac-safari")), /Add to Dock/);
  assert.match(text(install.installGuide("firefox-desktop")), /Chrome, Edge or Safari/);
  for (const platformName of ["ios", "android", "mac-safari", "chromium-desktop", "firefox-desktop", "other"]) {
    const guide = install.installGuide(platformName);
    assert.ok(guide.steps.length >= 3, `${platformName} is a step-by-step guide`);
    assert.ok(guide.intro.length > 0);
  }
});

test("the band is hidden inside the installed app and shown in a browser tab", (t) => {
  assert.equal(browser(t, { displayMode: "standalone" }).install.installBandState(), "hidden");
  assert.equal(browser(t, { userAgent: UA.iphone, standalone: true }).install.installBandState(), "hidden");
  assert.equal(browser(t).install.installBandState(), "steps");
});

test("Chromium's install prompt turns the band into a one-click install, and installing hides it", async (t) => {
  const { install, fire } = browser(t);
  let changes = 0;
  install.subscribeToInstallBand(() => { changes += 1; });
  const event = promptEvent("accepted");
  fire("beforeinstallprompt", event);
  assert.equal(event.prevented, true, "our band stands in for Chrome's mini-infobar");
  assert.equal(install.installBandState(), "prompt");
  assert.equal(await install.promptInstall(), "accepted");
  assert.equal(event.prompted, 1);
  assert.equal(install.installBandState(), "hidden");
  assert.ok(changes >= 2);
  assert.equal(await install.promptInstall(), "unavailable", "a prompt can only be shown once");
});

test("declining the browser's prompt falls back to the written steps", async (t) => {
  const { install, fire } = browser(t);
  fire("beforeinstallprompt", promptEvent("dismissed"));
  assert.equal(await install.promptInstall(), "dismissed");
  assert.equal(install.installBandState(), "steps");
});

// Value: protects=a browser prompt that throws (stale event, InvalidStateError) leaves the band on the written steps instead of an unhandled rejection and a dead Install button; fails_when=promptInstall stops catching prompt()/userChoice failures or stops notifying; why_new=every other prompt test resolves; seam=none; no_claim=which browsers actually reject here.
test("a browser prompt that fails falls back to the written steps", async (t) => {
  const { install, fire } = browser(t);
  let changes = 0;
  install.subscribeToInstallBand(() => { changes += 1; });
  const event = promptEvent();
  event.prompt = async () => { throw new DOMException("The prompt() method must be called with a user gesture", "NotAllowedError"); };
  fire("beforeinstallprompt", event);
  const before = changes;
  assert.equal(await install.promptInstall(), "unavailable");
  assert.equal(install.installBandState(), "steps");
  assert.ok(changes > before, "the band re-renders without the Install button");
});

test("installing from the browser's own menu hides the band too", (t) => {
  const { install, fire } = browser(t);
  fire("appinstalled");
  assert.equal(install.installBandState(), "hidden");
});

test("the band notices when this tab turns into the app", (t) => {
  const { install, switchDisplay } = browser(t);
  let changes = 0;
  install.subscribeToInstallBand(() => { changes += 1; });
  assert.equal(install.installBandState(), "steps");
  switchDisplay("standalone");
  assert.ok(changes >= 1);
  assert.equal(install.installBandState(), "hidden");
});

test("not now hides the band for a month, in every tab, then it comes back", (t) => {
  const { install, storage } = browser(t);
  const now = Date.parse("2026-11-07T12:00:00Z");
  install.dismissInstallBand(now);
  assert.equal(storage.get(install.DISMISSED_KEY), String(now));
  assert.equal(install.installBandState(now + 1000), "hidden");

  // A fresh tab reads the dismissal from storage.
  const other = browser(t, { storage });
  assert.equal(other.install.installBandState(now + install.DISMISS_FOR_MS - 1), "hidden");
  assert.equal(other.install.installBandState(now + install.DISMISS_FOR_MS + 1), "steps");
});

// Value: protects=clicking "Not now" re-renders the band away at once, and a tab already open hides its band when another tab dismisses it; fails_when=dismissInstallBand stops calling notify, the storage listener goes or stops filtering on the key, or unsubscribing leaves the listener behind; why_new=the existing test only reads installBandState() directly, which useSyncExternalStore never does without a notification; seam=none; no_claim=real cross-tab StorageEvent delivery in a browser.
test("not now re-renders this tab and every open tab", (t) => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  const here = browser(t);
  let hereChanges = 0;
  here.install.subscribeToInstallBand(() => { hereChanges += 1; });
  here.install.dismissInstallBand(now);
  assert.equal(hereChanges, 1, "the band that was clicked re-renders");

  const open = browser(t, { storage: here.storage });
  let openChanges = 0;
  const unsubscribe = open.install.subscribeToInstallBand(() => { openChanges += 1; });
  open.fire("storage", { key: "some.other.key" });
  assert.equal(openChanges, 0, "unrelated storage writes leave the band alone");
  open.fire("storage", { key: open.install.DISMISSED_KEY });
  assert.equal(openChanges, 1, "the other tab's dismissal reaches this one");
  assert.equal(open.install.installBandState(now + 1000), "hidden");
  unsubscribe();
  open.fire("storage", { key: open.install.DISMISSED_KEY });
  assert.equal(openChanges, 1, "an unmounted band is not called again");
});

// Value: protects=in a private window whose storage throws, the band still renders and "Not now" still hides it for this tab; fails_when=the try/catch around getItem or setItem goes (installBandState throws and takes the layout down) or dismissedHere is only set after a successful write; why_new=every existing test uses a working Map-backed storage; seam=none; no_claim=which exact browsers throw on storage access.
test("a window that refuses storage still shows the band and still lets you dismiss it", (t) => {
  const { install } = browser(t);
  const refuse = () => { throw new DOMException("The operation is insecure.", "SecurityError"); };
  globalThis.window.localStorage = { getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.equal(install.installBandState(), "steps");
  assert.doesNotThrow(() => install.dismissInstallBand());
  assert.equal(install.installBandState(), "hidden", "hidden for this tab, even though nothing was saved");
});

test("a dismissal saved under the old key name still hides the band after the rename", (t) => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  const storage = new Map([["dropin.install.dismissedAt", String(now - 1000)]]);
  const { install } = browser(t, { storage });
  assert.equal(install.DISMISSED_KEY, "huddlecafe.install.dismissedAt");
  assert.equal(install.installBandState(now), "hidden");
  assert.equal(storage.get("huddlecafe.install.dismissedAt"), String(now - 1000));
});

// Value: protects=a tab left open for more than a month brings the band back, whether the dismissal was saved or only held in memory; fails_when=the in-tab dismissal is a flag with no expiry, so a long-lived tab (or a private window) hides the band for good; why_new=the month test only reads the dismissal from storage in a fresh tab (found in review); seam=none; no_claim=that anything re-renders the band at the moment the month runs out.
test("not now lasts a month in the tab that said it too", (t) => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  const saved = browser(t);
  saved.install.dismissInstallBand(now);
  assert.equal(saved.install.installBandState(now + saved.install.DISMISS_FOR_MS - 1), "hidden");
  assert.equal(saved.install.installBandState(now + saved.install.DISMISS_FOR_MS + 1), "steps");

  const unsaved = browser(t);
  const refuse = () => { throw new DOMException("The operation is insecure.", "SecurityError"); };
  globalThis.window.localStorage = { getItem: refuse, setItem: refuse, removeItem: refuse };
  unsaved.install.dismissInstallBand(now);
  assert.equal(unsaved.install.installBandState(now + 1000), "hidden");
  assert.equal(unsaved.install.installBandState(now + unsaved.install.DISMISS_FOR_MS + 1), "steps");
});

function loadBand(state, { userAgent = UA.macChrome, maxTouchPoints = 0, outcome = "accepted", guideOpen = false } = {}) {
  const element = (tag) => function TestElement({ children, ...props }) { return React.createElement(tag, props, children); };
  const calls = { dismissed: 0, prompted: 0, guide: [] };
  const realInstall = loadSource("src/lib/install.ts");
  const band = loadSource("src/components/install/install-band.tsx", {
    react: { ...React, useSyncExternalStore: () => state, useState: () => [guideOpen, (open) => { calls.guide.push(open); }] },
    "@/lib/install": { ...realInstall, installBandState: () => state, subscribeToInstallBand: () => () => {},
      dismissInstallBand: () => { calls.dismissed += 1; }, promptInstall: async () => { calls.prompted += 1; return outcome; } },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/dialog": {
      Dialog: ({ open, children }) => open ? React.createElement("div", { "data-dialog": true }, children) : null,
      DialogContent: element("div"), DialogDescription: element("p"), DialogHeader: element("div"), DialogTitle: element("h2"),
    },
  });
  globalThis.navigator = { userAgent, maxTouchPoints, platform: /Macintosh/.test(userAgent) ? "MacIntel" : "" };
  return { ...band, calls };
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement(tree)) return [];
  if (typeof tree.type === "function" && !tree.type.name.startsWith("Test")) return nodes(tree.type(tree.props));
  return [tree, ...nodes(tree.props.children)];
}

test("in a browser tab the band carries the Huddle Cafe icon and the call to install it", (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => Object.defineProperty(globalThis, "navigator", saved));
  const { InstallBand } = loadBand("steps");
  const html = renderToStaticMarkup(React.createElement(InstallBand));
  assert.match(html, /data-install-band/);
  assert.match(html, /<img[^>]*src="\/icon-192.png"/);
  assert.match(html, /Install Huddle Cafe on your computer/);
  assert.match(html, /Show me how/);
});

test("the band says phone on a phone and offers a one-click install when the browser can", (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => Object.defineProperty(globalThis, "navigator", saved));
  const phone = renderToStaticMarkup(React.createElement(loadBand("steps", { userAgent: UA.iphone }).InstallBand));
  assert.match(phone, /Install Huddle Cafe on your phone/);
  const ipad = renderToStaticMarkup(React.createElement(loadBand("steps", { userAgent: UA.ipad, maxTouchPoints: 5 }).InstallBand));
  assert.match(ipad, /Install Huddle Cafe on your iPad/);

  const { InstallBand, calls } = loadBand("prompt", { userAgent: UA.android });
  const tree = nodes(React.createElement(InstallBand));
  const install = tree.find((node) => node.type?.name === "TestElement" && node.props.children === "Install");
  assert.ok(install, "an Install button");
  install.props.onClick();
  assert.equal(calls.prompted, 1);
  const dismiss = tree.find((node) => node.props?.["aria-label"] === "Not now");
  dismiss.props.onClick();
  assert.equal(calls.dismissed, 1);
});

test("the band renders nothing inside the installed app", (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => Object.defineProperty(globalThis, "navigator", saved));
  assert.equal(renderToStaticMarkup(React.createElement(loadBand("hidden").InstallBand)), "");
});

test("the step-by-step guide lists every step for this browser", (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => Object.defineProperty(globalThis, "navigator", saved));
  const { InstallGuideSteps } = loadBand("steps", { userAgent: UA.iphone });
  const html = renderToStaticMarkup(React.createElement(InstallGuideSteps, { platform: "ios" }));
  assert.equal((html.match(/<li/g) ?? []).length, 4);
  assert.match(html, /Add to Home Screen/);
  assert.match(html, /Open as Web App/);
});

// Value: protects=declining (or a stale) browser prompt drops the user into the written steps, accepting does not, and "How?"/"Show me how" open them; fails_when=install() stops opening the guide on "dismissed"/"unavailable", opens it on "accepted", or a guide button loses its onClick; why_new=the existing click test stubs promptInstall to "accepted" and discards setGuideOpen; seam=none; no_claim=the Radix dialog's own open/close behaviour.
test("declining the browser's prompt opens the written steps, accepting it does not", async (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => Object.defineProperty(globalThis, "navigator", saved));
  const button = (tree, label) => tree.find((node) => node.type?.name === "TestElement" && node.props.children === label);

  for (const outcome of ["dismissed", "unavailable"]) {
    const { InstallBand, calls } = loadBand("prompt", { userAgent: UA.android, outcome });
    button(nodes(React.createElement(InstallBand)), "Install").props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.prompted, 1);
    assert.deepEqual(calls.guide, [true], `${outcome}: the steps open instead`);
  }

  const accepted = loadBand("prompt", { userAgent: UA.android, outcome: "accepted" });
  const tree = nodes(React.createElement(accepted.InstallBand));
  button(tree, "Install").props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(accepted.calls.guide, [], "installed: nothing left to explain");
  button(tree, "How?").props.onClick();
  assert.deepEqual(accepted.calls.guide, [true], "How? opens the steps");

  const steps = loadBand("steps");
  button(nodes(React.createElement(steps.InstallBand)), "Show me how").props.onClick();
  assert.deepEqual(steps.calls.guide, [true]);
});

// Value: protects=the open guide is titled for this device, lists this browser's steps, and offers "Install Huddle Cafe now" only when the browser can install on a click, which closes the guide and prompts; fails_when=the `state === "prompt"` guard goes (a dead install button in Safari/Firefox), the dialog passes the wrong platform/ipad to the steps, or the button stops closing the guide; why_new=no existing test renders the band with the guide open; seam=none; no_claim=dialog focus, layout or animation.
test("the open guide shows this device's steps and a one-click install only where the browser has one", async (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => Object.defineProperty(globalThis, "navigator", saved));

  const ipad = renderToStaticMarkup(React.createElement(loadBand("steps", { userAgent: UA.ipad, maxTouchPoints: 5, guideOpen: true }).InstallBand));
  assert.match(ipad, /<h2[^>]*>.*Install Huddle Cafe on your iPad<\/h2>/s);
  assert.match(ipad, /Add to Home Screen/, "an iPad gets the iOS steps, not the Mac's");
  assert.doesNotMatch(ipad, /Add to Dock/);
  assert.doesNotMatch(ipad, /Install Huddle Cafe now/, "Safari has no prompt to show");

  const android = loadBand("prompt", { userAgent: UA.android, guideOpen: true });
  const tree = nodes(React.createElement(android.InstallBand));
  const html = renderToStaticMarkup(React.createElement(android.InstallBand));
  assert.equal((html.match(/<li[ >]/g) ?? []).length, 4);
  assert.match(html, /Install app/);
  const installNow = tree.find((node) => node.type?.name === "TestElement" && node.props.children === "Install Huddle Cafe now");
  assert.ok(installNow, "a one-click install inside the guide");
  installNow.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(android.calls.prompted, 1);
  assert.deepEqual(android.calls.guide, [false], "the guide closes for the browser's own dialog");
});

test("the app shell mounts the band above everything else", () => {
  const layout = readFileSync("src/app/(main)/layout.tsx", "utf8");
  assert.match(layout, /<InstallBand \/>/);
  const css = readFileSync("src/app/globals.css", "utf8");
  assert.match(css, /html:has\(\[data-install-band\]\) \.chat-shell:not\(\[data-chat-open="true"\]\) \{\s*height: calc\(100dvh - var\(--install-band-height\)\);/,
    "the shell gives up the band's height instead of pushing below the fold");
});

/** Every rule in globals.css whose selector mentions the band, with the at-rule it sits in. */
function bandRules(css) {
  const rules = [];
  const stack = [];
  let selector = "";
  for (const char of css.replace(/\/\*[\s\S]*?\*\//g, "")) {
    if (char === "{") { stack.push(selector.trim()); selector = ""; }
    else if (char === "}") { stack.pop(); selector = ""; }
    else if (char === ";") selector = "";
    else selector += char;
    if (char === "{" && stack.at(-1).includes("data-install-band")) rules.push({ selector: stack.at(-1), within: stack.slice(0, -1) });
  }
  return rules;
}

// Value: protects=the band never fights the layout it shares the screen with: the open chat sheet keeps its keyboard-aware height, the phone drawer and its button, and a top-corner mini call all move below the band, and the band steps aside on short screens where the chat's own height queries would otherwise fire; fails_when=a band rule outranks .chat-shell[data-chat-open] again, a rule loses its min-height guard, or the drawer, toggle or mini call stop being offset; why_new=the mount test only checked that some band rule existed, and review found five layout collisions it let through; seam=none; no_claim=pixel layout in a real browser (checked by hand at 1440x900 and 390x844).
test("the band moves what is pinned to the top of the screen and never squeezes the chat", () => {
  const css = readFileSync("src/app/globals.css", "utf8");
  const rules = bandRules(css);
  assert.ok(rules.length >= 4);
  for (const rule of rules) {
    assert.ok(rule.within.some((at) => /@media \(min-height: 600px\)/.test(at)), `${rule.selector} only applies where the band is shown`);
    // An open chat is a fixed layer at every width. Where it is a sheet (under
    // 1024px) it is sized to the keyboard and covers the band; where it is a
    // column it starts below the band, or the band's buttons are unreachable.
    if (/\.chat-shell\[data-chat-open="true"\]/.test(rule.selector)) {
      assert.ok(rule.within.some((at) => /@media \(min-width: 1024px\)/.test(at)), `${rule.selector} only applies where the chat is a column`);
    } else if (/\.chat-shell/.test(rule.selector)) {
      assert.match(rule.selector, /\.chat-shell:not\(\[data-chat-open="true"\]\)/, `${rule.selector} leaves the open chat sheet alone`);
    }
  }
  const openColumn = rules.find((rule) => /\.chat-shell\[data-chat-open="true"\]/.test(rule.selector));
  assert.ok(openColumn, "an open chat on a wide screen starts below the band");
  const body = css.slice(css.indexOf(openColumn.selector)).split("}")[0];
  assert.match(body, /top: calc\(var\(--chat-visible-top, 0px\) \+ var\(--install-band-height\)\)/);
  assert.match(body, /height: calc\(var\(--chat-visible-height, 100dvh\) - var\(--install-band-height\)\)/);
  // The keyboard-on-a-short-screen query sizes the panel to the visible
  // viewport; the shell above it is now the band's height shorter.
  const panel = rules.find((rule) => /\.chat-shell\[data-chat-open="true"\] \.chat-panel/.test(rule.selector));
  assert.ok(panel?.within.some((at) => /@container huddlecafe-chat \(max-height: 520px\)/.test(at)), "the open panel shrinks with its shell when the keyboard is up");
  assert.match(css.slice(css.indexOf(panel.selector)).split("}")[0], /height: calc\(var\(--chat-visible-height, 100dvh\) - var\(--install-band-height\)\)/);
  const selectors = rules.map((rule) => rule.selector).join("\n");
  assert.match(selectors, /\[data-nav-toggle\]/, "the phone's drawer button");
  assert.match(selectors, /\[data-workspace-rail\]/, "the drawer's rail");
  assert.match(selectors, /\[data-nav-column\]/, "the drawer's list");
  assert.match(selectors, /\[data-mini-call\]\[data-corner\^="top"\]/, "a call resting in a top corner");
  // Complementary queries: a 599.5px viewport (browser zoom) must not show
  // the band without the rules that make room for it.
  assert.match(css, /@media not all and \(min-height: 600px\) \{\s*\.install-band \{ display: none; \}/, "short screens have no room for it");
  assert.match(css, /@supports not selector\(:has\(\*\)\) \{\s*\.install-band \{ display: none; \}/, "a browser that cannot make room for it does not show it");
});

// Value: protects=a "Not now" stamped in the future (a clock set ahead, then corrected) does not hide the band for longer than a month from now; fails_when=the expiry check accepts timestamps later than now; why_new=every dismissal test stamps the present; seam=none; no_claim=none beyond protects.
test("a dismissal from the future does not count", (t) => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  const { install, storage } = browser(t);
  storage.set(install.DISMISSED_KEY, String(now + 10 * 24 * 60 * 60 * 1000));
  assert.equal(install.installBandState(now), "steps");
});

// Value: protects=someone who installed Huddle Cafe is not asked to install it again in a browser tab (a link from email opens a tab on desktop), for a month after they last opened the app; fails_when=the install is only remembered in the tab that saw it, or opening the installed app stops refreshing the memory; why_new=installedHere is per tab and display-mode only sees the current window; seam=none; no_claim=iOS, where the Home Screen app and Safari do not share storage.
test("a browser tab knows the app is installed on this device", (t) => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  Date.now = () => now;
  const app = browser(t, { displayMode: "standalone" });
  assert.equal(app.install.installBandState(now), "hidden");
  const tab = browser(t, { storage: app.storage });
  assert.equal(tab.install.installBandState(now + 1000), "hidden", "opening the app remembered it");
  assert.equal(tab.install.installBandState(now + tab.install.DISMISS_FOR_MS + 1), "steps", "an app not opened for a month may have been uninstalled");

  const other = browser(t);
  let changes = 0;
  other.install.subscribeToInstallBand(() => { changes += 1; });
  const fresh = browser(t, { storage: other.storage });
  fresh.fire("appinstalled");
  other.fire("storage", { key: other.install.INSTALLED_KEY });
  assert.equal(changes, 1, "an install in another tab hides the band here at once");
  assert.equal(other.install.installBandState(now + 1000), "hidden");
});

// Value: protects=a double click on Install shows one browser prompt and does not open the written steps over it; fails_when=a second promptInstall during a pending prompt returns "unavailable"; why_new=every prompt test clicks once; seam=none; no_claim=what Chrome does with a second prompt() call.
test("clicking Install twice shows one prompt and one answer", async (t) => {
  const { install, fire } = browser(t);
  let accept;
  const event = { prompted: 0, preventDefault() {}, prompt: async () => { event.prompted += 1; },
    userChoice: new Promise((resolve) => { accept = () => resolve({ outcome: "accepted" }); }) };
  fire("beforeinstallprompt", event);
  const first = install.promptInstall();
  const second = install.promptInstall();
  accept();
  assert.deepEqual(await Promise.all([first, second]), ["accepted", "accepted"]);
  assert.equal(event.prompted, 1);
});

// Value: protects=a tab that sat open (or asleep) past a month's "Not now" shows the band again when the person comes back to it; fails_when=nothing notifies the band when the tab becomes visible, so useSyncExternalStore keeps the stale "hidden"; why_new=the expiry tests call installBandState directly, which React never does without a notification (found in review); seam=none; no_claim=a re-render at the exact moment of expiry while the tab is in front.
test("coming back to the tab rechecks the band", (t) => {
  const { install, fireDocument } = browser(t);
  let changes = 0;
  install.subscribeToInstallBand(() => { changes += 1; });
  fireDocument("visibilitychange");
  assert.equal(changes, 1);
});

// Value: protects=Chrome's install prompt is caught on every page, so someone who signs in (a client-side move from /auth/verify into the app) still gets the one-click Install; fails_when=the listener only loads with the signed-in shell; why_new=the band itself is mounted only in the (main) layout; seam=none; no_claim=when exactly Chrome fires beforeinstallprompt.
test("the install prompt is caught before the app shell loads", () => {
  const root = readFileSync("src/app/layout.tsx", "utf8");
  assert.match(root, /<InstallListener \/>/);
  const listener = readFileSync("src/components/install/install-listener.tsx", "utf8");
  assert.match(listener, /^"use client";/);
  assert.match(listener, /subscribeToInstallBand/);
});

// Value: protects=a browser window in F11 fullscreen does not mark the app as installed for a month; fails_when=the install memory is stamped for display-mode fullscreen, which plain browser fullscreen can match; why_new=found in review on the install memory; seam=none; no_claim=which browsers match display-mode fullscreen for F11.
test("a fullscreen browser window is not remembered as the installed app", (t) => {
  const storage = new Map();
  browser(t, { displayMode: "fullscreen", storage });
  const tab = browser(t, { storage });
  assert.equal(storage.has(tab.install.INSTALLED_KEY), false);
  assert.equal(tab.install.installBandState(), "steps");
});

// An installed app paints its window in the page's theme-color, and falls back
// to the manifest's the moment the page has none. Next re-mounts <head> on every
// re-render, so the page's tag leaves the document and a new one arrives a beat
// later. If the fallback is a different colour, Chrome re-themes the whole
// window twice per re-render and never frees what it built for the old colour:
// measured at about 0.9 MB of its browser process per change, which is how a
// Huddle Cafe window left open took Chrome down after a few hours.
test("the manifest and the page name the same theme colour", () => {
  const { default: manifest } = loadSource("src/app/manifest.ts");
  // The layout's real export, not its source text: a pattern over the file would
  // read a commented-out line as happily as a live one. Nothing the layout
  // imports has a say in its viewport, so all of it is stubbed.
  const font = () => ({ variable: "" });
  const { viewport } = loadSource("src/app/layout.tsx", {
    "next/font/google": { Geist: font, Geist_Mono: font },
    "next/headers": {}, "drizzle-orm": {}, "./globals.css": {},
    "@/lib/db": {}, "@/lib/db/schema": {}, "@/lib/auth": {}, "@/lib/themes": {},
    "@/lib/effective-theme": {}, "@/lib/last-workspace": {},
    "@/components/motion/motion-provider": {}, "@/components/install/install-listener": {},
  });
  assert.match(viewport.themeColor, /^#[0-9a-f]{6}$/, "layout.tsx exports a viewport with one themeColor");
  assert.equal(manifest().theme_color, viewport.themeColor);
});

// Value: protects=the installed app has a Huddle Cafe icon that Android can crop to any shape and
// iOS can show on the Home Screen; fails_when=the manifest names an icon file that is missing, or
// drops the maskable pair, so Android shrinks the any-purpose icon into a white circle;
// why_new=the app icons were replaced with Huddle Cafe's own; seam=none; no_claim=how each
// platform renders the artwork
test("the manifest lists standard and maskable icons at 192 and 512, and every file exists", () => {
  const { default: manifest } = loadSource("src/app/manifest.ts");
  const icons = manifest().icons;
  for (const purpose of ["any", "maskable"]) {
    for (const size of ["192x192", "512x512"]) {
      const icon = icons.find((i) => i.sizes === size && (i.purpose ?? "any") === purpose);
      assert.ok(icon, `a ${purpose} icon at ${size}`);
      assert.ok(existsSync(path.join("public", icon.src)), `public${icon.src} exists`);
    }
  }
  for (const file of ["src/app/favicon.ico", "src/app/apple-icon.png"]) {
    assert.ok(existsSync(file), `${file} exists`);
  }
});
