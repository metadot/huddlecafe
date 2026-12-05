import assert from "node:assert/strict";
import { test } from "node:test";
import { onboardingFixture } from "./support/onboarding-fixture.mjs";

test("full invite entry shows only workspace and owner display name, and never collects a refusal on GET", (t) => {
  const f = onboardingFixture(t);
  const { readInviteEntry } = f.load()("src/lib/invite-entry.ts");
  f.sqlite.exec("UPDATE workspaces SET member_limit=1 WHERE id='ws'");
  const full = readInviteEntry(f.db, "member", "code");
  assert.equal(full.kind, "join"); assert.equal(full.full, true);
  assert.equal(full.workspaceName, "Team"); assert.equal(full.ownerName, "owner");
  assert.ok(!JSON.stringify(full).includes("@example.com"));
  assert.equal(full.memberCount, null);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM refusal_events").get().n, 0);
  assert.equal(readInviteEntry(f.db, "owner", "code").destination, "/workspace/team");
  assert.deepEqual(readInviteEntry(f.db, "member", "wrong"), { kind: "invalid" });
  f.sqlite.exec("UPDATE workspaces SET suspended_at=1 WHERE id='ws'");
  assert.deepEqual(readInviteEntry(f.db, "member", "code"), { kind: "invalid" });
});
