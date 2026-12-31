import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { serverEntryPoints } from "./support/server-exports.mjs";
import { loader } from "./support/source-loader.mjs";

// The status walk: every server action, called by a member of a workspace that
// is suspended or whose rooms are closed, or by an account that has been
// deactivated, does what src/lib/access says that state allows. The access
// module's tests pin the rules; this walk pins that each action asks them.

const root = process.cwd();
const schema = loader({})("src/lib/db/schema.ts");
const { getOfficeRoomName } = loader({})("src/lib/livekit/index.ts");
const { NextRequest } = createRequire(import.meta.url)("next/server");
const routeFiles = ["livekit/token", "livekit/participants", "offices/[officeId]/extensions", "offices/[officeId]/radio", "offices/[officeId]/wallpaper", "chat/images/[id]", "viewer/onboarding",
  "offices/[officeId]/recording", "meeting-recordings/[id]/audio"];
const recordingConfig = loader({})("src/lib/meeting-recordings/config.ts");

// Chat pictures live beside the database file; give the walk its own.
const scratch = mkdtempSync(path.join(tmpdir(), "status-walk-"));
process.env.DATABASE_PATH = path.join(scratch, "huddlecafe.db");
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

// A route's answer in the shape the walk reads: success is a 200.
async function answer(response) {
  return { success: response.status === 200, status: response.status, data: await response.json().catch(() => null) };
}
const get = (url) => new NextRequest(new URL(url, "http://huddle.test"));
const people = {
  owner: { id: "account-olivia", email: "owner@example.com", name: "Olivia" },
  bob: { id: "account-bob", email: "bob@example.com", name: "Bob" },
  carol: { id: "account-carol", email: "carol@example.com", name: "Carol" },
  dave: { id: "account-dave", email: "dave@example.com", name: "Dave" },
};

// One world: a database, the action modules loaded against it, and a cookie
// jar holding one person's session. Sessions go through the real session
// module, so a deactivated account is turned away the way production does it.
function world(sqlite) {
  const db = drizzle(sqlite, { schema });
  const sent = [];
  const bobRoom = () => db.select().from(schema.offices).where(eq(schema.offices.ownerId, people.bob.id)).get()?.id ?? "none";
  let sessionId;
  const stubs = {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/meeting-recordings/config": {
      ...recordingConfig,
      meetingRecordingConfig: () => ({ workspaceId: db.select({ id: schema.workspaces.id }).from(schema.workspaces)
        .where(eq(schema.workspaces.slug, "team")).get()?.id }),
    },
    "next/cache": { revalidatePath: () => {}, revalidateTag: () => {} },
    "next/headers": {
      cookies: async () => ({
        get: (name) => (name === "session" && sessionId ? { name, value: sessionId } : undefined),
        set: () => {},
        delete: () => {},
      }),
      headers: async () => new Headers(),
    },
    "next/navigation": { redirect: (to) => { throw Object.assign(new Error(`redirect ${to}`), { redirectTo: to }); } },
    "livekit-server-sdk": {
      ParticipantInfo_State: { ACTIVE: 2 },
      RoomServiceClient: class {
        // Bob is on a call in his own room, so there is someone to move.
        constructor() {
          return new Proxy({}, {
            get: (_, method) => async (room) => {
              if (method === "getParticipant") return { sid: "PA_fixture", state: 2 };
              if (method === "listRooms" && room?.length) return [{ sid: "RM_fixture" }];
              if (method !== "listParticipants") return [];
              if (room?.endsWith(bobRoom())) return [{ identity: `${people.bob.id}:tab`, tracks: [] }];
              return [{ identity: people.owner.id, sid: "PA_owner", state: 2 }];
            },
          });
        }
      },
      AccessToken: class { addGrant() {} async toJwt() { return "jwt"; } },
      DataPacket_Kind: { RELIABLE: 0 },
      TrackSource: { CAMERA: 1, MICROPHONE: 2, SCREEN_SHARE: 3, SCREEN_SHARE_AUDIO: 4 },
    },
    "@/lib/livekit/server": {
      getLiveKitServerConfig: () => ({ host: "http://livekit.test", apiKey: "key", apiSecret: "secret" }),
    },
    // Invites send mail; a machine with a relay configured must not get it.
    "@/lib/email": {
      queueWorkspaceInviteEmail: (message) => { sent.push(message); },
      queueMagicLinkEmail: (message) => { sent.push(message); },
    },
    "@/lib/push/send": {
      notifyDirectMessage: async () => {},
      notifyTest: async () => ({ attempted: 0, delivered: 0 }),
    },
  };
  const load = loader(stubs);
  const actions = {};
  for (const name of ["auth", "call-moderation", "deafen", "hands", "invites", "knocks", "messages", "office-messages", "offices",
    "presence", "push", "meeting-recordings", "room-extensions", "room-radio", "typing", "workspaces", "onboarding", "entry-feedback"]) {
    Object.assign(actions, load(`src/actions/${name}.ts`));
  }
  const routes = {};
  for (const route of routeFiles) routes[route] = load(`src/app/api/${route}/route.ts`);
  return {
    db,
    actions,
    routes,
    sent,
    as: (person) => { sessionId = person ? `session-${person.id}` : undefined; },
  };
}

function form(fields) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

function ok(result, step) {
  assert.equal(result?.success, true, `${step}: ${JSON.stringify(result)}`);
  return result.data;
}

// The seeded workspace, built through the actions themselves, then saved so
// every call below starts from a fresh copy of it.
async function seed() {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  sqlite.pragma("foreign_keys = ON");
  const w = world(sqlite);
  const { db, actions: a } = w;
  const later = new Date(Date.now() + 24 * 60 * 60 * 1000);
  db.insert(schema.users).values(Object.values(people)).run();
  db.insert(schema.sessions).values(Object.values(people).map((p) => ({ id: `session-${p.id}`, userId: p.id, expiresAt: later }))).run();

  // A fresh database keeps creation to instance admins; this team's install lets everyone.
  db.update(schema.instanceSettings).set({ workspaceCreation: "everyone" }).run();
  w.as(people.owner);
  const { id: ws, slug } = ok(await a.createWorkspace(form({ name: "Team" })), "create workspace");
  db.update(schema.workspaces).set({ publicConversionVersion: 1 }).where(eq(schema.workspaces.id, ws)).run();
  const { inviteCode } = db.select().from(schema.workspaces).where(eq(schema.workspaces.id, ws)).get();
  w.as(people.bob);
  ok(await a.joinWorkspaceByInvite(inviteCode), "bob joins");
  const rooms = db.select().from(schema.offices).where(eq(schema.offices.workspaceId, ws)).all();
  const common = rooms.find((r) => !r.ownerId).id;
  const ownerOffice = rooms.find((r) => r.ownerId === people.owner.id).id;
  const bobOffice = rooms.find((r) => r.ownerId === people.bob.id).id;

  ok(await a.sendOfficeMessage(common, "Bob in the room", "seed-bob-room"), "bob writes in the room");
  w.as(people.owner);
  // Carol joins as a visitor, so the workspace has one to list.
  ok(await a.updateDefaultTenancy(ws, "visitor"), "visitors by default");
  w.as(people.carol);
  ok(await a.joinWorkspaceByInvite(inviteCode), "carol joins");
  w.as(people.owner);
  ok(await a.updateDefaultTenancy(ws, "tenant"), "tenants by default");
  const selections = [{ extensionId: "stopwatch", configVersion: 1, config: {} }];
  const room = ok(await a.updateOffice(common, { extensions: { expectedExtensionsRevision: 0, selections } }), "stopwatch");
  const roomMessage = ok(await a.sendOfficeMessage(common, "Hello room", "seed-room"), "room message").id;
  const recording = "walk-recording";
  db.insert(schema.meetingRecordings).values({
    id: recording, workspaceId: ws, officeId: common, roomSid: "RM_fixture", title: "Common Room",
    state: "ready", createdAt: Date.now(), expiresAt: later.getTime(),
  }).run();
  db.insert(schema.meetingRecordingParticipants).values({
    recordingId: recording, participantSid: "PA_fixture", userId: people.owner.id, name: people.owner.name,
  }).run();
  db.insert(schema.meetingRecordingAudio).values({ recordingId: recording, audio: Buffer.from("0000ftyp01234567") }).run();
  const bobRoomMessage = db.select().from(schema.officeMessages).where(eq(schema.officeMessages.senderId, people.bob.id)).get().id;
  const dm = ok(await a.sendDirectMessage(people.bob.id, "Hello Bob", "seed-dm", [], ws), "direct message");
  ok(await a.reportPresence("online"), "owner is online");
  // A picture in the room's chat, as a send would have attached it.
  const picture = "walkpicture0001";
  mkdirSync(path.join(scratch, "uploads"), { recursive: true });
  writeFileSync(path.join(scratch, "uploads", picture), "png");
  db.insert(schema.chatImages).values({ id: picture, uploaderId: people.owner.id, mime: "image/png", size: 3, width: 1, height: 1,
    officeMessageId: roomMessage, workspaceId: ws }).run();
  // And one on its wall, as an upload would have hung it.
  const pngHeader = Buffer.from("89504e470d0a1a0a0000000d494844520000001000000010", "hex");
  mkdirSync(path.join(scratch, "uploads", "wallpapers"), { recursive: true });
  writeFileSync(path.join(scratch, "uploads", "wallpapers", `${common}.walk`), pngHeader);
  db.update(schema.offices).set({ wallpaper: "upload:walk" }).where(eq(schema.offices.id, common)).run();
  ok(await a.setDoorState(ownerOffice, "ask"), "door asks");
  w.as(people.bob);
  const { knockId } = ok(await a.knockOnOffice(ownerOffice), "bob knocks");
  const ids = { ws, slug, inviteCode, common, ownerOffice, bobOffice, roomMessage, bobRoomMessage,
    conversation: dm.conversationId, dmMessage: dm.id, knockId, picture, recording,
    extensionsRevision: room.extensionsRevision, stopwatchRevision: room.stopwatch.revision };
  const image = sqlite.serialize();
  sqlite.close();
  return { image, ids };
}

// Each entry is one call. `need` is the capability it uses, read from the
// access module's rules: read and admin survive closed rooms; chatWrite and
// call do not; nothing survives suspension or deactivation. Three more:
// "takeBack" is removing what is already there (deleting a message, taking
// back or turning away a knock), allowed once rooms close so a pasted secret
// can still go; "join" is an invite link, which a closed workspace still
// takes; "list" is the workspace list, which keeps a suspended workspace so
// its page can say why.
// `allowed` says what success looks like when the call is not plain
// ActionResult/ChatResult success.
// Some reads answer with the data itself rather than a result object.
const listed = (key) => (r, ids) => r != null && r.success !== false && JSON.stringify(r.data ?? r).includes(ids[key] ?? key);
const receiptOperation = `v1.${Date.now()}.00000000-0000-4000-8000-000000000001`;
const calls = [
  // workspaces.ts
  { name: "getMyWorkspaces", need: "list", call: (a) => a.getMyWorkspaces(), allowed: listed("ws") },
  { name: "getWorkspace", need: "read", call: (a, i) => a.getWorkspace(i.ws) },
  { name: "resolveWorkspace", need: "read", call: (a, i) => a.resolveWorkspace(i.slug) },
  { name: "getWorkspaceMembers", need: "read", call: (a, i) => a.getWorkspaceMembers(i.ws), allowed: listed(people.bob.id) },
  { name: "updateWorkspaceSlug", need: "admin", call: (a, i) => a.updateWorkspaceSlug(i.ws, form({ slug: "renamed-team" })) },
  { name: "regenerateInviteCode", need: "admin", call: (a, i) => a.regenerateInviteCode(i.ws) },
  { name: "replaceWorkspaceInviteLink", need: "admin", call: (a, i) => a.replaceWorkspaceInviteLink(i.ws) },
  { name: "saveNewMemberTenancy", need: "admin", call: (a, i) => a.saveNewMemberTenancy(i.ws, "visitor") },
  { name: "joinWorkspaceWithFeedback", need: "join", as: "dave", call: (a, i) => a.joinWorkspaceWithFeedback(i.inviteCode) },
  { name: "updateWorkspace", need: "admin", call: (a, i) => a.updateWorkspace(i.ws, form({ name: "Renamed" })) },
  { name: "updateWorkspaceTheme", need: "admin", call: (a, i) => a.updateWorkspaceTheme(i.ws, "nord") },
  { name: "updateMyTheme", need: "read", call: (a, i) => a.updateMyTheme(i.ws, null) },
  { name: "deleteWorkspace", need: "admin", call: (a, i) => a.deleteWorkspace(i.ws) },
  { name: "removeWorkspaceMember", need: "admin", call: (a, i) => a.removeWorkspaceMember(i.ws, people.bob.id) },
  { name: "updateWorkspaceMemberRole", need: "admin", call: (a, i) => a.updateWorkspaceMemberRole(i.ws, people.bob.id, "admin") },
  { name: "setMemberTenancy", need: "admin", call: (a, i) => a.setMemberTenancy(i.ws, people.bob.id, "visitor") },
  { name: "updateDefaultTenancy", need: "admin", call: (a, i) => a.updateDefaultTenancy(i.ws, "visitor") },
  { name: "getWorkspaceInviteSettings", need: "read", call: (a, i) => a.getWorkspaceInviteSettings(i.ws) },
  { name: "dismissOnboardingNotice", need: "admin", call: (a, i) => a.dismissOnboardingNotice(`public-conversion:1:${i.ws}`, i.ws) },
  { name: "joinWorkspaceByInvite", need: "join", as: "dave", call: (a, i) => a.joinWorkspaceByInvite(i.inviteCode) },
  // offices.ts
  { name: "createOffice", need: "admin", call: (a, i) => a.createOffice(form({ name: "Studio", workspaceId: i.ws })) },
  { name: "getOffices", need: "read", call: (a, i) => a.getOffices(i.ws), allowed: listed("common") },
  { name: "getWorkspaceVisitors", need: "read", call: (a, i) => a.getWorkspaceVisitors(i.ws), allowed: listed(people.carol.id) },
  { name: "getOffice", need: "read", call: (a, i) => a.getOffice(i.common) },
  { name: "updateOffice", need: "admin", call: (a, i) => a.updateOffice(i.common, { description: "Hello", baselines: { description: { value: null, revision: 0 } } }) },
  { name: "deleteOffice", need: "admin", call: (a, i) => a.deleteOffice(i.bobOffice) },
  { name: "setDoorState", need: "read", call: (a, i) => a.setDoorState(i.ownerOffice, "open") },
  { name: "getOfficeDoors", need: "read", call: (a, i) => a.getOfficeDoors(i.ws), allowed: listed("common") },
  { name: "moveMemberToOffice", need: "call", call: (a, i) => a.moveMemberToOffice(people.bob.id, i.common) },
  // knocks.ts
  { name: "knockOnOffice", need: "call", as: "bob", call: (a, i) => a.knockOnOffice(i.ownerOffice) },
  { name: "answerKnock (let in)", need: "call", call: (a, i) => a.answerKnock(i.knockId, true) },
  { name: "answerKnock (turn away)", need: "takeBack", call: (a, i) => a.answerKnock(i.knockId, false) },
  { name: "withdrawKnock", need: "takeBack", as: "bob", call: (a, i) => a.withdrawKnock(i.knockId) },
  { name: "getKnockStatus", need: "read", as: "bob", call: (a, i) => a.getKnockStatus(i.knockId) },
  { name: "getKnocksAtMyDoor", need: "call", call: (a) => a.getKnocksAtMyDoor(), allowed: listed("knockId") },
  // hands.ts, deafen.ts, room-extensions.ts, invites.ts
  { name: "beginWorkspaceInviteRequest", need: "read", call: (a, i) => a.beginWorkspaceInviteRequest(i.ws) },
  { name: "setRaisedHand", need: "call", call: (a, i) => a.setRaisedHand(i.common, true) },
  { name: "moderateParticipant", need: "call", call: async (a, i) => {
    // An instance admin's, on top of the room's own access.
    const before = process.env.INSTANCE_ADMINS;
    process.env.INSTANCE_ADMINS = people.owner.email;
    try { return await a.moderateParticipant("disconnect", i.bobOffice, people.bob.id); }
    finally { if (before === undefined) delete process.env.INSTANCE_ADMINS; else process.env.INSTANCE_ADMINS = before; }
  } },
  { name: "setDeafened", need: "call", call: (a, i) => a.setDeafened(i.common, true) },
  { name: "commandStopwatch", need: "admin", call: (a, i) => a.commandStopwatch(i.common, { command: "start", expectedExtensionsRevision: i.extensionsRevision, expectedStopwatchRevision: i.stopwatchRevision }) },
  { name: "sendWorkspaceInvites", need: "admin", call: (a, i) => a.sendWorkspaceInvites(i.ws, "new@example.com"),
    allowed: (r, i, w) => r?.success === true && w.sent.length === 1 },
  { name: "checkWorkspaceInvites", need: "read", before: (a, i) => a.sendWorkspaceInvites(i.ws, "new@example.com", receiptOperation), call: (a, i) => a.checkWorkspaceInvites(i.ws, "new@example.com", receiptOperation) },
  // office-messages.ts
  { name: "sendOfficeMessage", need: "chatWrite", call: (a, i) => a.sendOfficeMessage(i.common, "More", "walk-room") },
  { name: "getOfficeMessages", need: "read", call: (a, i) => a.getOfficeMessages(i.common) },
  { name: "editOfficeMessage", need: "chatWrite", call: (a, i) => a.editOfficeMessage(i.common, i.roomMessage, "Edited") },
  { name: "deleteOfficeMessage", need: "takeBack", call: (a, i) => a.deleteOfficeMessage(i.common, i.roomMessage) },
  { name: "deleteOfficeMessage (moderator)", need: "takeBack", call: (a, i) => a.deleteOfficeMessage(i.common, i.bobRoomMessage) },
  { name: "markOfficeMessagesAsRead", need: "read", as: "bob", call: (a, i) => a.markOfficeMessagesAsRead(i.common, [i.roomMessage]) },
  { name: "getOfficeUnreadCount", need: "read", call: (a, i) => a.getOfficeUnreadCount(i.common) },
  { name: "getWorkspaceOfficeUnread", need: "read", call: (a, i) => a.getWorkspaceOfficeUnread(i.ws) },
  { name: "getChatWorkspaceMembers", need: "read", call: (a, i) => a.getChatWorkspaceMembers(i.ws) },
  // messages.ts
  { name: "getOrCreateConversation", need: "read", call: (a, i) => a.getOrCreateConversation(people.bob.id, i.ws) },
  { name: "sendMessage", need: "chatWrite", call: (a, i) => a.sendMessage(i.conversation, "Again", "walk-dm") },
  { name: "sendDirectMessage", need: "chatWrite", call: (a, i) => a.sendDirectMessage(people.bob.id, "Again", "walk-dm2", [], i.ws) },
  { name: "inviteToOffice", need: "call", call: (a, i) => a.inviteToOffice(i.ownerOffice, people.bob.id, "walk-invite") },
  { name: "getMessages", need: "read", call: (a, i) => a.getMessages(i.conversation) },
  { name: "markConversationAsRead", need: "read", as: "bob", call: (a, i) => a.markConversationAsRead(i.conversation, [i.dmMessage]) },
  { name: "editMessage", need: "chatWrite", call: (a, i) => a.editMessage(i.conversation, i.dmMessage, "Edited") },
  { name: "deleteMessage", need: "takeBack", call: (a, i) => a.deleteMessage(i.conversation, i.dmMessage) },
  { name: "getConversationsWithUnread", need: "read", call: (a, i) => a.getConversationsWithUnread(undefined, 20, i.ws), allowed: listed("conversation") },
  { name: "getLatestUnreadConversation", need: "read", as: "bob", call: (a, i) => a.getLatestUnreadConversation(i.ws), allowed: listed("conversation") },
  { name: "getWorkspaceDmUnread", need: "read", as: "bob", call: (a) => a.getWorkspaceDmUnread(), allowed: listed("ws") },
  { name: "getConversation", need: "read", call: (a, i) => a.getConversation(i.conversation) },
  { name: "getUserById", need: "read", call: (a) => a.getUserById(people.bob.id) },
  { name: "GET viewer/onboarding", need: "read", call: async (a, i, r) => answer(await r["viewer/onboarding"].GET(get(`/api/viewer/onboarding?workspaceId=${i.ws}`))), allowed: (r) => r?.data?.workspace !== null && r?.data?.workspace !== undefined },
  // API routes. The participants poll lists a room to anyone who can read
  // the workspace, and the people in its call only while calls are allowed.
  { name: "GET livekit/token", need: "call", call: async (a, i, r) => answer(await r["livekit/token"].GET(get(`/api/livekit/token?room=${getOfficeRoomName(i.common)}`))) },
  { name: "GET livekit/participants", need: "read", call: async (a, i, r) => answer(await r["livekit/participants"].GET(get(`/api/livekit/participants?rooms=${getOfficeRoomName(i.bobOffice)}`))), allowed: (r, i) => Object.hasOwn(r?.data?.participants ?? {}, getOfficeRoomName(i.bobOffice)) },
  { name: "GET livekit/participants (callers)", need: "call", call: async (a, i, r) => answer(await r["livekit/participants"].GET(get(`/api/livekit/participants?rooms=${getOfficeRoomName(i.bobOffice)}`))), allowed: listed(people.bob.id) },
  { name: "GET offices/[officeId]/radio", need: "call", call: (a, i, r) => readRadio(i, r) },
  { name: "changeRoomRadio", need: "call", call: async (a, i, r) => {
    const { data } = await readRadio(i, r);
    return a.changeRoomRadio({ officeId: i.common, participantSid: "PA_owner" }, {
      type: "tune", stationId: "radio-fish", generation: data.generation ?? "old", expectedRevision: data.revision ?? 0,
    });
  } },
  { name: "setRoomWallpaper", need: "admin", call: (a, i) => a.setRoomWallpaper(i.ownerOffice, "motion:tide") },
  { name: "GET offices/[officeId]/wallpaper", need: "read", as: "bob", call: async (a, i, r) => ({ success: (await r["offices/[officeId]/wallpaper"].GET(get("/"), { params: Promise.resolve({ officeId: i.common }) })).status === 200 }) },
  { name: "POST offices/[officeId]/wallpaper", need: "admin", call: (a, i, r) => hangPicture(i, r) },
  { name: "GET offices/[officeId]/extensions", need: "read", call: async (a, i, r) => answer(await r["offices/[officeId]/extensions"].GET(get("/"), { params: Promise.resolve({ officeId: i.common }) })) },
  { name: "GET offices/[officeId]/recording", need: "call", call: async (a, i, r) => answer(await r["offices/[officeId]/recording"].GET(get("/?sid=PA_fixture"), { params: Promise.resolve({ officeId: i.common }) })) },
  { name: "POST offices/[officeId]/recording", need: "call", call: async (a, i, r) => {
    const result = await r["offices/[officeId]/recording"].POST(new Request("http://huddle.test", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "start", sid: "PA_fixture" }),
    }), { params: Promise.resolve({ officeId: i.common }) });
    return { success: result.status === 201, status: result.status };
  } },
  { name: "renameMeetingRecording", need: "admin", call: (a, i) => a.renameMeetingRecording(i.ws, i.recording, "Team meeting") },
  { name: "deleteMeetingRecording", need: "admin", call: (a, i) => a.deleteMeetingRecording(i.ws, i.recording) },
  ...["GET", "HEAD"].map((method) => ({ name: `${method} meeting-recordings/[id]/audio`, need: "read",
    call: async (a, i, r) => answer(await r["meeting-recordings/[id]/audio"][method](get("/"), { params: Promise.resolve({ id: i.recording }) })),
  })),
  { name: "GET chat/images/[id]", need: "read", as: "bob", call: async (a, i, r) => answer(await r["chat/images/[id]"].GET(get("/"), { params: Promise.resolve({ id: i.picture }) })) },
  // typing.ts, presence.ts
  // Olivia starts typing in the room while it is open; does Bob see it?
  { name: "getVisibleTyping", need: "read", as: "bob", before: (a, i) => a.reportTyping("office", i.common, true),
    call: (a) => a.getVisibleTyping(), allowed: listed(people.owner.id) },
  { name: "getVisiblePresence", need: "read", as: "bob", call: (a) => a.getVisiblePresence(), allowed: listed(people.owner.id) },
  { name: "reportTyping (room)", need: "chatWrite", call: (a, i) => a.reportTyping("office", i.common, true) },
  { name: "reportTyping (direct)", need: "chatWrite", call: (a, i) => a.reportTyping("dm", i.conversation, true) },
];

async function readRadio(i, routes) {
  const request = get("/");
  request.headers.set("X-Participant-Sid", "PA_owner");
  return answer(await routes["offices/[officeId]/radio"].GET(request, { params: Promise.resolve({ officeId: i.common }) }));
}

/** The owner puts their own picture on their office's wall. */
async function hangPicture(i, routes) {
  const body = new FormData();
  body.set("file", new File([Buffer.from("89504e470d0a1a0a0000000d494844520000001000000010", "hex")], "wall.png", { type: "image/png" }));
  const request = new NextRequest("http://huddle.test/", { method: "POST", body });
  const response = await routes["offices/[officeId]/wallpaper"].POST(request, { params: Promise.resolve({ officeId: i.ownerOffice }) });
  return { success: response.status === 201 };
}

// Exported actions the walk leaves out, each with why: none of them reads or
// writes one workspace's data.
const outsideAnyWorkspace = {
  getWorkspaceSettingsLink: "fresh owner/session/suspension matrix in workspace-handoff-action.test.mjs",
  "GET workspaces/[workspaceId]/state": "minimal membership-only state, including suspension, in workspace-presentation.test.mjs",
  "POST meeting-recordings/worker": "bearer and capture lease checked in meeting-recordings.test.mjs",
  ...Object.fromEntries(["admin", "admin/[...path]"].flatMap(route => ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map(method => [`${method} ${route}`, "bearer operator boundary across workspace states in admin-api.test.mjs"]))),
  loginAsAdmin: "signs in (development only)",
  loginAsSecondAdmin: "signs in (development only)",
  requestMagicLink: "signs in",
  signInWithCode: "signs in",
  signOut: "signs out",
  checkAuthStatus: "says who is signed in",
  createWorkspace: "makes a new workspace",
  reportPresence: "the caller's own presence",
  setStatusLine: "the caller's own status line",
  savePushSubscription: "the caller's own browser",
  removePushSubscription: "the caller's own browser",
  sendTestNotification: "the caller's own browser",
  saveSignupAccess: "the install's sign-up rules; instance admins only (tests/instance-admin.test.mjs)",
  saveWorkspaceCreation: "the install's workspace creation; instance admins only (tests/instance-admin.test.mjs)",
  listAccounts: "the install's accounts; instance admins only (tests/instance-admin.test.mjs)",
  deactivateAccount: "a whole account, across workspaces; instance admins only (tests/instance-admin.test.mjs)",
  reactivateAccount: "a whole account, across workspaces; instance admins only (tests/instance-admin.test.mjs)",
  grantInstanceAdmin: "the install's admins; instance admins only (tests/instance-admin.test.mjs)",
  revokeInstanceAdmin: "the install's admins; instance admins only (tests/instance-admin.test.mjs)",
  createFakePeople: "development only, in the seeded workspace (tests/dev-tools.test.mjs)",
  "GET health": "the liveness probe",
  "GET radio/[stationId]/now-playing": "public track information for a fixed preset, independent of any room",
  "POST auth/verify": "signs in",
  "POST avatar": "the caller's own photo",
  "DELETE avatar": "the caller's own photo",
  "POST push/subscription": "the caller's own browser",
  "POST chat/images": "an upload is the uploader's alone until a send attaches it, and sending checks chatWrite",
  "DELETE chat/images/[id]": "takes back the caller's own unsent upload",
  "GET avatars/[userId]": "follows sharesWorkspace, pinned per state in tests/access.test.mjs",
  "POST livekit/connection-test": "instance admins only, in no workspace's rooms (tests/connection-test.test.mjs)",
};

// Value: protects=a new server action is walked through every state; fails_when=an action is
// exported without an entry here or a reason above; why_new=the walk is new; seam=none;
// no_claim=whether the entry exercises the action's every branch
test("the walk covers every exported action and route handler", async () => {
  const { actions, routes } = serverEntryPoints(root);
  const exported = [...actions, ...routes];
  const walked = new Set(calls.map((entry) => entry.name.replace(/ \(.*\)$/, "")));
  const missing = exported.filter((name) => !walked.has(name) && !Object.hasOwn(outsideAnyWorkspace, name));
  const stale = [...walked, ...Object.keys(outsideAnyWorkspace)].filter((name) => !exported.includes(name));
  assert.deepEqual({ missing, stale }, { missing: [], stale: [] });
});

const survives = {
  open: () => true,
  closed: (need) => ["read", "admin", "takeBack", "join", "list"].includes(need),
  suspended: (need) => need === "list",
};

function setState(db, state, ids) {
  if (state === "closed") db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, ids.ws)).run();
  if (state === "suspended") {
    db.update(schema.workspaces).set({ suspendedAt: new Date(), suspendedReason: "test" }).where(eq(schema.workspaces.id, ids.ws)).run();
  }
}

async function run(image, ids, entry, prepare) {
  const sqlite = new Database(image);
  sqlite.pragma("foreign_keys = ON");
  try {
    const w = world(sqlite);
    if (entry.before) {
      w.as(people.owner);
      ok(await entry.before(w.actions, ids), `${entry.name}: before`);
    }
    prepare(w);
    w.as(people[entry.as ?? "owner"]);
    const result = await entry.call(w.actions, ids, w.routes);
    return (entry.allowed ?? ((r) => r?.success === true))(result, ids, w) ? "allowed" : `refused ${JSON.stringify(result)}`;
  } finally {
    sqlite.close();
  }
}

const seeded = seed();

// Value: protects=each action and route asks src/lib/access before acting, so closing rooms stops calls and
// chat writes and suspension stops everything; fails_when=an action skips the check (seven did: deleting,
// joining, doors and knocks in a suspended workspace, and letting a knock in once rooms closed);
// why_new=only chat had per-state tests; seam=LiveKit and push stubbed; no_claim=pages
for (const state of ["open", "closed", "suspended"]) {
  test(`every workspace action and route in a ${state} workspace does what access allows`, async () => {
    const { image, ids } = await seeded;
    const wrong = [];
    for (const entry of calls) {
      const outcome = await run(image, ids, entry, (w) => setState(w.db, state, ids));
      const expected = survives[state](entry.need) ? "allowed" : "refused";
      if (!outcome.startsWith(expected)) wrong.push(`${entry.name} (${entry.need}): expected ${expected}, got ${outcome}`);
    }
    assert.deepEqual(wrong, []);
  });
}

// Value: protects=a deactivated account's live session does nothing; fails_when=an action identifies the
// caller some other way than the session module; why_new=pinned for chat only; seam=real session module,
// cookie stubbed; no_claim=sign-in, which is outside these calls
test("a deactivated account is turned away by every action and route", async () => {
  const { image, ids } = await seeded;
  const wrong = [];
  for (const entry of calls) {
    const outcome = await run(image, ids, entry, (w) => {
      const who = people[entry.as ?? "owner"].id;
      w.db.update(schema.users).set({ status: "deactivated", deactivatedAt: new Date() }).where(eq(schema.users.id, who)).run();
    });
    if (outcome === "allowed") wrong.push(entry.name);
  }
  assert.deepEqual(wrong, []);
});
