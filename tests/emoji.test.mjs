import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

function loadSource(relativePath, dependencies = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name), sourceModule, sourceModule.exports,
  );
  return sourceModule.exports;
}

const emoji = loadSource("src/lib/emoji.ts");

// Value: protects=emoji insertion is plain text at the caret; fails_when=an emoji lands at the end, splits the draft wrongly, or passes the composer's limit
test("emoji insert at caret, search, and categories", () => {
  assert.deepEqual(emoji.insertAtCaret("hello world", 5, 5, "😀"), { value: "hello😀 world", caret: 7 });
  assert.deepEqual(emoji.insertAtCaret("hello", 1, 4, "🎉"), { value: "h🎉o", caret: 3 });
  assert.equal(emoji.insertAtCaret("ab", 2, 2, "😀", 3), null, "over the character limit is refused");
  assert.equal(emoji.insertAtCaret("ab", 0, 2, "😀", 2).value, "😀", "replacing a selection can fit");
  assert.ok(emoji.searchEmoji("cat").some((e) => e.char === "🐱"));
  assert.ok(emoji.searchEmoji("party").some((e) => e.char === "🎉"));
  assert.deepEqual(emoji.searchEmoji("  "), []);
  assert.ok(emoji.EMOJI_CATEGORIES.length >= 5 && emoji.EMOJI_CATEGORIES.every((c) => c.emojis.length > 0));
  assert.ok(!JSON.stringify(emoji.EMOJI_CATEGORIES).toLowerCase().includes("klipy"), "the dataset is ours, no provider");
});
