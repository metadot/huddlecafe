import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import ts from "typescript";

function load(relativePath, dependencies = {}, globals = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(globals), outputText)(
    (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name),
    sourceModule, sourceModule.exports, ...Object.values(globals));
  return sourceModule.exports;
}
const nodes = (tree) => Array.isArray(tree) ? tree.flatMap(nodes) : React.isValidElement(tree) ? [tree, ...nodes(tree.props.children)] : [];
const textOf = (tree) => Array.isArray(tree) ? tree.map(textOf).join("") : typeof tree === "string" ? tree : React.isValidElement(tree) ? textOf(tree.props.children) : "";
const element = (tag) => function TestElement({ children, ...props }) { return React.createElement(tag, props, children); };

const livekit = load("src/lib/livekit/index.ts");
const MIC = 2, CAMERA = 1;
const boss = { id: "boss", name: "Ada", email: "ada@example.com", status: "active", instanceAdminSource: "granted" };

/** The action with a recorded LiveKit; `log` is every call made to it, in order. */
function world({ actor = boss, canAccessRoom = () => true, people, config = { host: "h", apiKey: "k", apiSecret: "s" }, fail = {}, fresh = () => actor } = {}) {
  const log = [], audit = [];
  const inRoom = people ?? [
    { identity: "sam", name: "Sam", tracks: [{ sid: "cam", source: CAMERA, muted: false }, { sid: "mic", source: MIC, muted: false }] },
    { identity: "alex", name: "Alex", tracks: [{ sid: "other", source: MIC, muted: false }] },
  ];
  const step = (name) => async (...args) => { log.push([name, ...args]); if (fail[name]) throw fail[name]; };
  const service = {
    listParticipants: async (room) => { if (fail.listParticipants) throw fail.listParticipants; log.push(["listParticipants", room]); return inRoom; },
    mutePublishedTrack: step("mutePublishedTrack"),
    removeParticipant: step("removeParticipant"),
    sendData: async (room, payload, _kind, options) => {
      log.push(["sendData", room, livekit.decodeOfficeSessionMessage(payload), options]);
      if (fail.sendData) throw fail.sendData;
    },
  };
  const actions = load("src/actions/call-moderation.ts", {
    "@/lib/auth": { getCurrentUser: async () => actor },
    "@/lib/instance-admins": { isInstanceAdmin: (user) => user?.instanceAdminSource === "granted" && user.status === "active" },
    "@/lib/db": { db: { select: () => ({ from: () => ({ where: () => ({ get: fresh }) }) }) } },
    "@/lib/db/schema": { users: {} },
    "@/lib/livekit/access": { canAccessRoom },
    "@/lib/livekit/server": { getLiveKitServerConfig: () => config },
    "@/lib/livekit": livekit,
    "@/lib/livekit/room-operations": { roomOperation: (run) => run() },
    "@/lib/livekit/eviction": { createRoomService: () => service,
      removeParticipantIfPresent: (room, name, identity) => room.removeParticipant(name, identity) },
    "@/lib/instance-admin-log": { logInstanceAdminAction: (entry) => audit.push(entry) },
    "livekit-server-sdk": { TrackSource: { MICROPHONE: MIC, CAMERA }, DataPacket_Kind: { RELIABLE: 0 } },
  });
  return { act: actions.moderateParticipant, log, audit, did: () => log.filter(([name]) => name !== "listParticipants") };
}

// Value: protects=muting and disconnecting belong to instance admins, checked on the server;
// fails_when=an ordinary member, a workspace admin or a signed-out caller silences or removes anyone, or an admin
// reaches a room they have no call access to; seam=recorded LiveKit; no_claim=who is an instance admin (instance-admin.test.mjs)
test("only an instance admin with access to the room can act on someone in it", async () => {
  for (const refused of [
    world({ actor: null }),
    world({ actor: { ...boss, instanceAdminSource: null } }),
    world({ canAccessRoom: () => false }),
    // Granted when the request began, revoked by the time LiveKit is asked.
    world({ fresh: () => ({ ...boss, instanceAdminSource: null }) }),
  ]) {
    for (const action of ["mute", "disconnect"]) {
      const result = await refused.act(action, "o1", "sam");
      assert.equal(result.success, false, action);
      assert.ok(result.error);
    }
    assert.deepEqual(refused.did(), [], "and LiveKit is told nothing");
  }
  const w = world();
  assert.equal((await w.act("mute", "o1", "boss")).success, false, "not yourself");
  for (const none of ["explode", "unmute", "ask-unmute"]) assert.equal((await w.act(none, "o1", "sam")).success, false, "there is no " + none);
  assert.equal((await w.act("mute", "", "sam")).success, false);
  assert.equal((await w.act("mute", "o1", "x".repeat(65))).success, false);
  assert.deepEqual(w.log, []);
});

// Value: protects=a mute silences that person's microphone and nothing else, and tells them who did it;
// fails_when=their camera or somebody else's microphone is muted, or they are muted without a word;
// seam=recorded LiveKit; no_claim=LiveKit applying the mute (checked in a browser)
test("mute silences their microphone only, then says who did it", async () => {
  const w = world();
  assert.deepEqual(await w.act("mute", "o1", "sam"), { success: true, message: "Muted Sam." });
  assert.deepEqual(w.did(), [
    ["mutePublishedTrack", "office-o1", "sam", "mic", true],
    ["sendData", "office-o1", { type: "muted", by: "Ada" }, { destinationIdentities: ["sam"], topic: livekit.OFFICE_SESSION_TOPIC }],
  ]);
  assert.equal(w.audit.length, 1);
  assert.deepEqual([w.audit[0].actorId, w.audit[0].action, w.audit[0].target, w.audit[0].outcome], ["boss", "mute_person", "sam", "ok"]);

  // The mute is what counts: failing to say so does not make it a failure.
  const quiet = world({ fail: { sendData: new Error("down") } });
  const error = console.error; console.error = () => {};
  try { assert.equal((await quiet.act("mute", "o1", "sam")).success, true); } finally { console.error = error; }

  const already = world({ people: [{ identity: "sam", name: "Sam", tracks: [{ sid: "mic", source: MIC, muted: true }] }] });
  const result = await already.act("mute", "o1", "sam");
  assert.equal(result.success, false);
  assert.match(result.error, /already muted/);
  assert.deepEqual(already.did(), []);
});

// Value: protects=disconnecting ends every session that person has in the room, saying why first, and nobody else's;
// fails_when=an old-style identity is missed, the reason lands after the connection is gone, or a failure reads as done;
// seam=recorded LiveKit
test("disconnect tells the person, then ends their sessions in that room", async () => {
  const w = world({ people: [{ identity: "sam", name: "Sam", tracks: [] }, { identity: "sam:old-tab", name: "Sam", tracks: [] }, { identity: "alex", name: "Alex", tracks: [] }] });
  assert.deepEqual(await w.act("disconnect", "o1", "sam"), { success: true, message: "Disconnected Sam." });
  for (const identity of ["sam", "sam:old-tab"]) {
    const mine = w.did().filter(([name, , a, b]) => name === "removeParticipant" ? a === identity : b.destinationIdentities[0] === identity);
    assert.deepEqual(mine.map(([name]) => name), ["sendData", "removeParticipant"], identity);
    assert.deepEqual(mine[0][2], { type: "disconnected", by: "Ada" });
  }
  assert.equal(w.did().length, 4, "Alex is left alone");

  const gone = world({ people: [] });
  assert.match((await gone.act("disconnect", "o1", "sam")).error, /not in this room/);
  const error = console.error; console.error = () => {};
  try {
    const stuck = world({ fail: { removeParticipant: new Error("down") } });
    assert.equal((await stuck.act("disconnect", "o1", "sam")).success, false);
    assert.equal(stuck.audit[0].outcome, "refused:UNAVAILABLE");
    assert.equal((await world({ fail: { listParticipants: new Error("down") } }).act("mute", "o1", "sam")).success, false);
    assert.equal((await world({ config: null }).act("mute", "o1", "sam")).success, false);
  } finally { console.error = error; }
});

// Value: protects=the two session messages carry a name and nothing malformed passes;
// fails_when=a message with no name or an oversized one is shown to someone; seam=none
test("moderation messages carry who did it, and nothing malformed passes", () => {
  const { encodeOfficeSessionMessage, decodeOfficeSessionMessage } = livekit;
  const raw = (value) => decodeOfficeSessionMessage(new TextEncoder().encode(JSON.stringify(value)));
  for (const type of ["muted", "disconnected"]) {
    assert.deepEqual(decodeOfficeSessionMessage(encodeOfficeSessionMessage({ type, by: "Ada" })), { type, by: "Ada" });
    assert.equal(raw({ type }), null);
    assert.equal(raw({ type, by: "x".repeat(500) }), null);
    assert.deepEqual(raw({ type, by: "Ada", extra: 1 }), { type, by: "Ada" });
  }
  for (const type of ["unmuted", "unmute-ask"]) assert.equal(raw({ type, by: "Ada" }), null, "no message is about turning a microphone on");
});

/** The provider with its hooks held still; `draw()` renders it again. */
function menuWorld({ canModerate = true, answer = { success: true, message: "Muted Sam." } } = {}) {
  const slots = []; let cursor = 0;
  const asked = [];
  const react = { ...React,
    useState: (initial) => { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], (v) => { slots[i] = typeof v === "function" ? v(slots[i]) : v; }]; },
    useRef: (initial) => { const i = cursor++; return slots[i] ??= { current: initial }; },
    useCallback: (fn) => fn, useMemo: (fn) => fn(), useEffect: () => {} };
  const mod = load("src/components/office/call-moderation.tsx", { react,
    "react-dom": { createPortal: (child) => child },
    "@/actions/call-moderation": { moderateParticipant: async (...args) => { asked.push(args); return typeof answer === "function" ? answer() : answer; } },
    "@/lib/livekit": livekit,
    "@/components/ui/dropdown-menu": Object.fromEntries(["DropdownMenu", "DropdownMenuTrigger", "DropdownMenuContent", "DropdownMenuItem", "DropdownMenuLabel", "DropdownMenuSeparator"].map((n) => [n, element(n)])),
    "lucide-react": new Proxy({}, { get: () => () => null }),
  }, { document: { body: {}, activeElement: null }, HTMLElement: class {} });
  const draw = () => { cursor = 0; return mod.CallModerationProvider({ canModerate, currentUserId: "boss", children: null }); };
  const value = () => draw().props.value;
  const items = () => nodes(draw()).filter((n) => n.type?.name === "TestElement" && n.props.onSelect);
  return { draw, value, items, asked };
}
const rightClick = () => { const e = { clientX: 40, clientY: 60, prevented: false, preventDefault() { e.prevented = true; } }; return e; };

// Value: protects=right-clicking someone offers an instance admin Mute while their microphone is on, and Disconnect;
// fails_when=the menu opens for everyone, for yourself, offers Mute to someone already muted, or acts on the wrong person;
// seam=stubbed menu primitives; no_claim=where the menu lands on screen (checked in a browser)
test("right-clicking a person opens their menu for an instance admin only", async () => {
  const w = menuWorld();
  assert.deepEqual(w.items(), [], "nothing until asked");
  const event = rightClick();
  w.value().openMenu(event, { officeId: "o1", identity: "sam:old", name: "Sam", micOn: true });
  assert.equal(event.prevented, true, "in place of the browser's own menu");
  assert.deepEqual(w.items().map(textOf), ["Mute", "Disconnect"]);
  await w.items()[0].props.onSelect();
  assert.deepEqual(w.asked, [["mute", "o1", "sam"]], "a legacy identity still names the account");
  assert.match(textOf(nodes(w.draw()).find((n) => n.props.role === "status")), /Muted Sam\./);

  w.value().openMenu(rightClick(), { officeId: "o1", identity: "sam", name: "Sam", micOn: false });
  assert.deepEqual(w.items().map(textOf), ["Disconnect"]);
  await w.items()[0].props.onSelect();
  assert.deepEqual(w.asked[1], ["disconnect", "o1", "sam"]);

  const self = menuWorld(), own = rightClick();
  self.value().openMenu(own, { officeId: "o1", identity: "boss", name: "Ada", micOn: true });
  assert.equal(own.prevented, false, "your own tile keeps the browser's menu");
  assert.deepEqual(self.items(), []);
  assert.equal(menuWorld({ canModerate: false }).value(), null, "nobody else has a menu to open");
});

// Value: protects=a refused or failed action says so; fails_when=a thrown request leaves the admin thinking it worked;
// seam=stubbed action
test("an action that fails says so", async () => {
  for (const [answer, words] of [[{ success: false, error: "Sam is already muted." }, /already muted/], [() => { throw new Error("offline"); }, /Try again/]]) {
    const w = menuWorld({ answer });
    await w.value().act("mute", { officeId: "o1", identity: "sam", name: "Sam", micOn: true });
    assert.match(textOf(nodes(w.draw()).find((n) => n.props.role === "status")), words);
  }
});

// Value: protects=every place a person in a call is listed or drawn opens the menu;
// fails_when=the room list or a tile loses its right-click; seam=source text, since the room is welded to LiveKit's hooks;
// no_claim=behaviour (above, and in a browser)
test("the room list, the tiles and the featured person all open the menu", () => {
  const room = readFileSync("src/components/office/office-room.tsx", "utf8");
  assert.equal(room.match(/onContextMenu=\{menu\}/g)?.length, 2, "the tile and the featured view");
  assert.match(readFileSync("src/components/office/offices-sidebar.tsx", "utf8"), /onContextMenu=\{/);
  assert.match(readFileSync("src/app/(main)/layout.tsx", "utf8"), /<CallModerationProvider canModerate=\{isInstanceAdmin\(user\)\}/);
});
