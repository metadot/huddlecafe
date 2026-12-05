import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

const { shouldMirrorVideo } = loadSource("src/lib/livekit/video-mirror.ts");

// Value: protects=your own camera reads like a mirror (your right hand on the
// right), while everyone else and every screen stays as it really is;
// fails_when=the local preview is left as the camera sees it, or a remote
// participant or a screen share gets flipped; seam=none
test("only your own camera is mirrored", () => {
  assert.equal(shouldMirrorVideo({ isLocal: true, isScreenShare: false }), true);
  assert.equal(shouldMirrorVideo({ isLocal: true, isScreenShare: true }), false, "your own screen is not a mirror");
  assert.equal(shouldMirrorVideo({ isLocal: false, isScreenShare: false }), false, "other people are seen as they are");
  assert.equal(shouldMirrorVideo({ isLocal: false, isScreenShare: true }), false);
});

test("every self-view surface mirrors the local camera and nothing else", () => {
  for (const file of ["src/components/office/office-room.tsx", "src/components/office/mini-call.tsx"]) {
    const source = readFileSync(path.join(root, file), "utf8");
    assert.match(source, /shouldMirrorVideo\(/, `${file} decides mirroring through the helper`);
    assert.match(source, /-scale-x-100/, `${file} flips the video element itself`);
    // The flip belongs to the video element, never the tile: a flipped tile
    // would mirror its name and badges too.
    assert.doesNotMatch(source, /scale-x-100[^\n]*TileAudioBadges|TileAudioBadges[^\n]*scale-x/, `${file} does not flip badges`);
  }
});
