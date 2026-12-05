import { test } from "node:test";
import assert from "node:assert/strict";
import { daysAgoLabel, mergeChatPeople } from "../src/lib/chat-recency.ts";

const NOW = new Date("2026-11-03T15:00:00");
const daysAgo = (n, hour = 10) => new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - n, hour);

const sam = { id: "b", name: "Sam", email: "sam@example.com", avatarUrl: null };
const dana = { id: "c", name: "Dana", email: "dana@example.com", avatarUrl: null };
const alex = { id: "d", name: "Alex", email: "alex@example.com", avatarUrl: null };

test("daysAgoLabel says Today, 1 day ago, N days ago, and nothing for never", () => {
  assert.equal(daysAgoLabel(daysAgo(0, 9), NOW), "Today");
  assert.equal(daysAgoLabel(daysAgo(0, 23), NOW), "Today");
  assert.equal(daysAgoLabel(daysAgo(1), NOW), "1 day ago");
  assert.equal(daysAgoLabel(daysAgo(2), NOW), "2 days ago");
  assert.equal(daysAgoLabel(daysAgo(30), NOW), "30 days ago");
  assert.equal(daysAgoLabel(null, NOW), null);
  assert.equal(daysAgoLabel(undefined, NOW), null);
  // Clock skew must not produce a negative count.
  assert.equal(daysAgoLabel(daysAgo(-1), NOW), "Today");
  // Serialized dates cross the server-action boundary as strings.
  assert.equal(daysAgoLabel(daysAgo(3).toISOString(), NOW), "3 days ago");
  assert.equal(daysAgoLabel("not a date", NOW), null);
});

test("mergeChatPeople puts recent chats first inside the user list", () => {
  const rows = mergeChatPeople([sam, dana, alex], [
    { id: "c2", otherParticipant: dana, lastMessageAt: daysAgo(5), unreadCount: 0 },
    { id: "c1", otherParticipant: sam, lastMessageAt: daysAgo(1), unreadCount: 3 },
  ]);
  assert.deepEqual(rows.map((r) => r.person.id), ["b", "c", "d"], "most recent first, never-chatted last");
  assert.equal(rows[0].conversationId, "c1");
  assert.equal(rows[0].unreadCount, 3);
  assert.equal(rows[2].conversationId, null, "never chatted has no conversation");
  assert.equal(rows[2].lastMessageAt, null);
});

test("mergeChatPeople keeps a past chat whose person left the directory", () => {
  const rows = mergeChatPeople([sam], [
    { id: "c9", otherParticipant: dana, lastMessageAt: daysAgo(2), unreadCount: 1 },
  ]);
  assert.deepEqual(rows.map((r) => r.person.id), ["c", "b"]);
  assert.equal(rows[0].conversationId, "c9");
});

test("mergeChatPeople treats a thread with no messages as chatted but undated", () => {
  const rows = mergeChatPeople([sam, dana], [
    { id: "c1", otherParticipant: dana, lastMessageAt: null, unreadCount: 0 },
  ]);
  assert.deepEqual(rows.map((r) => r.person.id), ["c", "b"], "undated thread still ranks above never-chatted");
  assert.equal(daysAgoLabel(rows[0].lastMessageAt, NOW), null, "and shows nothing for it");
});
// Found in review: one row per person dropped a legacy thread whenever a scoped
// thread existed for the same person. Both stay listed, unread intact.
test("mergeChatPeople keeps a legacy and a scoped thread for the same person", () => {
  const rows = mergeChatPeople([sam, dana], [
    { id: "cScoped", workspaceId: "ws", otherParticipant: sam, lastMessageAt: daysAgo(1), unreadCount: 2 },
    { id: "cLegacy", workspaceId: null, otherParticipant: sam, lastMessageAt: daysAgo(9), unreadCount: 5 },
  ]);
  const samRows = rows.filter((r) => r.person.id === "b");
  assert.deepEqual(samRows.map((r) => r.conversationId), ["cScoped", "cLegacy"], "both threads, recent first");
  assert.deepEqual(samRows.map((r) => r.unreadCount), [2, 5], "each keeps its own unread");
  assert.equal(samRows[1].workspaceId, null, "the legacy row knows it has no workspace");
});
