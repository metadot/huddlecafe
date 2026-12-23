import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const nodeRequire = createRequire(import.meta.url);

function load(file, dependencies = {}, env = "development") {
  const { outputText } = ts.transpileModule(readFileSync(path.resolve(file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const loaded = { exports: {} };
  new Function("require", "module", "exports", "process", outputText)(
    (name) => (name in dependencies ? dependencies[name] : nodeRequire(name)),
    loaded, loaded.exports, { env: { NODE_ENV: env }, cwd: () => process.cwd() },
  );
  return loaded.exports;
}

const loadDevSounds = () => load("src/lib/dev/sounds.ts", {
  "@/lib/audio/sounds": load("src/lib/audio/sounds.ts"),
  "@/lib/audio/chat-sounds": load("src/lib/audio/chat-sounds.ts", { "@/lib/browser-storage": {} }),
});

// Value: protects=the sounds page counts every place a cue is played, whatever the call looks like;
// fails_when=a ternary, a second line or the knocker's own knock is missed or counted as another
// sound; why_new=the page is new; seam=none; no_claim=how the page looks (checked in a browser)
test("sound uses are found by reading the calls", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "dev-sounds-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "nested"));
  writeFileSync(path.join(root, "nested/a.tsx"), [
    'playSound(now.mic === "join" ? "unmute" : "mute");',
    "playChatSound(",
    '  "knock",',
    "  { self: true },",
    ");",
    'playChatSound("knock");',
    '// playSound("leave")',
    "playSound(whichever);",
  ].join("\n"));
  const uses = loadDevSounds().findSoundUses(root);
  assert.deepEqual(uses.map(({ sound, line }) => [sound, line]), [
    ["unmute", 1], ["mute", 1], ["knock:self", 2], ["knock", 6], [null, 8],
  ]);
  assert.equal(uses[0].file, "nested/a.tsx");
});

// Value: protects=a sound used twice is flagged, and so are two sounds with the same notes;
// fails_when=the count or the comparison is dropped; why_new=the page is new; seam=none;
// no_claim=whether two different tunes are easy to tell apart
test("a sound used twice, or sharing its notes, is flagged", () => {
  const { listSounds } = loadDevSounds();
  const use = (sound) => ({ sound, file: "a.ts", line: 1, code: "" });
  const sounds = new Map(listSounds([use("join"), use("join"), use("leave")]).map((sound) => [sound.id, sound]));
  assert.equal(sounds.get("join").reused, true);
  assert.equal(sounds.get("leave").reused, false);
  assert.equal(sounds.get("mute").uses.length, 0);
  assert.deepEqual(sounds.get("send").sameNotesAs, ["screenViewed"]);
  assert.deepEqual(sounds.get("screenViewed").sameNotesAs, ["send"]);
  assert.deepEqual(sounds.get("leave").sameNotesAs, [], "the same notes backwards are another sound");
});

// Value: protects=the page really lists all the app's sounds; fails_when=a cue is played through a
// new wrapper or from a new audio source the page does not read; why_new=the page is new;
// seam=none; no_claim=the radio, which is music, or the system's own notification sound
test("every sound in the app is on the page and none escapes it", () => {
  const { findSoundUses, listSounds } = loadDevSounds();
  const uses = findSoundUses(path.resolve("src"));
  assert.deepEqual(uses.filter((use) => use.sound === null), [], "name the sound at the call");
  const unused = listSounds(uses).filter((sound) => sound.uses.length === 0).map((sound) => sound.id);
  assert.deepEqual(unused, [], "played nowhere, or through a function findSoundUses does not know");

  const sources = readdirSync("src", { recursive: true })
    .filter((file) => /\.tsx?$/.test(file) && /createOscillator\(|createBufferSource\(|new Audio\(/.test(readFileSync(path.join("src", file), "utf8")))
    .map((file) => file.split(path.sep).join("/")).sort();
  assert.deepEqual(sources, ["lib/audio/chat-sounds.ts", "lib/audio/sounds.ts", "lib/room-radio/session.ts"]);
});

// Value: protects=the dev tools are routes on the development server only, and a production image
// never carries src/, TypeScript or the crowd seed for them; fails_when=a page is named page.tsx, a
// build accepts .dev.tsx, or shipped code imports the tools; why_new=the pages are new; seam=none; no_claim=Next's own use of pageExtensions
test("the dev tools are routes in development only", () => {
  assert.deepEqual(readdirSync("src/app/(main)/dev", { recursive: true }).filter((file) => /\.tsx?$/.test(file)).sort(),
    ["page.dev.tsx", path.join("sounds", "page.dev.tsx")]);
  const own = /^(app\/\(main\)\/dev|components\/dev|lib\/dev)\/|^actions\/dev-tools\.ts$/;
  const importers = readdirSync("src", { recursive: true }).map((file) => file.split(path.sep).join("/"))
    .filter((file) => /\.tsx?$/.test(file) && !own.test(file)
      && /components\/dev\/|lib\/dev\/|actions\/dev-tools|fake-people-seed"/.test(readFileSync(path.join("src", file), "utf8")));
  assert.deepEqual(importers, []);
  const extensions = (env) => load("next.config.ts", {}, env).default.pageExtensions;
  assert.ok(extensions("development").includes("dev.tsx"));
  for (const env of ["production", "test", ""]) assert.deepEqual(extensions(env), ["tsx", "ts", "jsx", "js"]);
});

// Value: protects=a preview is heard while chat sounds are muted, on Do not disturb, and twice in a
// row; fails_when=it goes through playChatSound's rules; why_new=previewChatSound is new;
// seam=none; no_claim=real Web Audio output
test("a preview ignores mute, do not disturb and the gap between cues", async () => {
  let played = 0;
  const param = { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} };
  class FakeAudioContext {
    state = "suspended"; currentTime = 0; destination = {};
    async resume() { this.state = "running"; }
    createOscillator() { return { frequency: param, connect() {}, start() { played += 1; }, stop() {} }; }
    createGain() { return { gain: param, connect() {} }; }
  }
  const saved = { window: globalThis.window, AudioContext: globalThis.AudioContext };
  globalThis.window = { addEventListener() {}, removeEventListener() {}, localStorage: { setItem() {} } };
  globalThis.AudioContext = FakeAudioContext;
  try {
    const chat = load("src/lib/audio/chat-sounds.ts", { "@/lib/browser-storage": { readStorageItem: () => null } });
    chat.setChatSoundsMuted(true);
    chat.setChatSoundsDoNotDisturb(true);
    assert.equal(await chat.previewChatSound("notify"), true, "the first click wakes the context and plays");
    assert.equal(await chat.previewChatSound("notify"), true);
    assert.equal(played, 4);
  } finally {
    Object.assign(globalThis, saved);
  }
});
