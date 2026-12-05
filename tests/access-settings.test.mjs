import assert from "node:assert/strict";
import { test } from "node:test";
import { onboardingFixture } from "./support/onboarding-fixture.mjs";

test("Access reconciliation is current and read-only, with role-filtered capacity and invite state", async (t) => {
  const f = onboardingFixture(t);
  const actions = f.load()("src/actions/workspaces.ts");
  assert.equal(actions.updateAccessMode, undefined, "Public must have no exported write path");
  f.sqlite.exec("UPDATE workspaces SET member_limit=1, default_tenancy='visitor' WHERE id='ws'");
  let result = await actions.getWorkspaceInviteSettings("ws");
  assert.equal(result.data.memberLimit, 1);
  assert.equal(result.data.memberCount, 1);
  assert.equal(result.data.defaultTenancy, "visitor");
  assert.equal(result.data.inviteCode, "code");
  assert.equal((await f.load("other")("src/actions/workspaces.ts").getWorkspaceInviteSettings("ws")).success, false);
  f.sqlite.exec("UPDATE workspaces SET suspended_at=1 WHERE id='ws'");
  result = await actions.getWorkspaceInviteSettings("ws");
  assert.equal(result.success, false);
});

test("a refresh failure after an Access write never reports the committed command as refused", async (t) => {
  const f = onboardingFixture(t);
  t.mock.method(console, "error", () => {}); t.mock.method(console, "warn", () => {});
  const actions = f.load("owner", { "next/cache": { revalidatePath() { throw new Error("controlled refresh failure"); } } })("src/actions/workspaces.ts");
  const replacement = await actions.regenerateInviteCode("ws");
  assert.equal(replacement.success, true);
  assert.equal(replacement.data.inviteCode, f.sqlite.prepare("SELECT invite_code FROM workspaces WHERE id='ws'").get().invite_code);
  const tenancy = await actions.updateDefaultTenancy("ws", "visitor");
  assert.equal(tenancy.success, true);
  assert.equal(tenancy.data.defaultTenancy, "visitor");
});
