import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import ts from "typescript";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

function loadSource(relativePath, dependencies = {}) {
  const filename = path.resolve(relativePath);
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

const pollGate = loadSource("src/lib/poll-gate.ts");
const presence = loadSource("src/lib/presence.ts", { "./poll-gate": pollGate });
const statusLine = loadSource("src/lib/status-line.ts");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// Value: protects=the status menu offers the same durations Discord does, in
// order, with Forever last and meaning "no end"; fails_when=a duration is
// dropped, reordered or Forever gets a finite length; why_new=timed statuses
// are new; seam=none; no_claim=the menu rendering (presence.test.mjs)
test("timed statuses run 15 minutes to 3 days, or forever", () => {
  assert.deepEqual(
    presence.STATUS_DURATIONS.map((d) => [d.label, d.ms]),
    [
      ["For 15 minutes", 15 * MINUTE],
      ["For 1 hour", HOUR],
      ["For 8 hours", 8 * HOUR],
      ["For 24 hours", 24 * HOUR],
      ["For 3 days", 72 * HOUR],
      ["Forever", null],
    ]
  );
});

// Value: protects=a timed status says when it ends in words a person reads at
// a glance: a time today, a weekday and time this week, a date beyond;
// fails_when=the label shows a raw timestamp, the wrong day, or "until" for a
// time already past; why_new=timed statuses are new; seam=a fixed clock and
// en-US formatting; no_claim=other locales' word order
test("the end of a timed status reads as a time, a weekday or a date", () => {
  const now = new Date(2026, 10, 9, 14, 0).getTime(); // Mon Nov 9 2026, 2:00 PM local
  const opts = { locale: "en-US" };
  assert.equal(presence.untilLabel(now + 15 * MINUTE, now, opts), "until 2:15 PM");
  assert.equal(presence.untilLabel(now + 24 * HOUR, now, opts), "until Tue 2:00 PM");
  assert.equal(presence.untilLabel(now + 10 * 24 * HOUR, now, opts), "until Nov 19");
  assert.equal(presence.untilLabel(now - MINUTE, now, opts), null, "a time already past has no label");
});

// Value: protects=a status line is plain short text: trimmed, single-spaced,
// free of control characters, at most 100 characters, with at most one real
// emoji; fails_when=newlines or control characters reach other people's
// screens, an over-long line is stored, or arbitrary text is accepted as the
// emoji; why_new=status lines are new; seam=none; no_claim=rendering escapes
// (React escapes text)
test("a status line is cleaned to short plain text with an optional emoji", () => {
  const now = Date.now();
  assert.deepEqual(statusLine.cleanStatusLine({ text: "  At   lunch\n", emoji: "🍔", expiresAt: null }, now),
    { ok: true, line: { text: "At lunch", emoji: "🍔", expiresAt: null } });
  assert.deepEqual(statusLine.cleanStatusLine({ text: "Heads\u0000down", emoji: null, expiresAt: null }, now),
    { ok: true, line: { text: "Heads down", emoji: null, expiresAt: null } });
  assert.equal(statusLine.cleanStatusLine({ text: "x".repeat(101), emoji: null, expiresAt: null }, now).ok, false);
  assert.equal(statusLine.cleanStatusLine({ text: "   ", emoji: null, expiresAt: null }, now).ok, false,
    "an empty line is a clear, not a line");
  assert.equal(statusLine.cleanStatusLine({ text: "Busy", emoji: "lol", expiresAt: null }, now).ok, false,
    "the emoji slot takes an emoji, not words");
  assert.equal(statusLine.cleanStatusLine({ text: "Busy", emoji: "🍔🍕", expiresAt: null }, now).ok, false,
    "one emoji, not a row of them");
  assert.deepEqual(statusLine.cleanStatusLine({ text: "Busy", emoji: "👍🏽", expiresAt: null }, now).ok, true,
    "a skin-toned emoji is still one emoji");
});

// Value: protects=a line's expiry is in the future and within a week, so a
// stale or forged timestamp cannot pin a line forever or erase it at once;
// fails_when=the server stores a past or far-future expiry; why_new=status
// lines are new; seam=none; no_claim=the clock on the client
test("a status line's expiry is in the future and within a week", () => {
  const now = Date.now();
  const line = (expiresAt) => statusLine.cleanStatusLine({ text: "Out", emoji: null, expiresAt }, now);
  assert.equal(line(now + HOUR).ok, true);
  assert.equal(line(now - 1).ok, false, "already over");
  assert.equal(line(now + 8 * 24 * HOUR).ok, false, "beyond a week");
  assert.equal(line(Number.NaN).ok, false);
});

// Value: protects="Clear after" turns each choice into the right end time,
// with Today meaning the end of the person's own day; fails_when=Today uses
// UTC midnight (a line set in the evening west of UTC vanishes at once) or a
// duration is miscounted; why_new=status lines are new; seam=a fixed local
// clock; no_claim=daylight-saving transitions
test("clear-after choices become end times, Today ending at local midnight", () => {
  const now = new Date(2026, 10, 9, 20, 30).getTime(); // 8:30 PM local
  const byKey = Object.fromEntries(statusLine.STATUS_LINE_CLEAR_AFTER.map((c) => [c.key, c]));
  assert.equal(statusLine.clearAfterExpiry("never", now), null);
  assert.equal(statusLine.clearAfterExpiry("30m", now), now + 30 * MINUTE);
  assert.equal(statusLine.clearAfterExpiry("4h", now), now + 4 * HOUR);
  assert.equal(statusLine.clearAfterExpiry("today", now), new Date(2026, 10, 10, 0, 0).getTime());
  assert.ok(byKey.never && byKey.today, "the menu offers Don't clear and Today");
});

const schema = loadSource("src/lib/db/schema.ts");

/** Real migrations on an in-memory SQLite, and the presence actions as `actor`. */
function presenceFixture(t) {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  const db = drizzle(sqlite, { schema });
  t.after(() => sqlite.close());
  db.insert(schema.users).values([
    { id: "a", email: "a@example.com", name: "Alex" },
    { id: "b", email: "b@example.com", name: "Sam" },
    { id: "d", email: "d@example.com", name: "Dee" },
    { id: "e", email: "e@example.com", name: "Eve" },
  ]).run();
  db.insert(schema.workspaces).values([
    { id: "ws", name: "Team", slug: "team", inviteCode: "team", ownerId: "a" },
    { id: "elsewhere", name: "Elsewhere", slug: "elsewhere", inviteCode: "else", ownerId: "d" },
  ]).run();
  db.insert(schema.workspaceMembers).values([
    { workspaceId: "ws", userId: "a", role: "owner" }, { workspaceId: "ws", userId: "b" },
    { workspaceId: "elsewhere", userId: "d", role: "owner" },
  ]).run();
  let actor = "a";
  const actions = loadSource("src/actions/presence.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/auth": { getCurrentUser: async () => db.select().from(schema.users).where(eq(schema.users.id, actor)).get() },
    "@/lib/presence": presence,
    "@/lib/status-line": statusLine,
  });
  return { db, actions, as: (id) => { actor = id; } };
}
const data = (result) => { assert.equal(result.success, true, result.error); return result.data; };

// Value: protects=a status line reaches exactly the people who share a
// workspace with its author, whatever their presence, and goes away when it
// expires or is cleared; fails_when=lines leak to strangers, an expired line
// keeps showing, a clear does not stick, or an invalid line is stored;
// why_new=status lines are new; seam=real migrations in memory; no_claim=the poll cadence
test("a status line reaches everyone who shares a workspace, and nobody else", async (t) => {
  const f = presenceFixture(t);
  f.as("b");
  assert.deepEqual(data(await f.actions.setStatusLine({ text: " At lunch ", emoji: "🍔", expiresAt: null })),
    { text: "At lunch", emoji: "🍔", expiresAt: null });

  f.as("a");
  assert.deepEqual(data(await f.actions.getVisiblePresence()).lines.b, { text: "At lunch", emoji: "🍔", expiresAt: null },
    "a colleague sees it, with no presence row at all (offline people keep their line)");
  f.as("b");
  assert.deepEqual(data(await f.actions.getVisiblePresence()).lines.b, { text: "At lunch", emoji: "🍔", expiresAt: null }, "and so does its author");
  f.as("d");
  assert.equal(data(await f.actions.getVisiblePresence()).lines.b, undefined, "a stranger does not");

  f.as("b");
  assert.equal((await f.actions.setStatusLine({ text: "x".repeat(101), emoji: null, expiresAt: null })).success, false);
  f.as("a");
  assert.equal(data(await f.actions.getVisiblePresence()).lines.b.text, "At lunch", "a refused line changes nothing");

  f.db.update(schema.users).set({ statusExpiresAt: new Date(Date.now() - 1_000) }).where(eq(schema.users.id, "b")).run();
  assert.equal(data(await f.actions.getVisiblePresence()).lines.b, undefined, "an expired line is gone");

  f.as("b");
  const ends = Date.now() + 60_000;
  data(await f.actions.setStatusLine({ text: "Back at 3", emoji: null, expiresAt: ends }));
  f.as("a");
  assert.equal(data(await f.actions.getVisiblePresence()).lines.b.expiresAt, ends,
    "the end comes back too, so editing the line can keep it");
  f.as("b");
  data(await f.actions.setStatusLine(null));
  f.as("a");
  assert.equal(data(await f.actions.getVisiblePresence()).lines.b, undefined, "a cleared line is gone");
});

// Value: protects=the server learns when a chosen status ends, so push can
// tell a lapsed Do not disturb from a standing one after the tab closes;
// fails_when=the end is dropped, kept after an untimed choice, or a malformed
// one is stored; why_new=timed statuses are new; seam=real migrations;
// no_claim=the browser's own expiry timer (presence.test.mjs)
test("reportPresence stores when a chosen status ends", async (t) => {
  const f = presenceFixture(t);
  const until = Date.now() + 60 * 60_000;
  f.as("b");
  data(await f.actions.reportPresence("dnd", false, until));
  const row = () => f.db.select().from(schema.userPresence).where(eq(schema.userPresence.userId, "b")).get();
  assert.equal(row().statusUntil?.getTime(), until);
  data(await f.actions.reportPresence("online", false, null));
  assert.equal(row().statusUntil, null, "an untimed status has no end");
  assert.equal((await f.actions.reportPresence("dnd", false, "soon")).success, false);
  assert.equal(row().status, "online", "a malformed end changes nothing");
});

// Value: protects=someone in no workspace yet still sees their own line after
// the next poll; fails_when=the poll answers no lines at all for them and
// their saved line vanishes from their own bar; why_new=found by review;
// seam=real migrations
test("your own status line comes back even before you join a workspace", async (t) => {
  const f = presenceFixture(t);
  f.as("e");
  data(await f.actions.setStatusLine({ text: "New here", emoji: null, expiresAt: null }));
  assert.deepEqual(data(await f.actions.getVisiblePresence()).lines.e, { text: "New here", emoji: null, expiresAt: null });
});

// Value: protects=a line cannot be made of invisible or direction-flipping
// characters, which read as blank or reorder the text around them in a
// header; fails_when=U+202E or a zero-width space passes as a line; why_new=
// found by review; seam=none; no_claim=other scripts
test("invisible and direction-flipping characters are not a status line", () => {
  const now = Date.now();
  const clean = (text) => statusLine.cleanStatusLine({ text, emoji: null, expiresAt: null }, now);
  assert.equal(clean("\u202E").ok, false, "a right-to-left override alone is blank");
  assert.equal(clean("\u200B\u2066\u200F").ok, false);
  // Every other format character, and the blank fillers that are
  // letters to Unicode but draw nothing.
  // Marks alone draw nothing either (combining grapheme joiner,
  // Khmer inherent vowels, a lone accent).
  for (const blank of ["\u206A\u206A", "\u00AD", "\u2800", "\u115F", "\u3164", "\uFFA0", "\u200D", "\u034F", "\u17B4\u17B5", "\u0301",
    // Noncharacters and private-use code points draw nothing either.
    "\uFFFF", "\uFDD0", "\u{1FFFF}", "\uE000"]) {
    assert.equal(clean(blank).ok, false, `U+${blank.codePointAt(0).toString(16)} alone is blank`);
  }
  const flag = "Go \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}";
  assert.equal(clean(flag).line.text, flag, "a regional flag keeps its tag characters");
  assert.equal(clean("Cafe\u0301").line.text, "Cafe\u0301", "an accent on a letter is a letter");
  for (const drawn of ["🍔", "42", "…", "→", "ок", "会议中"]) {
    assert.equal(clean(drawn).ok, true, `${drawn} draws, so it is a line`);
  }
  assert.deepEqual(clean("Back\u202E soon").line.text, "Back soon", "and is taken out of a real line");
  assert.deepEqual(clean("Coding 👩‍💻").line.text, "Coding 👩‍💻", "a joined emoji keeps its joiner");
});

// Added by a coverage audit.
// Value: protects=presence and status lines reach only colleagues with active accounts in workspaces that are not
// suspended, while a closed workspace's members still see each other; fails_when=getVisiblePresence joins raw
// member rows again or treats closure like suspension; why_new=no presence test sets account or workspace state;
// seam=none; no_claim=the poll cadence; states set directly in the database
test("a deactivated colleague or a suspended workspace drops out of presence; a closed one stays", async (t) => {
  const f = presenceFixture(t);
  f.as("b");
  data(await f.actions.reportPresence("online", false, null));
  data(await f.actions.setStatusLine({ text: "Heads down", emoji: null, expiresAt: null }));
  f.as("a");
  const seen = async () => { const d = data(await f.actions.getVisiblePresence()); return [d.statuses.b ?? null, d.lines.b?.text ?? null]; };
  assert.deepEqual(await seen(), ["online", "Heads down"]);

  f.db.update(schema.users).set({ status: "deactivated", deactivatedAt: new Date() }).where(eq(schema.users.id, "b")).run();
  assert.deepEqual(await seen(), [null, null], "a deactivated colleague shows neither status nor line");
  f.db.update(schema.users).set({ status: "active", deactivatedAt: null }).where(eq(schema.users.id, "b")).run();

  f.db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, "ws")).run();
  assert.deepEqual(await seen(), ["online", "Heads down"], "closing the rooms keeps colleagues visible");

  f.db.update(schema.workspaces).set({ suspendedAt: new Date(), suspendedReason: "test" }).where(eq(schema.workspaces.id, "ws")).run();
  assert.deepEqual(await seen(), [null, null], "a suspended workspace shares nobody's presence");
});
