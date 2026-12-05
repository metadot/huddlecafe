import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();
const require = createRequire(import.meta.url);
const { NextRequest } = require("next/server");
const livekit = require("livekit-server-sdk");
const developmentKey = readFileSync(path.join(root, "livekit.yaml"), "utf8")
  .match(/keys:\s*\n\s+(\w+):\s*(\S+)/);
assert.ok(developmentKey, "LiveKit must define development credentials");
const [, apiKey, apiSecret] = developmentKey;
const user = { id: "room-user", name: "Room User" };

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
  const requireDependency = (name) => {
    if (Object.hasOwn(dependencies, name)) {
      const dependency = dependencies[name];
      if (name === "@/lib/livekit/access") {
        return {
          // Doors only matter to tests that ask about them.
          renewAdmission: () => {},
          occupancyVisibilityForRooms: (rooms) => new Map(rooms.map((room) => [room, "open"])),
          ...dependency,
          // Tests describe membership per room; the route reads it in batches.
          ...(dependency.roomMemberIds && !dependency.memberIdsForRooms
            ? {
                memberIdsForRooms: (rooms) =>
                  new Map(rooms.map((room) => {
                    const ids = dependency.roomMemberIds(room);
                    // An open workspace: whoever may watch a room may also be in its call.
                    return [room, ids ? { readers: ids, callers: ids } : null];
                  })),
              }
            : {}),
        };
      }
      return dependency;
    }
    if (name === "@/lib/workspace-state") return { memberStatesForRooms: () => ({}) };
    if (name === "@/lib/workspace-activity") return { recordRoomActivity: () => true };
    if (name === "@/lib/livekit/capacity") return { observeActiveCallers: () => {} };
    if (name === "@/lib/livekit/server") {
      return loadSource("src/lib/livekit/server.ts");
    }
    if (name === "@/lib/livekit") {
      return loadSource("src/lib/livekit/index.ts");
    }
    if (name === "@/lib/livekit/eviction") {
      // The real helpers, sharing this test's LiveKit fakes; no database needed.
      return loadSource("src/lib/livekit/eviction.ts", {
        ...dependencies,
        "@/lib/db": { db: null },
        "@/lib/db/schema": {},
        "./index": loadSource("src/lib/livekit/index.ts"),
        "./server": loadSource("src/lib/livekit/server.ts"),
      });
    }
    return sourceRequire(name);
  };
  new Function("require", "module", "exports", outputText)(
    requireDependency,
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

function environment(t, values) {
  for (const name of [
    "NODE_ENV",
    "LIVEKIT_API_KEY",
    "LIVEKIT_API_SECRET",
    "LIVEKIT_HOST",
    "LIVEKIT_URL",
  ]) {
    const previous = process.env[name];
    if (values[name] === undefined) delete process.env[name];
    else process.env[name] = values[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

function tokenRoute(
  currentUser = user,
  {
    canAccessRoom = () => true,
    // Null means "not a personal office", which every room was before doors.
    entryDecisionForRoom = () => null,
    renewAdmission = () => {},
    endSessionsInOtherRooms = async () => {},
    checkCallCapacity = async () => ({ allowed: true }),
  } = {}
) {
  return loadSource("src/app/api/livekit/token/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => currentUser },
    "@/lib/livekit/access": { canAccessRoom, entryDecisionForRoom, renewAdmission, roomAccessRefusal: () => "WORKSPACE_ACCESS_DENIED" },
    "@/lib/livekit/capacity": { checkCallCapacity },
    "@/lib/livekit/eviction": { endSessionsInOtherRooms },
  });
}

/** The real eviction helpers with faked LiveKit calls and no database. */
function evictionModule(dependencies = {}) {
  return loadSource("src/lib/livekit/eviction.ts", {
    ...dependencies,
    "@/lib/db": { db: null },
    "@/lib/db/schema": {},
    "./index": loadSource("src/lib/livekit/index.ts"),
    "./server": loadSource("src/lib/livekit/server.ts"),
  });
}

const tokenRequest = () => new NextRequest(
  "http://localhost:3000/api/livekit/token?room=office-test"
);

test("development without an env file issues tokens accepted by the Docker server", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const response = await tokenRoute().GET(tokenRequest());
  assert.equal(response.status, 200);
  const { token } = await response.json();
  const claims = await new livekit.TokenVerifier(apiKey, apiSecret).verify(token);
  assert.equal(claims.sub, "room-user");
  assert.equal(claims.name, user.name);
  assert.equal(claims.video.room, "office-test");
  assert.equal(claims.video.roomJoin, true);
});

for (const { name, values, host } of [
  {
    name: "participant polling uses the same development credentials as token signing",
    values: { NODE_ENV: "development" },
    host: "http://localhost:7880",
  },
  {
    name: "participant polling honors the Docker service URL in production",
    values: {
      NODE_ENV: "production",
      LIVEKIT_API_KEY: apiKey,
      LIVEKIT_API_SECRET: apiSecret,
      LIVEKIT_URL: "ws://livekit:7880",
    },
    host: "ws://livekit:7880",
  },
  {
    name: "an explicit API host takes priority over the service URL",
    values: {
      NODE_ENV: "production",
      LIVEKIT_API_KEY: apiKey,
      LIVEKIT_API_SECRET: apiSecret,
      LIVEKIT_URL: "wss://public.example.test",
      LIVEKIT_HOST: "http://livekit:7880",
    },
    host: "http://livekit:7880",
  },
]) {
  test(name, async (t) => {
    environment(t, values);
    let connection;
    const rooms = [];
    const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
      "@/lib/auth": { getCurrentUser: async () => user },
      "@/lib/livekit/access": { roomMemberIds: () => new Set([user.id]) },
      "livekit-server-sdk": {
        ...livekit,
        RoomServiceClient: class {
          constructor(...args) { connection = args; }
          async listParticipants(room) { rooms.push(room); return []; }
        },
      },
    });
    const response = await GET(new NextRequest(
      "http://localhost:3000/api/livekit/participants?rooms=office-test"
    ));
    assert.equal(response.status, 200);
    assert.deepEqual(connection, [host, apiKey, apiSecret, { requestTimeout: 5 }]);
    assert.deepEqual(rooms, ["office-test"]);
    assert.deepEqual(await response.json(), { participants: { "office-test": [] }, visibility: { "office-test": "people" } });
  });
}

test("explicit credentials override development defaults", async (t) => {
  environment(t, {
    NODE_ENV: "development",
    LIVEKIT_API_KEY: "custom-key",
    LIVEKIT_API_SECRET: "custom-secret-with-at-least-32-characters",
  });
  const response = await tokenRoute().GET(tokenRequest());
  assert.equal(response.status, 200);
  const { token } = await response.json();
  const claims = await new livekit.TokenVerifier(
    process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET
  ).verify(token);
  assert.equal(claims.video.room, "office-test");
});

for (const mode of ["production", "test", undefined]) {
  test(`NODE_ENV=${mode} requires configured credentials`, async (t) => {
    environment(t, { NODE_ENV: mode });
    const response = await tokenRoute().GET(tokenRequest());
    assert.equal(response.status, 500);
    assert.equal((await response.json()).code, "LIVEKIT_NOT_CONFIGURED");
    assert.match(response.headers.get("content-type"), /application\/problem\+json/);
  });
}

test("partial custom credentials never mix with development credentials", async (t) => {
  environment(t, { NODE_ENV: "development", LIVEKIT_API_KEY: "custom-key" });
  const response = await tokenRoute().GET(tokenRequest());
  assert.equal(response.status, 500);
});

test("token issuance still requires authentication", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const response = await tokenRoute(null).GET(tokenRequest());
  assert.equal(response.status, 401);
});

// Added after a pre-landing review.
// Value: protects=the token route refuses rooms outside the user's workspaces; fails_when=the membership
// check is removed from token issuance; why_new=tokens were signed for any room name; seam=none;
// no_claim=the membership lookup itself (see tests/workspace-roles.test.mjs)
test("tokens are only issued for rooms the user can access", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const checked = [];
  const route = tokenRoute(user, {
    canAccessRoom: (userId, room) => {
      checked.push([userId, room]);
      return false;
    },
  });
  const response = await route.GET(tokenRequest());
  assert.equal(response.status, 403);
  assert.deepEqual(checked, [["room-user", "office-test"]]);
});

// Value: protects=a user joining an office has any live session in another
// office ended first, so two tabs can't be in two offices at once;
// fails_when=the token route issues a token without ending other sessions;
// why_new=identities are unique per room only; seam=none; no_claim=LiveKit
test("issuing a token ends the user's sessions in other offices", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const ended = [];
  const route = tokenRoute(user, {
    endSessionsInOtherRooms: async (userId, keepRoom) => {
      ended.push([userId, keepRoom]);
    },
  });
  const response = await route.GET(tokenRequest());
  assert.equal(response.status, 200);
  assert.deepEqual(ended, [["room-user", "office-test"]]);
});

// Value: protects=an unauthorized token request does no LiveKit work (no
// eviction); fails_when=the session sweep runs before the access check;
// why_new=the sweep lists and disconnects participants; seam=none; no_claim=the
// membership lookup itself (see tests/workspace-roles.test.mjs)
test("a denied token request doesn't touch other office sessions", async (t) => {
  environment(t, { NODE_ENV: "development" });
  let swept = false;
  const route = tokenRoute(user, {
    canAccessRoom: () => false,
    endSessionsInOtherRooms: async () => {
      swept = true;
    },
  });
  const response = await route.GET(tokenRequest());
  assert.equal(response.status, 403);
  assert.equal(swept, false);
});

// Value: protects=a member is still refused by a door, the response says whether to knock or
// that the door is closed, and trying a door never ends the call you are already in elsewhere;
// fails_when=the token is issued past an ask-first or closed door, the client cannot tell the two
// apart, or the session sweep runs before the door check and evicts you from your current room;
// why_new=doors are new; seam=entryDecisionForRoom; no_claim=the door rules themselves
// (tests/doors.test.mjs) and admissions against a database (tests/knocks.test.mjs)
test("a door can refuse a member, and trying one never ends your current call", async (t) => {
  environment(t, { NODE_ENV: "development" });
  for (const reason of ["knock", "closed"]) {
    const asked = [];
    let swept = false;
    const renewed = [];
    const route = tokenRoute(user, {
      entryDecisionForRoom: (userId, room) => {
        asked.push([userId, room]);
        return { allowed: false, reason };
      },
      renewAdmission: (userId, room) => renewed.push([userId, room]),
      endSessionsInOtherRooms: async () => {
        swept = true;
      },
    });
    const response = await route.GET(tokenRequest());
    assert.equal(response.status, 403, reason);
    const body = await response.json();
    assert.equal(body.reason, reason);
    assert.equal(body.token, undefined);
    assert.deepEqual(asked, [["room-user", "office-test"]]);
    assert.equal(swept, false, `a ${reason} refusal must not evict you from the room you are in`);
    assert.deepEqual(renewed, [], "a refusal renews nothing");
  }

  // Asking for a token is not being in the call: it renews nothing, or an
  // admitted visitor could keep a door open by asking every few minutes.
  // Renewal comes from LiveKit seeing them in the room (the participants poll).
  const renewed = [];
  const open = await tokenRoute(user, {
    entryDecisionForRoom: () => ({ allowed: true }),
    renewAdmission: (userId, room) => renewed.push([userId, room]),
  }).GET(tokenRequest());
  assert.equal(open.status, 200);
  assert.ok((await open.json()).token);
  assert.deepEqual(renewed, [], "a token alone renews no admission");
});

// Added after a pre-landing review.
// Value: protects=presence polling only reports rooms the user can access; fails_when=the participants
// route lists any requested room; why_new=polling accepted any room names; seam=none; no_claim=LiveKit
// itself (RoomServiceClient is faked)
test("participant polling skips rooms the user cannot access", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const rooms = [];
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: (room) => new Set(room === "office-mine" ? [user.id] : ["someone-else"]),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants(room) { rooms.push(room); return []; }
      },
    },
  });
  const response = await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-mine,office-theirs"
  ));
  assert.equal(response.status, 200);
  assert.deepEqual(rooms, ["office-mine"]);
  assert.deepEqual(await response.json(), { participants: { "office-mine": [] }, visibility: { "office-mine": "people" } });
});


// Value: protects=a knock-first room never names who is inside to anyone who
// has not been let in, but does say how many, so nobody knocks on an empty
// room and waits; the person inside still sees the room; fails_when=the poll
// lists occupants behind an ask-first door, hides the room from its own
// occupants, or reports no headcount (or counts one person's two tabs
// twice); why_new=the product owner asked for knock-first rooms to show
// whether anyone is in them (decision 3: the count, not faces)
test("participant polling hides who is in a knock-first room, but not how many", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: () => new Set([user.id, "other-user"]),
      knownUserIds: (ids) => new Set(ids),
      occupancyVisibilityForRooms: (rooms) => new Map(rooms.map((room) => [room, room === "office-ask" ? "hidden" : "open"])),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants(room) {
          return room === "office-ask"
            ? [{ identity: "other-user", name: "Other", tracks: [] }, { identity: "other-user:second-tab", name: "Other", tracks: [] }]
            : [{ identity: "room-user", name: "Room User", tracks: [] }, { identity: "other-user", name: "Other", tracks: [] }];
        }
        async removeParticipant() {}
      },
    },
  });
  const hidden = await (await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-ask"
  ))).json();
  assert.deepEqual(hidden.participants["office-ask"], [], "outside an ask-first door you cannot tell who is inside");
  assert.deepEqual(hidden.headcounts, { "office-ask": 1 }, "but you can tell someone is, once however many tabs");
  const inside = await (await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-open"
  ))).json();
  assert.equal(inside.participants["office-open"].length, 2, "an open room still lists its occupants");
  assert.equal(inside.headcounts?.["office-open"], undefined, "and needs no separate count");
});

// Value: protects=someone let through a knock-first door sees who is inside
// before they join, and the room list knows why; fails_when=the poll lists
// the occupants but the client, which cannot see admissions, hides them and
// waits for a count that never comes (found in review);
// seam=stubbed access and LiveKit
test("participant polling says which knock-first rooms you have been let into", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: () => new Set([user.id, "other-user"]),
      knownUserIds: (ids) => new Set(ids),
      occupancyVisibilityForRooms: (rooms) => new Map(rooms.map((room) => [room, room === "office-ask" ? "admitted" : "open"])),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() { return [{ identity: "other-user", name: "Other", tracks: [] }]; }
        async removeParticipant() {}
      },
    },
  });
  const answer = await (await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-ask,office-open"
  ))).json();
  assert.equal(answer.participants["office-ask"].length, 1, "you see who is inside");
  assert.deepEqual(answer.admitted, ["office-ask"], "and that you see it because you were let in");
  assert.equal(answer.headcounts, undefined, "nothing is hidden from you");
});

// Value: protects=a knock-first room's count is as current as the people
// listed elsewhere: someone removed from the workspace mid-poll is not
// counted; fails_when=the count comes from the earlier membership read and
// a colleague knocks on a room that is empty (found in review);
// seam=membership that changes between the route's reads
test("a knock-first room's count leaves out anyone removed while the poll ran", async (t) => {
  environment(t, { NODE_ENV: "development" });
  let reads = 0;
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      // The third read, right before answering, no longer has other-user.
      memberIdsForRooms: (rooms) => { reads += 1;
        const ids = new Set(reads < 3 ? [user.id, "other-user"] : [user.id]);
        return new Map(rooms.map((room) => [room, { readers: ids, callers: ids }])); },
      knownUserIds: (ids) => new Set(ids),
      occupancyVisibilityForRooms: (rooms) => new Map(rooms.map((room) => [room, "hidden"])),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() { return [{ identity: "other-user", name: "Other", tracks: [] }]; }
        async removeParticipant() {}
      },
    },
  });
  const answer = await (await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-ask"
  ))).json();
  assert.equal(reads, 3);
  assert.deepEqual(answer.headcounts, { "office-ask": 0 }, "they left the workspace, so the room is empty");
});

// Added after a pre-landing review.
// Value: protects=presence polling disconnects anyone in a room who is no longer a workspace member and
// hides them; fails_when=a failed eviction on removal leaves a removed member connected for good;
// why_new=removal was the only eviction point; seam=none; no_claim=LiveKit itself (client faked)
test("participant polling disconnects people who are no longer members", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const removed = [];
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: () => new Set([user.id]),
      knownUserIds: (ids) => new Set(ids.filter((id) => id !== "recorder-bot")),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() {
          return [
            { identity: "room-user", name: "Room User", tracks: [] },
            { identity: "removed-user:old-session", name: "Removed", tracks: [] },
            { identity: "recorder-bot", name: "Recorder", tracks: [] },
          ];
        }
        async removeParticipant(room, identity) {
          // Settles later, so the route must wait for it before responding.
          await new Promise((resolve) => setTimeout(resolve, 20));
          removed.push([room, identity]);
        }
      },
    },
  });
  const response = await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-mine"
  ));
  const { participants } = await response.json();
  assert.deepEqual(participants["office-mine"].map((p) => p.identity), ["room-user"]);
  assert.deepEqual(removed, [["office-mine", "removed-user:old-session"]], "non-user identities stay");
});

// Value: protects=being in the call keeps the caller's own admission alive, so someone let in
// through an ask-first door is not sent back to knock by a reload an hour into the meeting; and the
// poll renews nobody else; fails_when=the poll does not renew, or renews every listed participant;
// why_new=found in a red-team review; seam=renewAdmission; no_claim=the door gate inside
// renewAdmission, covered in tests/knocks.test.mjs
test("polling renews your own admission while you are in the call", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const renewed = [];
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: () => new Set([user.id, "other-user"]),
      knownUserIds: (ids) => new Set(ids),
      renewAdmission: (userId, room) => renewed.push([userId, room]),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants(room) {
          return room === "office-in"
            ? [{ identity: "room-user:tab", name: "Room User", tracks: [] }, { identity: "other-user", name: "Other", tracks: [] }]
            : [{ identity: "other-user", name: "Other", tracks: [] }];
        }
        async removeParticipant() {}
      },
    },
  });
  await GET(new NextRequest("http://localhost:3000/api/livekit/participants?rooms=office-in,office-out"));
  assert.deepEqual(renewed, [["room-user", "office-in"]]);
});

// Added after a pre-landing review.
// Value: protects=polling asks LiveKit once per distinct room, caps the list, and treats a participant
// who already left as nothing to log; fails_when=duplicated room names multiply LiveKit calls or a 404
// race logs errors every poll; why_new=rooms were neither deduped nor capped; seam=none; no_claim=LiveKit
test("participant polling dedupes and caps rooms and ignores already-gone participants", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const listed = [];
  const errors = t.mock.method(console, "error", () => {});
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: () => new Set([user.id]),
      knownUserIds: (ids) => new Set(ids),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants(room) {
          listed.push(room);
          return [{ identity: "gone-user", name: "Gone", tracks: [] }];
        }
        async removeParticipant() {
          throw Object.assign(new Error("participant does not exist"), { status: 404, code: "not_found" });
        }
      },
    },
  });
  const many = Array.from({ length: 80 }, (_, i) => `office-${i}`);
  const response = await GET(new NextRequest(
    `http://localhost:3000/api/livekit/participants?rooms=office-a,office-a,${many.join(",")}`
  ));
  assert.equal(response.status, 200);
  assert.equal(listed.filter((room) => room === "office-a").length, 1);
  assert.equal(listed.length, 50);
  assert.equal(errors.mock.callCount(), 0);
});

// Added after a pre-landing review.
// Value: protects=the room page can tell "no access" (403) apart from other token failures;
// fails_when=getLiveKitToken drops the status; why_new=every failure was a generic Error; seam=none;
// no_claim=the room UI that shows the no-access state
test("token fetch failures carry the HTTP status", async (t) => {
  const { getLiveKitToken, LiveKitTokenError } = loadSource("src/lib/livekit/index.ts");
  t.mock.method(globalThis, "fetch", async () => new Response(
    JSON.stringify({ error: "You are not a member of this office's workspace" }),
    { status: 403 }
  ));
  await assert.rejects(getLiveKitToken("office-x"), (error) => {
    assert.ok(error instanceof LiveKitTokenError);
    assert.equal(error.status, 403);
    return true;
  });
});

// Value: protects=a member turned away by a door is told it was the door, not that they are not
// a member; fails_when=getLiveKitToken drops the response's reason, so the room falls back to
// "You're not a member of this workspace... ask for an invite", which is what it showed before this
// was carried through; why_new=doors are new; seam=none; no_claim=the room UI rendering
test("a door refusal carries its reason, and nothing else invents one", async (t) => {
  const { getLiveKitToken, LiveKitTokenError } = loadSource("src/lib/livekit/index.ts");
  const respond = (status, body) =>
    t.mock.method(globalThis, "fetch", async () =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));

  for (const reason of ["knock", "closed"]) {
    respond(403, { error: "door", reason });
    await assert.rejects(getLiveKitToken("office-x"), (error) => {
      assert.ok(error instanceof LiveKitTokenError);
      assert.equal(error.status, 403);
      assert.equal(error.reason, reason);
      return true;
    });
    t.mock.restoreAll();
  }

  // A membership refusal, an unknown reason, and a body that is not JSON all
  // leave reason unset, so the room keeps its ordinary no-access message.
  for (const body of [{ error: "not a member" }, { error: "x", reason: "teapot" }, "<html>gateway</html>"]) {
    respond(403, body);
    await assert.rejects(getLiveKitToken("office-x"), (error) => {
      assert.equal(error.status, 403);
      assert.equal(error.reason, undefined, JSON.stringify(body));
      return true;
    });
    t.mock.restoreAll();
  }
});

// Added after a pre-landing review.
// Value: protects=polling re-checks membership after LiveKit answers, so a member re-added meanwhile
// isn't kicked; fails_when=the member list read before listing is used for eviction; why_new=the
// sweep used a stale list; seam=none; no_claim=LiveKit (faked)
test("participant polling re-checks membership before disconnecting anyone", async (t) => {
  environment(t, { NODE_ENV: "development" });
  let readded = false;
  const removed = [];
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: () => new Set(readded ? [user.id, "returning-user"] : [user.id]),
      knownUserIds: (ids) => new Set(ids),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() {
          readded = true; // re-added while LiveKit was answering
          return [{ identity: "returning-user", name: "Back", tracks: [] }];
        }
        async removeParticipant(room, identity) { removed.push(identity); }
      },
    },
  });
  const response = await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-mine"
  ));
  const { participants } = await response.json();
  assert.deepEqual(removed, []);
  assert.deepEqual(participants["office-mine"].map((p) => p.identity), ["returning-user"]);
});

// Added after a pre-landing review.
// Value: protects=a caller removed while LiveKit answers doesn't receive that room's presence;
// fails_when=the caller's access is only checked before listing; why_new=membership was re-read only
// for the sweep; seam=none; no_claim=LiveKit (faked)
test("participant polling drops a room the caller lost access to while waiting", async (t) => {
  environment(t, { NODE_ENV: "development" });
  let removed = false;
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: () => new Set(removed ? ["other"] : [user.id, "other"]),
      knownUserIds: (ids) => new Set(ids),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() {
          removed = true; // the caller is removed while LiveKit answers
          return [{ identity: "other", name: "Other", tracks: [] }];
        }
        async removeParticipant() {}
      },
    },
  });
  const response = await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-mine"
  ));
  assert.deepEqual(await response.json(), { participants: {} });
});

// Added after a pre-landing review.
// Value: protects=the caller's access is re-checked right before responding, after every LiveKit wait
// including disconnects; fails_when=the check happens only after listing; why_new=a removal during
// the disconnect still leaked presence; seam=none; no_claim=LiveKit (faked)
test("participant polling re-checks the caller after disconnecting outsiders", async (t) => {
  environment(t, { NODE_ENV: "development" });
  let callerRemoved = false;
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: () => new Set(callerRemoved ? ["other"] : [user.id, "other"]),
      knownUserIds: (ids) => new Set(ids),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() {
          return [
            { identity: "other", name: "Other", tracks: [] },
            { identity: "outsider", name: "Outsider", tracks: [] },
          ];
        }
        async removeParticipant() {
          callerRemoved = true; // the caller is removed while this disconnect runs
        }
      },
    },
  });
  const response = await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-mine"
  ));
  assert.deepEqual(await response.json(), { participants: {} });
});

// Added after a pre-landing review.
// Value: protects=presence never lists someone removed while the request was running; fails_when=the
// final check refreshes only the caller's access; why_new=listed members came from an earlier
// snapshot; seam=none; no_claim=LiveKit (faked)
test("participant polling drops members removed during the request", async (t) => {
  environment(t, { NODE_ENV: "development" });
  let otherRemoved = false;
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: () => new Set(otherRemoved ? [user.id] : [user.id, "other"]),
      knownUserIds: (ids) => new Set(ids),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() {
          return [
            { identity: user.id, name: "Me", tracks: [] },
            { identity: "other", name: "Other", tracks: [] },
            { identity: "outsider", name: "Outsider", tracks: [] },
          ];
        }
        async removeParticipant() {
          otherRemoved = true; // "other" is removed while this disconnect runs
        }
      },
    },
  });
  const response = await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-mine"
  ));
  const { participants } = await response.json();
  assert.deepEqual(participants["office-mine"].map((p) => p.identity), [user.id]);
});

// Added for presence load.
// Value: protects=a poll reads membership a fixed number of times however many rooms it covers;
// fails_when=membership is read per room again; why_new=polls read it up to 3 times per room;
// seam=none; no_claim=query counts inside the batch (see the access tests)
test("participant polling reads membership in three batches, not per room", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const batches = [];
  const rooms = ["office-a", "office-b", "office-c", "office-d", "office-e"];
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      memberIdsForRooms: (names) => {
        batches.push(names.length);
        return new Map(names.map((room) => [room, { readers: new Set([user.id]), callers: new Set([user.id]) }]));
      },
      knownUserIds: (ids) => new Set(ids),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() {
          return [{ identity: user.id, name: "Me", tracks: [] }];
        }
        async removeParticipant() {}
      },
    },
  });
  const response = await GET(new NextRequest(
    `http://localhost:3000/api/livekit/participants?rooms=${rooms.join(",")}`
  ));
  assert.equal(Object.keys((await response.json()).participants).length, 5);
  assert.deepEqual(batches, [5, 5, 5]);
});

// Added by a coverage audit.
// Value: protects=a failed sweep disconnect is logged while presence still answers and keeps hiding
// the non-member; fails_when=the per-participant catch is dropped and the poll fails; why_new=only
// successful and 404 removals were tested; seam=none; no_claim=LiveKit (faked)
test("a failed sweep disconnect doesn't break presence", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const errors = t.mock.method(console, "error", () => {});
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      roomMemberIds: () => new Set([user.id]),
      knownUserIds: (ids) => new Set(ids),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() {
          return [
            { identity: user.id, name: "Me", tracks: [] },
            { identity: "removed-user", name: "Removed", tracks: [] },
          ];
        }
        async removeParticipant() {
          throw Object.assign(new Error("unavailable"), { status: 503 });
        }
      },
    },
  });
  const response = await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-mine"
  ));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).participants["office-mine"].map((p) => p.identity), [user.id]);
  assert.ok(errors.mock.callCount() > 0, "the failure is logged");
});

// Value: protects=joining one office ends the same user's sessions in every
// other office room, told why via a data message before being disconnected;
// fails_when=the sweep removes the wrong participant, targets the room just
// joined, or leaves the other office session live; why_new=two tabs could each
// be in a different office; seam=none; no_claim=LiveKit itself (client faked)
test("joining an office ends the user's sessions in every other office", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const sent = [];
  const removed = [];
  const listed = [];
  const { endSessionsInOtherRooms } = evictionModule({
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listRooms() {
          return [
            { name: "office-old" },
            { name: "office-new" },
            { name: "not-an-office" },
          ];
        }
        async listParticipants(room) {
          listed.push(room);
          return [
            { identity: user.id, name: user.name, tracks: [] },
            { identity: "someone-else", name: "Someone", tracks: [] },
            // An older token can still carry a session suffix.
            { identity: `${user.id}:old-session`, name: user.name, tracks: [] },
          ];
        }
        async sendData(room, data, kind, options) {
          sent.push([room, new TextDecoder().decode(data), kind, options]);
        }
        async removeParticipant(room, identity) {
          removed.push([room, identity]);
        }
      },
    },
  });

  await endSessionsInOtherRooms(user.id, "office-new");

  assert.deepEqual(listed, ["office-old"], "only the other office room is read");
  assert.deepEqual(
    sent.map(([room, body, kind, options]) => [room, JSON.parse(body), kind, options.topic, options.destinationIdentities]),
    [
      ["office-old", { type: "superseded" }, livekit.DataPacket_Kind.RELIABLE, "dropin.office-session", [user.id]],
      ["office-old", { type: "superseded" }, livekit.DataPacket_Kind.RELIABLE, "dropin.office-session", [`${user.id}:old-session`]],
    ],
    "each of the user's sessions is told why, and only theirs"
  );
  assert.deepEqual(
    removed,
    [
      ["office-old", user.id],
      ["office-old", `${user.id}:old-session`],
    ],
    "both of the user's sessions end"
  );
});

// Value: protects=one unreachable room or a failed disconnect doesn't stop the
// join or the other rooms from being swept; fails_when=a LiveKit error aborts
// the sweep; why_new=the sweep runs on the token request; seam=none;
// no_claim=LiveKit recovery itself
test("a failed session sweep doesn't block the join", async (t) => {
  environment(t, { NODE_ENV: "development" });
  t.mock.method(console, "error", () => {});
  const removed = [];
  const { endSessionsInOtherRooms } = evictionModule({
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listRooms() {
          return [{ name: "office-gone" }, { name: "office-old" }];
        }
        async listParticipants(room) {
          if (room === "office-gone") {
            throw Object.assign(new Error("gone"), { status: 404, code: "not_found" });
          }
          return [{ identity: user.id, name: user.name, tracks: [] }];
        }
        async sendData() {
          throw Object.assign(new Error("unavailable"), { status: 503 });
        }
        async removeParticipant(room, identity) {
          if (room === "office-old") throw new Error("still down");
          removed.push([room, identity]);
        }
      },
    },
  });

  await assert.doesNotReject(() => endSessionsInOtherRooms(user.id, "office-new"));
  assert.deepEqual(removed, [], "the unreachable room is skipped and the failure logged");
});

// Value: protects=the session message stays a private app protocol; fails_when=
// foreign or malformed data is read as a supersede; why_new=the client trusts
// data off the room's data channel; seam=none; no_claim=LiveKit delivery
test("only our own session messages are decoded from room data", () => {
  const { encodeOfficeSessionMessage, decodeOfficeSessionMessage } = loadSource(
    "src/lib/livekit/index.ts"
  );
  assert.deepEqual(
    decodeOfficeSessionMessage(encodeOfficeSessionMessage({ type: "superseded" })),
    { type: "superseded" }
  );
  assert.equal(decodeOfficeSessionMessage(new TextEncoder().encode("not json")), null);
  assert.equal(
    decodeOfficeSessionMessage(new TextEncoder().encode(JSON.stringify({ type: "chat" }))),
    null
  );
});

// Value: protects=a move is a private app message with exactly the fields
// the tab needs, and nothing else reads as one; fails_when=a malformed or
// oversized move is acted on; why_new=admins can move people between rooms;
// seam=none
test("a move message carries the room and who moved you, and nothing malformed passes", () => {
  const { encodeOfficeSessionMessage, decodeOfficeSessionMessage } = loadSource("src/lib/livekit/index.ts");
  const move = { type: "move", officeId: "o2", name: "Common Room", by: "Ada" };
  assert.deepEqual(decodeOfficeSessionMessage(encodeOfficeSessionMessage(move)), move);
  const raw = (value) => decodeOfficeSessionMessage(new TextEncoder().encode(JSON.stringify(value)));
  assert.equal(raw({ type: "move", name: "Common Room", by: "Ada" }), null, "no room, no move");
  assert.equal(raw({ type: "move", officeId: "../x", name: "Common Room", by: "Ada" }), null, "not an id");
  assert.equal(raw({ ...move, name: 7 }), null);
  assert.equal(raw({ ...move, by: "x".repeat(500) }), null, "nothing oversized");
  assert.deepEqual(raw({ ...move, extra: "ignored" }), move, "only the known fields are kept");
});

// Value: protects=only the server can supersede or move a session: members
// can publish data (canPublishData), so a packet from a participant is
// ignored; fails_when=a colleague forges "move" or "superseded" and drags
// or drops someone (plan section 6); why_new=as above; seam=none
test("session messages count only when the server sent them", () => {
  const { encodeOfficeSessionMessage, serverSessionMessage, OFFICE_SESSION_TOPIC } = loadSource("src/lib/livekit/index.ts");
  const payload = encodeOfficeSessionMessage({ type: "superseded" });
  assert.deepEqual(serverSessionMessage(payload, undefined, OFFICE_SESSION_TOPIC), { type: "superseded" });
  assert.equal(serverSessionMessage(payload, { identity: "mallory" }, OFFICE_SESSION_TOPIC), null, "forged by a participant");
  assert.equal(serverSessionMessage(payload, undefined, "chat"), null, "another topic");
});

// Value: protects=moving someone tells their sessions in the rooms they are
// in, and only theirs, and says where they were found; fails_when=other
// people are told, the target room is told to move into itself, or a
// missing person reads as moved; why_new=as above; seam=a fake room service
test("a move is sent to that person's sessions where they are, and says where that was", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const sent = [];
  const { askSessionsToMove } = evictionModule({
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants(room) {
          if (room === "office-gone") throw Object.assign(new Error("gone"), { status: 404, code: "not_found" });
          if (room === "office-down") throw Object.assign(new Error("timeout"), { status: 504 });
          return room === "office-a"
            ? [{ identity: user.id }, { identity: `${user.id}:tab2` }, { identity: "someone-else" }]
            : room === "office-o2" ? [{ identity: "someone-else" }] : [];
        }
        async sendData(room, data, kind, options) {
          if (options.destinationIdentities[0] === "unreachable") throw new Error("gone mid-send");
          sent.push([room, JSON.parse(new TextDecoder().decode(data)), options.topic, options.destinationIdentities]);
        }
      },
    },
  });
  const move = { type: "move", officeId: "o2", name: "Common Room", by: "Ada" };
  t.mock.method(console, "error", () => {});
  const asked = await askSessionsToMove(user.id, ["office-a", "office-o2", "office-gone", "office-down"], move);
  assert.deepEqual(asked, { found: ["office-a"], told: ["office-a"], unchecked: ["office-down"] },
    "a room that could not be read is not a room they are absent from (a gone room is)");
  assert.deepEqual(sent, [
    ["office-a", move, "dropin.office-session", [user.id]],
    ["office-a", move, "dropin.office-session", [`${user.id}:tab2`]],
  ], "each of their sessions, nobody else's");

  sent.length = 0;
  const there = await askSessionsToMove("someone-else", ["office-o2"], move);
  assert.deepEqual(there, { found: ["office-o2"], told: [], unchecked: [] }, "found in the room they would be moved to");
  assert.deepEqual(sent, [], "and not asked to move into it");
});

// Value: protects=a server that cannot reach LiveKit at all says it could
// not check, never that the person is not in a room; fails_when=missing
// credentials read as absence and hide the server problem (found in
// review); why_new=moves; seam=no LiveKit configuration
test("with no LiveKit configured, a move checks nothing rather than finding nobody", async (t) => {
  environment(t, { NODE_ENV: "production" });
  const { askSessionsToMove } = evictionModule({ "livekit-server-sdk": livekit });
  const move = { type: "move", officeId: "o2", name: "Common Room", by: "Ada" };
  assert.deepEqual(await askSessionsToMove(user.id, ["office-a", "office-o2"], move),
    { found: [], told: [], unchecked: ["office-a", "office-o2"] });
});

// Value: protects=you appear in the room you just walked into at once, not after the next poll,
// you are never shown in two rooms, and a tab that is not in a call never hides you from a room
// you are in from another tab; fails_when=your row waits on the 5s poll, a stale poll still lists
// you in the room you left, or an idle tab removes you everywhere; why_new=entering a room took 5s
// or more to show in the room list; seam=none; no_claim=the poll itself
test("your own place is shown from this tab's call, ahead of the poll", () => {
  const { withSelf } = loadSource("src/components/office/use-room-participants.ts", {
    "@/lib/livekit": loadSource("src/lib/livekit/index.ts"),
    "@/lib/poll-gate": loadSource("src/lib/poll-gate.ts"),
  });
  const person = (identity, extra = {}) => ({ identity, name: identity, isMicOn: false, isCameraOn: false, isScreenSharing: false, handRaisedAt: null, ...extra });
  const polled = {
    "office-a": [person("me"), person("pat")],
    "office-b": [person("sam")],
  };
  const raisedAt = Date.now();
  const me = { identity: "me", name: "Me", isMicOn: true, isCameraOn: false, isScreenSharing: false, handRaisedAt: raisedAt };

  // Just walked into b: shown there immediately, with live media, and nowhere else.
  const moved = withSelf(polled, { ...me, officeId: "b" });
  assert.deepEqual(moved["office-a"].map((p) => p.identity), ["pat"]);
  assert.deepEqual(moved["office-b"].map((p) => p.identity), ["sam", "me"]);
  assert.equal(moved["office-b"][1].isMicOn, true, "this tab's mic state, not the poll's");
  assert.equal(moved["office-b"][1].handRaisedAt, raisedAt, "your own hand, without waiting for a poll");
  assert.equal("officeId" in moved["office-b"][1], false, "a participant, not the self record");

  // Walked into a room the poll has never listed.
  assert.deepEqual(withSelf({}, { ...me, officeId: "c" })["office-c"].map((p) => p.identity), ["me"]);
  // Already listed where this tab is: still exactly once.
  assert.deepEqual(withSelf(polled, { ...me, officeId: "a" })["office-a"].map((p) => p.identity), ["pat", "me"]);

  // Not in a call in this tab: it does not know where you are, so it trusts the poll,
  // which may have you in a room from another tab.
  assert.equal(withSelf(polled, { ...me, officeId: null }), polled);
  assert.equal(withSelf(polled, null), polled);
  assert.deepEqual(polled["office-a"].map((p) => p.identity), ["me", "pat"], "the poll's data is never mutated");
});

// Added with raised hands, after review.
// Value: protects=a token can publish and subscribe but cannot rewrite its own identity, so a
// member cannot appear under a colleague's name; fails_when=canUpdateOwnMetadata is granted, which
// LiveKit uses for a participant's name as well as their attributes; why_new=raising a hand needs
// an attribute written, and granting it to the token would also grant the name; seam=none;
// no_claim=how the hand is written instead (tests/raised-hands.test.mjs)
test("a token cannot rewrite its own name or metadata", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const response = await tokenRoute().GET(tokenRequest());
  assert.equal(response.status, 200);
  const { token } = await response.json();
  const claims = await new livekit.TokenVerifier(apiKey, apiSecret).verify(token);
  assert.equal(claims.video.canUpdateOwnMetadata, undefined);
  assert.equal(claims.video.roomAdmin, undefined);
  // What it can do is take part in exactly one room.
  assert.equal(claims.video.room, "office-test");
  assert.equal(claims.video.canPublish, true);
  assert.equal(claims.name, user.name, "the display name comes from the server, not the client");
});

// Value: protects=occupancy carries the moment a hand went up, not a yes or no, so a room list five
// seconds behind still lowers a lapsed hand on time; fails_when=the route sends a boolean or drops
// the attribute; why_new=raised hands are new; seam=none; no_claim=the two-minute rule itself
test("occupancy reports when each hand went up, and nothing for hands that are down", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const raisedAt = Date.now() - 1_000;
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": { roomMemberIds: () => new Set([user.id, "other-user", "stale-user"]) },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() {
          return [
            { identity: "room-user", name: "Room User", tracks: [], attributes: { handRaisedAt: String(raisedAt) } },
            { identity: "other-user", name: "Other", tracks: [], attributes: {} },
            // Long lapsed, and never cleared: it must not read as a hand.
            { identity: "stale-user", name: "Stale", tracks: [], attributes: { handRaisedAt: String(raisedAt - 10 * 60 * 1000) } },
          ];
        }
      },
    },
  });
  const response = await GET(new NextRequest(
    "http://localhost:3000/api/livekit/participants?rooms=office-mine"
  ));
  const { participants } = await response.json();
  assert.deepEqual(
    Object.fromEntries(participants["office-mine"].map((p) => [p.identity, p.handRaisedAt])),
    { "room-user": raisedAt, "other-user": null, "stale-user": null }
  );
});


test("presence-only polling reveals neither occupancy nor counts nor names", async (t) => {
  environment(t, { NODE_ENV: "development" });
  let listed = [{identity:"other-user",name:"Secret Name",tracks:[]}, {identity:"other-user:second",name:"Secret Name",tracks:[]}];
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": {getCurrentUser:async()=>user},
    "@/lib/livekit/access": {
      roomMemberIds:()=>new Set([user.id,"other-user"]), knownUserIds:ids=>new Set(ids),
      occupancyVisibilityForRooms:rooms=>new Map(rooms.map(room=>[room,"presence"])),
    },
    "livekit-server-sdk": {...livekit,RoomServiceClient:class {
      async listParticipants(){return listed;} async removeParticipant(){}
    }},
  });
  const request=()=>GET(new NextRequest("http://localhost:3000/api/livekit/participants?rooms=office-private"));
  let body=await (await request()).json();
  assert.deepEqual(body.participants,{"office-private":[]});
  assert.equal(body.occupied, undefined, "presence only reveals no occupancy");
  const occupiedAnswer = body;
  assert.equal(body.headcounts,undefined);
  assert.ok(!JSON.stringify(body).includes("Secret Name"));
  listed=[];
  body=await (await request()).json();
  assert.deepEqual(body, occupiedAnswer, "empty and occupied rooms have identical occupancy responses");
});

// Found in review.
// Value: protects=a workspace whose rooms are closed still has members who may watch its rooms, and their
// poll removes everyone still connected, because nobody may be in its calls; fails_when=the route uses one
// roster for both watching and calling, so no poll gets past the watcher check and live calls carry on;
// why_new=closing rooms is new; seam=none; no_claim=a suspended workspace (nobody may watch it; the server
// sweep ends its calls) and a real LiveKit
test("a poll of a closed workspace's room removes everyone still in its call", async (t) => {
  environment(t, { NODE_ENV: "development" });
  const removed = [];
  const { GET } = loadSource("src/app/api/livekit/participants/route.ts", {
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/access": {
      memberIdsForRooms: (rooms) => new Map(rooms.map((room) => [room, { readers: new Set([user.id, "other-user"]), callers: new Set() }])),
      knownUserIds: (ids) => new Set(ids),
    },
    "livekit-server-sdk": {
      ...livekit,
      RoomServiceClient: class {
        async listParticipants() { return [{ identity: "other-user", name: "Other", tracks: [] }, { identity: user.id, name: "Me", tracks: [] }]; }
        async removeParticipant(room, identity) { removed.push(identity); }
      },
    },
  });
  const answer = await (await GET(new NextRequest("http://localhost:3000/api/livekit/participants?rooms=office-closed"))).json();
  assert.deepEqual(removed.sort(), ["other-user", user.id].sort(), "both are cut off");
  assert.deepEqual(answer.participants, { "office-closed": [] }, "the watcher still sees the room, empty");
});

// Value: protects=capacity refusal happens before superseding the caller's current session;
// seam=real route, controlled admission/provider edges; no_claim=real counting (capacity/LiveKit integration).
test('a new caller at capacity gets a typed five-second refusal before any old-call eviction',async t=>{
  environment(t,{NODE_ENV:'development'});let evictions=0;
  const route=tokenRoute(user,{checkCallCapacity:async()=>({allowed:false,retryAfter:5}),endSessionsInOtherRooms:async()=>{evictions++;}});
  const response=await route.GET(new NextRequest('http://localhost/api/livekit/token?room=office-new'));
  assert.equal(response.status,503);assert.equal(response.headers.get('retry-after'),'5');assert.equal((await response.json()).code,'AT_CAPACITY');assert.equal(evictions,0);
});
test('call rights lost during capacity discovery refuse before JWT supersession',async t=>{
  environment(t,{NODE_ENV:'development'});let authorized=true,evictions=0;
  const route=tokenRoute(user,{canAccessRoom:()=>authorized,checkCallCapacity:async()=>{authorized=false;return{allowed:true};},endSessionsInOtherRooms:async()=>{evictions++;}});
  const response=await route.GET(new NextRequest('http://localhost/api/livekit/token?room=office-new'));
  assert.equal(response.status,403);assert.equal((await response.json()).code,'WORKSPACE_ACCESS_DENIED');assert.equal(evictions,0);
});
test('the browser token client retains typed capacity and door recovery without parsing error text',async t=>{
  const client=loadSource('src/lib/livekit/index.ts');
  t.mock.method(globalThis,'fetch',async()=>Response.json({code:'AT_CAPACITY',retry_after:5},{status:503,headers:{'Retry-After':'5'}}));
  await assert.rejects(client.getLiveKitToken('office-new'),error=>error instanceof client.LiveKitTokenError&&error.code==='AT_CAPACITY'&&error.retryAfter===5);
  globalThis.fetch=async()=>Response.json({code:'DOOR_CLOSED',reason:'closed'},{status:403});
  await assert.rejects(client.getLiveKitToken('office-new'),error=>error.reason==='closed'&&error.code==='DOOR_CLOSED');
});
