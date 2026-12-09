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
