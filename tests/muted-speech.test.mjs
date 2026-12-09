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
const { createMutedSpeechDetector, MUTED_SPEECH } = loadSource("src/lib/voice/muted-speech.ts");

/** Feed `levels` one sample every 100 ms from `start`; returns the time after the last. */
function feed(detector, levels, start = 0) {
  let now = start;
  for (const level of levels) { detector.sample(level, now); now += 100; }
  return now;
}
const LOUD = MUTED_SPEECH.threshold * 3;
const HUSH = MUTED_SPEECH.threshold / 4;

// Value: protects=talking while muted is noticed within about a second, a cough or a door is not,
// and the alert goes once you stop; fails_when=a single loud moment raises the alert, speech with
// natural gaps never does, or it never clears; why_new=people talked to a room that could not hear
// them (helpdesk-1960); seam=levels and times supplied here; no_claim=how loud a microphone reads
test("talking while muted is noticed, a single noise is not, and it clears when you stop", () => {
  const changes = [];
  const detector = createMutedSpeechDetector({ onChange: (talking) => changes.push(talking) });

  let now = feed(detector, [LOUD, LOUD, HUSH, HUSH, HUSH, HUSH, HUSH, HUSH, HUSH, HUSH, HUSH, HUSH]);
  assert.deepEqual(changes, [], "a cough (two loud samples) is not talking");

  // Speech: loud with short gaps, for about a second.
  now = feed(detector, [LOUD, LOUD, HUSH, LOUD, LOUD, LOUD, HUSH, LOUD, LOUD], now);
  assert.deepEqual(changes, [true], "talking with natural gaps raises it");

  now = feed(detector, Array(10).fill(HUSH), now);
  assert.deepEqual(changes, [true], "a pause between sentences keeps it up");
  now = feed(detector, Array(20).fill(HUSH), now);
  assert.deepEqual(changes, [true, false], "a few quiet seconds clear it");

  detector.sample(LOUD, now);
  detector.reset();
  feed(detector, [LOUD, LOUD, LOUD, LOUD], now + 100);
  assert.deepEqual(changes, [true, false], "reset (unmuting) forgets what came before");
});
