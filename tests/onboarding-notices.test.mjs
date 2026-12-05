import assert from "node:assert/strict";
import { test } from "node:test";
import { onboardingFixture } from "./support/onboarding-fixture.mjs";

// Value: protects=only the current authorized person sees help/private invite data and dismisses
// their own notices; fails_when=stale grants/owners or query actors decide eligibility.
test("two personal notices dismiss independently and current ownership/grants qualify every read", async (t) => {
  const f = onboardingFixture(t);
  f.sqlite.exec("UPDATE users SET instance_admin_source='granted' WHERE id='owner'; UPDATE workspaces SET public_conversion_version=1 WHERE id='ws'");
  const load = f.load();
  const reader = load("src/lib/onboarding.ts");
  const actions = load("src/actions/onboarding.ts");
  let view = reader.readOnboarding(f.db, "owner", "ws");
  assert.equal(view.notices.length, 2);
  assert.equal(view.notices[0].kind, "instance-setup");
  assert.match(view.workspace.invitePath, /^\/join\/code$/);
  assert.equal(reader.readOnboarding(f.db, "other", "ws").workspace, null);
  const result = await Promise.all(view.notices.map(({ key }) => actions.dismissOnboardingNotice(key, "ws")));
  assert.ok(result.every(({ success }) => success));
  assert.equal(reader.readOnboarding(f.db, "owner", "ws").notices.length, 0);
  f.sqlite.exec("UPDATE users SET instance_admin_source=NULL WHERE id='owner'");
  f.sqlite.exec("UPDATE users SET instance_admin_source='granted' WHERE id='owner'");
  assert.equal(reader.readOnboarding(f.db, "owner", "ws").notices.length, 0, "regrant does not reset personal dismissal");
  assert.equal((await actions.dismissOnboardingNotice("arbitrary", "ws")).code, "NOTICE_INVALID");
  f.db.insert(f.schema.workspaceMembers).values({ workspaceId: "ws", userId: "member", role: "admin" }).run();
  f.sqlite.exec("UPDATE workspaces SET owner_id='member' WHERE id='ws'");
  view = reader.readOnboarding(f.db, "owner", "ws");
  assert.equal(view.workspace.invitePath, null);
  assert.equal(reader.readOnboarding(f.db, "member", "ws").notices[0].kind, "public-conversion");
  f.sqlite.exec("UPDATE workspaces SET suspended_at=1 WHERE id='ws'");
  assert.equal(reader.readOnboarding(f.db, "member", "ws").workspace, null);
});

test("onboarding GET is read-only, private/no-store and ignores an actor query", async (t) => {
  const f = onboardingFixture(t);
  const load = f.load("other");
  const route = load("src/app/api/viewer/onboarding/route.ts");
  const before = f.sqlite.prepare("SELECT total_changes() AS n").get().n;
  assert.ok(Number.isInteger(before));
  const response = await route.GET(new Request("http://localhost/api/viewer/onboarding?workspaceId=ws&actor=owner"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const data = await response.json();
  assert.equal(data.workspace, null);
  assert.equal(data.readerId, "other");
  assert.ok(!JSON.stringify(data).includes("code"));
  assert.equal(f.sqlite.prepare("SELECT total_changes() AS n").get().n, before);
});

test("only an active workspace admin sees deactivated-owner contact help", (t) => {
  const f = onboardingFixture(t);
  f.db.insert(f.schema.workspaceMembers).values({ workspaceId: "ws", userId: "member", role: "admin", tenancy: "tenant" }).run();
  f.sqlite.exec("UPDATE users SET status='deactivated' WHERE id='owner'");
  let contact = "Ask Operations";
  const read = f.load("member", { "@/lib/auth-metadata.mjs": { readAuthMetadata: () => ({ contact }) } })("src/lib/onboarding.ts").readOnboarding;
  let view = read(f.db, "member", "ws");
  assert.equal(view.workspace.ownerDeactivated, true);
  assert.equal(view.workspace.contact, contact);
  assert.equal(view.workspace.invitePath, null);
  assert.equal(read(f.db, "other", "ws").workspace, null);
  f.sqlite.exec("UPDATE workspace_members SET role='user' WHERE user_id='member'");
  view = read(f.db, "member", "ws");
  assert.equal(view.workspace.ownerDeactivated, false);
  assert.equal(view.workspace.contact, null);
  f.sqlite.exec("UPDATE workspace_members SET role='admin' WHERE user_id='member'");
  contact = undefined;
  assert.equal(read(f.db, "member", "ws").workspace.contact, null);
  f.sqlite.exec("UPDATE users SET status='deactivated' WHERE id='member'");
  assert.equal(read(f.db, "member", "ws").workspace, null);
});
