// Value: protects=current-link retries remain represented without extending retention;
// seam=real join transaction/coordinator/outbox; no_claim=live SMTP delivery.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { onboardingFixture } from "./support/onboarding-fixture.mjs";

test("a current-link refusal after same-day rotation refreshes one unassigned identity without extending expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-16T12:00:00Z") });
  const f = onboardingFixture(t);
  f.sqlite.exec("UPDATE workspaces SET member_limit=1 WHERE id='ws'");
  const member = f.load("member")("src/actions/workspaces.ts");
  assert.equal((await member.joinWorkspaceByInvite("code")).code, "WORKSPACE_FULL");
  const before = f.sqlite.prepare("SELECT * FROM refusal_events").get();
  const rotated = await f.load()("src/actions/workspaces.ts").regenerateInviteCode("ws");
  assert.equal(rotated.success, true);
  const code = rotated.data.inviteCode;
  t.mock.timers.setTime(+new Date("2026-11-16T13:00:00Z"));
  assert.equal((await member.joinWorkspaceByInvite(code)).code, "WORKSPACE_FULL");
  const after = f.sqlite.prepare("SELECT * FROM refusal_events").get();
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM refusal_events").get().n, 1);
  assert.equal(after.invite_fingerprint, createHash("sha256").update(code).digest("hex"));
  assert.equal(after.id, before.id);
  assert.equal(after.attempted_at, before.attempted_at);
  assert.equal(after.expires_at, before.expires_at);
  const due = new Date("2026-11-17T00:05:00Z"), load = f.load(), messages = [];
  const digest = load("src/lib/mail/refusal-digest.ts"), outbox = load("src/lib/mail/outbox.ts");
  await digest.coordinateRefusalDigests(f.db, due, () => {});
  await outbox.drainOutbox(f.db, async (mail) => { messages.push(mail); }, due, () => {}, digest.refusalDigestPolicy);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /member@example.com/);
  assert.deepEqual(f.sqlite.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a current-link retry never rewrites an assigned daily event", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-16T12:00:00Z") });
  for (const sealed of [false, true]) {
    const f = onboardingFixture(t);
    f.sqlite.exec("UPDATE workspaces SET member_limit=1 WHERE id='ws'");
    const member = f.load("member")("src/actions/workspaces.ts");
    assert.equal((await member.joinWorkspaceByInvite("code")).code, "WORKSPACE_FULL");
    f.db.insert(f.schema.digestNotifications).values({ id: "assigned", ownerId: "owner", sealedAt: sealed ? new Date() : null, nextEligibleAt: new Date(), expiresAt: new Date(Date.now() + 7 * 86400000), createdAt: new Date() }).run();
    f.sqlite.exec("UPDATE refusal_events SET notification_id='assigned',next_eligible_at=42");
    const before = f.sqlite.prepare("SELECT * FROM refusal_events").get();
    const rotated = await f.load()("src/actions/workspaces.ts").regenerateInviteCode("ws");
    assert.equal((await member.joinWorkspaceByInvite(rotated.data.inviteCode)).code, "WORKSPACE_FULL");
    assert.deepEqual(f.sqlite.prepare("SELECT * FROM refusal_events").get(), before, `sealed=${sealed}`);
    assert.equal(f.sqlite.prepare("SELECT count(*) n FROM refusal_events").get().n, 1);
  }
});
