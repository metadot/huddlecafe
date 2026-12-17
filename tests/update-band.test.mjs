import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

const OLD = "1111111111111111111111111111111111111111";
const NEW = "2222222222222222222222222222222222222222";
const answer = (status, body) => async () => ({ ok: status === 200, status, json: async () => body });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A tab: its visibility, its events and a hand-driven interval. */
function tab(t) {
  const on = { document: new Map(), window: new Map() };
  const state = { visible: "visible", tick: null, every: null, cleared: false };
  const events = (name) => ({ addEventListener: (type, fn) => on[name].set(type, fn), removeEventListener: (type) => on[name].delete(type) });
  const globals = {
    document: { ...events("document"), get visibilityState() { return state.visible; } },
    window: events("window"),
    setInterval: (fn, every) => { state.tick = fn; state.every = every; return 7; },
    clearInterval: () => { state.cleared = true; },
  };
  const saved = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => { for (const [name, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; } });
  return { state, on, lib: loadSource("src/lib/update-check.ts") };
}

// Value: protects=a tab is told to reload only when the server names another real commit; fails_when=the updating page
// (503), an outage, a build with no commit or a broken answer reads as a new version; why_new=old tabs fail after a
// deploy; seam=fetch; no_claim=the health route's own answer
test("only a healthy server that names a commit can say there is a new version", async () => {
  const { serverCommit } = loadSource("src/lib/update-check.ts");
  const asked = [];
  assert.equal(await serverCommit(async (url, options) => { asked.push([url, options.cache, options.signal instanceof AbortSignal]); return answer(200, { commit: NEW })(); }), NEW);
  assert.deepEqual(asked, [["/api/health", "no-store", true]], "never from the browser's cache, and with a time limit");
  for (const [why, reply] of [
    ["the updating page", answer(503, { code: "HC_MAINTENANCE", commit: NEW })],
    ["no commit", answer(200, { commit: "unknown" })],
    ["not text", answer(200, { commit: 42 })],
    ["offline", async () => { throw new TypeError("Failed to fetch"); }],
    ["not JSON", async () => ({ ok: true, json: async () => { throw new SyntaxError("<html>"); } })],
  ]) assert.equal(await serverCommit(reply), null, why);
});

// Value: protects=the check runs at once, every minute and when the tab is looked at again, never in a hidden tab or twice
// at a time, takes the message back after a rollback, and stops; fails_when=a hidden tab polls, an unknown answer shows
// or hides the message, or a closed page goes on asking; why_new=as above; seam=stub timers and events
test("the tab checks for another build while it is looked at, and takes the message back after a rollback", async (t) => {
  const { state, on, lib } = tab(t);
  const told = [];
  let commit = OLD;
  let asked = 0;
  const stop = lib.watchForUpdate(OLD, (available) => told.push(available), async () => { asked++; return commit; });
  await settle();
  assert.deepEqual([asked, told], [1, [false]], "asked at once: the same build");
  assert.equal(state.every, 60_000);
  commit = NEW; state.tick(); await settle();
  assert.deepEqual(told, [false, true], "another build");
  commit = null; state.tick(); await settle();
  assert.deepEqual(told, [false, true], "an answer that says nothing changes nothing");
  commit = OLD; on.window.get("focus")(); await settle();
  assert.deepEqual(told, [false, true, false], "a rollback takes the message back");
  state.visible = "hidden"; state.tick(); await settle();
  assert.equal(asked, 4, "a hidden tab asks nothing");
  state.visible = "visible"; commit = NEW; on.document.get("visibilitychange")(); await settle();
  assert.deepEqual([asked, told.at(-1)], [5, true], "coming back to the tab asks");
  state.tick(); state.tick(); await settle();
  assert.equal(asked, 6, "one check at a time");
  stop(); state.tick?.(); await settle();
  assert.deepEqual([asked, state.cleared, on.window.size, on.document.size], [6, true, 0, 0], "stopped");
});

// Value: protects=a check that hangs is given up, so the next one can run; fails_when=the abort is dropped;
// why_new=found in review; seam=a fetch that only ends when aborted, and a short stand-in timer; no_claim=real networks
test("a check that hangs is given up", async (t) => {
  const { serverCommit, UPDATE_CHECK_TIMEOUT_MS } = loadSource("src/lib/update-check.ts");
  const real = globalThis.setTimeout;
  let waited = null;
  globalThis.setTimeout = (fn, ms) => { waited = ms; return real(fn, 1); };
  t.after(() => { globalThis.setTimeout = real; });
  const hangs = (_url, { signal }) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); });
  const late = new Promise((resolve) => { real(() => resolve("still waiting"), 500); });
  assert.equal(await Promise.race([serverCommit(hangs), late]), null);
  assert.equal(waited, UPDATE_CHECK_TIMEOUT_MS);
});

/** The band with its state set by hand: [loaded build, available]. `build` is what a later render passes. */
function band({ build = OLD, loaded = build, available = false, inCall = false } = {}) {
  const reloads = [];
  const watched = [];
  const cleanups = [];
  let stops = 0;
  const values = [loaded, available];
  let hook = 0;
  const { UpdateBand } = loadSource("src/components/update/update-band.tsx", {
    react: { ...React, useState: () => [values[hook++], () => {}], useSyncExternalStore: (_subscribe, get) => get(), useEffect: (run) => { cleanups.push(run()); } },
    "lucide-react": { RefreshCw: () => null },
    "@/components/ui/button": { Button: ({ children, onClick }) => { reloads.push(onClick); return React.createElement("button", null, children); } },
    "@/lib/update-check": { callHere: () => inCall, subscribeToCallHere: () => () => {}, watchForUpdate: (commit) => { watched.push(commit); return () => { stops++; }; } },
  });
  const html = renderToStaticMarkup(UpdateBand({ build, children: React.createElement("p", null, "install band") }));
  // What a person sees: the hidden install band is not part of it.
  const seen = html.replace(/<div class="hidden">.*$/, "");
  return { html, text: seen.replace(/<[^>]+>/g, "|"), reloads, watched, leave: () => { for (const stop of cleanups) stop?.(); return stops; } };
}

test("a new build shows New version available and Reload now in place of the install band", (t) => {
  const quiet = band();
  assert.match(quiet.text, /install band/);
  assert.doesNotMatch(quiet.text, /New version/);
  assert.match(quiet.html, /role="status"/, "the live region is there before the message, so it is read out");

  const shown = band({ available: true });
  assert.match(shown.text, /New version available\./);
  assert.match(shown.text, /Reload now/);
  assert.doesNotMatch(shown.text, /install band|your call/);
  assert.match(shown.html, /data-install-band/, "the install band's layout rules make room for it");
  assert.match(shown.html, /<div class="hidden"><p>install band<\/p><\/div>/, "hidden, not removed: its open steps stay open");
  assert.match(quiet.html, /<div class="contents"><p>install band<\/p><\/div>/);
  const saved = Object.getOwnPropertyDescriptor(globalThis, "window");
  let reloaded = 0;
  Object.defineProperty(globalThis, "window", { value: { location: { reload: () => { reloaded++; } } }, configurable: true, writable: true });
  t.after(() => { if (saved) Object.defineProperty(globalThis, "window", saved); else delete globalThis.window; });
  assert.equal(reloaded, 0, "never by itself");
  shown.reloads[0]();
  assert.equal(reloaded, 1, "the button reloads");

  assert.match(band({ available: true, inCall: true }).text, /Reloading drops your call\./);
  assert.doesNotMatch(band({ available: true, inCall: true }).html, /truncate|line-clamp-1/, "the warning wraps on a phone, never cut");
});

test("a build that names no commit is never watched", () => {
  assert.deepEqual(band().watched, [OLD]);
  assert.deepEqual(band({ build: NEW, loaded: OLD }).watched, [OLD], "a later render of the layout does not change what this tab loaded");
  assert.equal(band().leave(), 1, "leaving the page stops the checks");
  assert.deepEqual(band({ build: null }).watched, []);
  const layout = readFileSync("src/app/(main)/layout.tsx", "utf8");
  assert.match(layout, /<UpdateBand build=\{buildCommit\(\)\}>\s*\{workspaces\.length > 0 && <InstallBand \/>\}\s*<\/UpdateBand>/,
    "updates stay visible during setup, but the browser install prompt waits for a workspace");
});

test("the band knows about a call in this tab only", () => {
  const { callHere, reportCallHere, subscribeToCallHere } = loadSource("src/lib/update-check.ts");
  let heard = 0;
  const stop = subscribeToCallHere(() => { heard++; });
  reportCallHere(true); reportCallHere(true);
  assert.deepEqual([callHere(), heard], [true, 1]);
  stop(); reportCallHere(false);
  assert.deepEqual([callHere(), heard], [false, 1]);
  const presence = readFileSync("src/components/presence/call-presence.tsx", "utf8");
  assert.match(presence, /reportCallHere\(connected\)/);
  assert.match(presence, /reportCallHere\(false\)/);
});
