import assert from "node:assert/strict";
import { test } from "node:test";
import { onboardingFixture } from "./support/onboarding-fixture.mjs";

test("a nonmember cannot distinguish a suspended invitation from an invalid one", async (t) => {
  const f = onboardingFixture(t), actions = f.load("member")("src/actions/workspaces.ts");
  f.sqlite.exec("UPDATE workspaces SET suspended_at=1 WHERE id='ws'");
  assert.deepEqual(await actions.joinWorkspaceByInvite("code"), await actions.joinWorkspaceByInvite("invalid"));
});

// Value: protects=help does not return when the first teammate leaves; fails_when=it is
// derived from current occupancy or a replay; seam=real membership writes and actions.
test("real workspace creation enables first-team help and the first actual teammate permanently clears it", async (t) => {
  const f = onboardingFixture(t);
  const actions = f.load()("src/actions/workspaces.ts");
  const form = new FormData(); form.set("name", "Fresh Team");
  const created = await actions.createWorkspace(form);
  assert.equal(created.success, true);
  assert.equal(f.sqlite.prepare("SELECT first_team_pending FROM workspaces WHERE id=?").get(created.data.id).first_team_pending, 1);
  await actions.joinWorkspaceByInvite("code");
  assert.equal(f.sqlite.prepare("SELECT first_team_pending FROM workspaces WHERE id='ws'").get().first_team_pending, 1, "owner replay is not a teammate");
  const joined = await f.load("member")("src/actions/workspaces.ts").joinWorkspaceByInvite("code");
  assert.equal(joined.data.joined, true);
  assert.equal(joined.data.destination, "/workspace/team/office/common?entry=invite");
  assert.equal(f.sqlite.prepare("SELECT first_team_pending FROM workspaces WHERE id='ws'").get().first_team_pending, 0);
  const replay = await f.load("member")("src/actions/workspaces.ts").joinWorkspaceByInvite("code");
  assert.equal(replay.data.joined, false);
  assert.equal(replay.data.destination, "/workspace/team");
  f.sqlite.exec("UPDATE users SET status='deactivated' WHERE id='member'");
  assert.equal(f.load()("src/lib/onboarding.ts").readOnboarding(f.db,"owner","ws").workspace.firstTeamPending,false,"deactivation does not restore first-team help");
  f.sqlite.exec("DELETE FROM workspace_members WHERE workspace_id='ws' AND user_id='member'");
  assert.equal(f.sqlite.prepare("SELECT first_team_pending FROM workspaces WHERE id='ws'").get().first_team_pending, 0);
});

// Value: protects=only a real active authenticated attempt produces one durable refusal;
// fails_when=full returns by throwing, or retry collects more events; seam=join transaction.
test("full refusal commits one daily event without creating membership or an office", async (t) => {
  const f = onboardingFixture(t);
  f.sqlite.exec("UPDATE workspaces SET member_limit=1 WHERE id='ws'");
  const actions = f.load("member")("src/actions/workspaces.ts");
  for (let i = 0; i < 2; i++) assert.equal((await actions.joinWorkspaceByInvite("code")).code, "WORKSPACE_FULL");
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM refusal_events").get().n, 1);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM workspace_members WHERE user_id='member'").get().n, 0);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM offices WHERE owner_id='member'").get().n, 0);
  assert.equal((await actions.joinWorkspaceByInvite("rotated")).success, false);
  f.sqlite.exec("UPDATE users SET status='deactivated' WHERE id='other'");
  assert.equal((await f.load("other")("src/actions/workspaces.ts").joinWorkspaceByInvite("code")).success, false);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM refusal_events").get().n, 1);
});

// Value: protects=the new-account path in another browser gets the same consent landing;
// fails_when=verify discards joinedWorkspaceId or trusts pre-session authority; seam=session await.
test("magic-link invite creation chooses a fresh authorized preview after the session await", async (t) => {
  const f = onboardingFixture(t);
  f.db.insert(f.schema.magicLinks).values({ id: "link", email: "new@example.com", token: "token", inviteCode: "code", redirect: "/join/code", expiresAt: new Date(Date.now() + 60000) }).run();
  const route = f.load(null, { "@/lib/auth/session": { createSession: async () => {
    f.sqlite.exec("UPDATE workspaces SET slug='renamed' WHERE id='ws'");
  } } })("src/app/api/auth/verify/route.ts");
  const response = await route.POST({ headers: new Headers({ "content-type": "application/json" }), json: async () => ({ token: "token" }) });
  const result = await response.json();
  assert.equal(result.redirect, "/workspace/renamed/office/common?entry=invite");
  assert.equal(f.sqlite.prepare("SELECT first_team_pending FROM workspaces WHERE id='ws'").get().first_team_pending, 0);
});

test("new membership falls back to the floor when its default room is personal, foreign or absent", async (t) => {
  const f = onboardingFixture(t);
  f.sqlite.exec("UPDATE offices SET owner_id='owner' WHERE id='common'");
  const joined = await f.load("member")("src/actions/workspaces.ts").joinWorkspaceByInvite("code");
  assert.equal(joined.data.destination, "/workspace/team");
});

test("deleted, foreign and missing defaults fall back, and revoked post-session authority goes home",async t=>{
 for(const mode of ["deleted","foreign","missing","revoked"]){
  const f=onboardingFixture(t);
  await f.load("member")("src/actions/workspaces.ts").joinWorkspaceByInvite("code");
  if(mode==="deleted")f.sqlite.exec("DELETE FROM offices WHERE id='common'");
  if(mode==="missing")f.sqlite.exec("UPDATE workspaces SET default_office_id=NULL WHERE id='ws'");
  if(mode==="foreign"){
   f.db.insert(f.schema.workspaces).values({id:"elsewhere",name:"Elsewhere",slug:"elsewhere",ownerId:"other",inviteCode:"else-code"}).run();
   f.sqlite.exec("UPDATE offices SET workspace_id='elsewhere' WHERE id='common'");
  }
  if(mode==="revoked")f.sqlite.exec("DELETE FROM workspace_members WHERE workspace_id='ws' AND user_id='member'");
  const {inviteLanding}=f.load()("src/lib/invite-landing.ts");assert.equal(inviteLanding(f.db,"member","ws"),mode==="revoked"?"/":"/workspace/team",mode);
 }
});
