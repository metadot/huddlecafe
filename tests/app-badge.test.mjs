import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

function loadSource(relativePath) {
  const filename = path.resolve(relativePath);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(() => ({}), sourceModule, sourceModule.exports);
  return sourceModule.exports;
}

const { createSharedBadge } = loadSource("src/lib/app-badge.ts");

/** BroadcastChannel stand-ins on one bus: a message reaches every other open channel, never the sender. */
function bus() {
  const open = new Set();
  return () => {
    const channel = {
      onmessage: null,
      postMessage(data) {
        for (const other of open) if (other !== channel) other.onmessage?.({ data: structuredClone(data) });
      },
      close() { open.delete(channel); },
    };
    open.add(channel);
    return channel;
  };
}

// Value: protects=with two app windows open, the icon shows something is waiting while any window
// has unread messages; fails_when=a window with nothing unread clears the badge the other set, or a
// window closing (or signing out) leaves a badge nobody has; why_new=review of helpdesk-1975;
// seam=BroadcastChannel and the badge setter, both supplied here; no_claim=how each OS draws it
test("windows share the app badge: it shows the highest count any open window has", () => {
  const channel = bus();
  const badge = { a: [], b: [] };
  const a = createSharedBadge({ channel: channel(), id: "a", setBadge: (n) => badge.a.push(n) });
  a.set(3);
  assert.equal(badge.a.at(-1), 3);

  const b = createSharedBadge({ channel: channel(), id: "b", setBadge: (n) => badge.b.push(n) });
  assert.equal(badge.b.at(-1), 3, "a window that opens learns what the others have waiting");
  b.set(0);
  assert.equal(badge.b.at(-1), 3, "a window with nothing unread does not clear the other's badge");
  assert.equal(badge.a.at(-1), 3);

  b.set(5);
  assert.equal(badge.a.at(-1), 5);
  a.set(0);
  assert.equal(badge.a.at(-1), 5);

  b.close();
  assert.equal(badge.a.at(-1), 0, "the window holding the count closes: the badge goes with it");
  assert.equal(badge.b.at(-1), 0, "and a window closing on its own last count clears it too");
});

// Added after review. Value: protects=a window that vanished without saying goodbye (a discarded
// tab, a killed process) stops holding the badge up, and closing twice is harmless;
// fails_when=a peer's last count is kept forever, or a second close throws on a closed channel;
// why_new=review of helpdesk-1975; seam=a clock and the channel, supplied here; no_claim=timers
test("a window that stops repeating its count drops off the badge", () => {
  const channel = bus();
  let now = 0;
  const badge = [];
  const a = createSharedBadge({ channel: channel(), id: "a", setBadge: (n) => badge.push(n), now: () => now });
  const b = createSharedBadge({ channel: channel(), id: "b", setBadge: () => {}, now: () => now });
  b.set(4);
  assert.equal(badge.at(-1), 4);

  now = 30_000;
  b.tick(); // b is alive: it repeats its count
  a.tick();
  assert.equal(badge.at(-1), 4);

  // b's tab is discarded: no goodbye, no more repeats.
  now = 30_000 + createSharedBadge.STALE_MS + 1;
  a.tick();
  assert.equal(badge.at(-1), 0, "its count expires");

  a.close();
  assert.doesNotThrow(() => a.close(), "closing twice is harmless");
  assert.doesNotThrow(() => a.set(2), "and a closed badge ignores counts");
});

// Added after review. Value: protects=a window closing leaves the badge showing the other windows'
// counts; fails_when=the closing window clears the shared icon and the others, whose own numbers did
// not change, never put it back; why_new=caught while fixing review of helpdesk-1975; seam=the channel
test("a window closing leaves the other windows' count on the icon", () => {
  const channel = bus();
  const icon = [];
  const a = createSharedBadge({ channel: channel(), id: "a", setBadge: (n) => icon.push(["a", n]) });
  const b = createSharedBadge({ channel: channel(), id: "b", setBadge: (n) => icon.push(["b", n]) });
  a.set(3);
  b.set(5);
  assert.equal(icon.at(-1)[1], 5);
  b.close();
  assert.equal(icon.at(-1)[1], 3, "the icon goes back to what window a has, not to nothing");
});
