import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

function loadSource(relativePath) {
  const filename = path.join(root, relativePath);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(createRequire(filename), sourceModule, sourceModule.exports);
  return sourceModule.exports;
}

const { resolveStageLayout } = loadSource("src/lib/stage-layout.ts");

const cam = (key) => ({ key, isScreenShare: false });
const share = (key, session = `${key}-session`) => ({ key, isScreenShare: true, shareSessionKey: session });

test("no screen share and no selection is the equal grid", () => {
  assert.deepEqual(resolveStageLayout([cam("a"), cam("b")], {}), { mode: "grid" });
  assert.deepEqual(resolveStageLayout([], {}), { mode: "grid" });
});

test("a screen share is spotlighted with every other track in the bottom strip", () => {
  const layout = resolveStageLayout([cam("a"), share("s"), cam("b")], {});
  assert.deepEqual(layout, { mode: "spotlight", featuredKey: "s", stripKeys: ["a", "b"] });
});

test("a lone screen share fills the stage with no strip", () => {
  assert.deepEqual(resolveStageLayout([share("s")], {}), { mode: "spotlight", featuredKey: "s", stripKeys: [] });
});

test("dismissing the featured share (clicking it) returns to the equal grid for that share session", () => {
  const tracks = [cam("a"), share("s", "session-1")];
  assert.deepEqual(
    resolveStageLayout(tracks, { dismissedShareSessionKeys: new Set(["session-1"]) }),
    { mode: "grid" }
  );
  // The same person sharing again is a new session: it spotlights again.
  assert.deepEqual(
    resolveStageLayout([cam("a"), share("s", "session-2")], { dismissedShareSessionKeys: new Set(["session-1"]) }),
    { mode: "spotlight", featuredKey: "s", stripKeys: ["a"] }
  );
});

test("dismissing one share does not suppress a second, undismissed share", () => {
  const tracks = [share("s1", "session-1"), cam("a"), share("s2", "session-2")];
  assert.deepEqual(
    resolveStageLayout(tracks, { dismissedShareSessionKeys: new Set(["session-1"]) }),
    { mode: "spotlight", featuredKey: "s2", stripKeys: ["s1", "a"] }
  );
});

test("dismissing a second share does not resurrect the first dismissed share", () => {
  const tracks = [share("s1", "session-1"), cam("a"), share("s2", "session-2")];
  assert.deepEqual(
    resolveStageLayout(tracks, { dismissedShareSessionKeys: new Set(["session-1", "session-2"]) }),
    { mode: "grid" }
  );
});

test("clicking a tile selects it: a camera gets the side featured view, a share the spotlight", () => {
  const tracks = [cam("a"), cam("b"), share("s")];
  assert.deepEqual(
    resolveStageLayout(tracks, { selectedKey: "b" }),
    { mode: "featured", featuredKey: "b", stripKeys: ["a", "s"] }
  );
  // Even a dismissed share spotlights again when it is clicked on purpose.
  assert.deepEqual(
    resolveStageLayout(tracks, { selectedKey: "s", dismissedShareSessionKeys: new Set(["s-session"]) }),
    { mode: "spotlight", featuredKey: "s", stripKeys: ["a", "b"] }
  );
});

test("a selection for a track that is gone falls back to the share spotlight, then the grid", () => {
  assert.deepEqual(
    resolveStageLayout([cam("a"), share("s")], { selectedKey: "gone" }),
    { mode: "spotlight", featuredKey: "s", stripKeys: ["a"] }
  );
  assert.deepEqual(resolveStageLayout([cam("a")], { selectedKey: "gone" }), { mode: "grid" });
});

test("with two shares the first is featured and the second stays in the strip", () => {
  assert.deepEqual(
    resolveStageLayout([share("s1"), cam("a"), share("s2")], {}),
    { mode: "spotlight", featuredKey: "s1", stripKeys: ["a", "s2"] }
  );
});

test("expanded sharing temporarily overrides a camera selection and dismissed share without changing either", () => {
  const tracks=[cam("a"),share("s")];
  const dismissedShareSessionKeys=new Set(["s-session"]);
  const options={selectedKey:"a",dismissedShareSessionKeys};
  assert.deepEqual(resolveStageLayout(tracks,{...options,focusScreenShare:true}),{mode:"spotlight",featuredKey:"s",stripKeys:["a"]});
  assert.equal(resolveStageLayout(tracks,options).featuredKey,"a","return restores the prior camera selection");
  assert.deepEqual([...dismissedShareSessionKeys],["s-session"]);
  assert.equal(resolveStageLayout([cam("a")],{...options,focusScreenShare:true}).featuredKey,"a","ending the last share restores ordinary layout");
});
