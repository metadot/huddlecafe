import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const sourceRequire = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : sourceRequire(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

const deafen = loadSource("src/lib/livekit/deafen.ts");
const { DEAFEN_ATTRIBUTE, deafenAttribute, deafenedIdentities, isDeafened } = deafen;
const member = { id: "member", name: "Sam" };

test("only the value we write reads as deafened", () => {
  assert.equal(isDeafened({ [DEAFEN_ATTRIBUTE]: "1" }), true);
  for (const attributes of [
    undefined,
    {},
    { [DEAFEN_ATTRIBUTE]: "" },
    { [DEAFEN_ATTRIBUTE]: "0" },
    { [DEAFEN_ATTRIBUTE]: "yes" },
    { otherAttribute: "1" },
  ]) {
    assert.equal(isDeafened(attributes), false, JSON.stringify(attributes ?? null));
  }
});

test("deafening writes the flag and undeafening clears the key", () => {
  assert.deepEqual(deafenAttribute(true), { [DEAFEN_ATTRIBUTE]: "1" });
  assert.deepEqual(deafenAttribute(false), { [DEAFEN_ATTRIBUTE]: "" });
  assert.equal(isDeafened(deafenAttribute(true)), true);
  assert.equal(isDeafened(deafenAttribute(false)), false);
});

test("deafenedIdentities names exactly the deafened people", () => {
  const people = [
    { identity: "a", attributes: { [DEAFEN_ATTRIBUTE]: "1" } },
    { identity: "b", attributes: {} },
    { identity: "c", attributes: { [DEAFEN_ATTRIBUTE]: "1" } },
    { identity: "d" },
  ];
  assert.deepEqual([...deafenedIdentities(people)].sort(), ["a", "c"]);
  assert.deepEqual([...deafenedIdentities([])], []);
});

function deafenAction({
  user = member,
  canAccessRoom = () => true,
  config = { host: "http://localhost:7880", apiKey: "key", apiSecret: "secret" },
  updateParticipant = async () => {},
} = {}) {
  const updates = [];
  const actions = loadSource("src/actions/deafen.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": { canAccessRoom },
    "@/lib/livekit/server": { getLiveKitServerConfig: () => config },
    "@/lib/livekit": loadSource("src/lib/livekit/index.ts"),
    "@/lib/livekit/deafen": deafen,
    "@/lib/livekit/eviction": {
      createRoomService: () => ({
        updateParticipant: async (...args) => {
          updates.push(args);
          return updateParticipant(...args);
        },
      }),
    },
  });
  return { ...actions, updates };
}

test("the server writes the caller's deafen for their own identity in their own room", async () => {
  const action = deafenAction();
  assert.deepEqual(await action.setDeafened("office", true), { success: true, data: { deafened: true } });
  assert.deepEqual(action.updates, [[
    "office-office",
    member.id,
    { attributes: { [DEAFEN_ATTRIBUTE]: "1" } },
  ]]);
  assert.deepEqual(await action.setDeafened("office", false), { success: true, data: { deafened: false } });
  assert.deepEqual(action.updates[1][2], { attributes: { [DEAFEN_ATTRIBUTE]: "" } });
});

test("writing a deafen needs a signed-in member, and failures say so", async (t) => {
  t.mock.method(console, "error", () => {});
  const signedOut = deafenAction({ user: null });
  assert.deepEqual(await signedOut.setDeafened("office", true), { success: false, error: "Not authenticated" });

  const outsider = deafenAction({ canAccessRoom: () => false });
  assert.equal((await outsider.setDeafened("office", true)).success, false);
  assert.deepEqual(outsider.updates, []);

  for (const officeId of ["", "x".repeat(65)]) {
    assert.deepEqual(await deafenAction().setDeafened(officeId, true), { success: false, error: "Invalid room" });
  }
  assert.deepEqual(await deafenAction().setDeafened("office", "yes"), { success: false, error: "Invalid room" });

  const absent = deafenAction({
    updateParticipant: async () => { throw new Error("participant does not exist"); },
  });
  assert.equal((await absent.setDeafened("office", true)).success, false);
  const unconfigured = deafenAction({ config: null });
  assert.equal((await unconfigured.setDeafened("office", true)).success, false);
  assert.deepEqual(unconfigured.updates, []);
});

test("video tiles carry a mic badge and, when deafened, a deafen badge", () => {
  const room = readFileSync(path.join(root, "src/components/office/office-room.tsx"), "utf8");
  assert.match(room, /TileAudioBadges/, "one badge row shared by the tiles");
  assert.match(room, /isMicrophoneEnabled/, "the mic badge reads the participant's own mic");
  assert.match(room, /useDeafenedBy\(participant\.identity\)/, "the deafen badge reads their deafen");
  assert.match(room, /has a deafened|is deafened/, "the deafen badge is labelled for screen readers");
  assert.match(room, /microphone is (on|off)|mic is (on|off)/, "the mic badge is labelled for screen readers");
});
