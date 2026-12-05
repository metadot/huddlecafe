import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { loader } from "./support/source-loader.mjs";

// Who may create an account: the rule (decideSignup), the facts it reads, the
// sign-in request that answers every address the same way, and the redemption
// that creates the account in one transaction.

const schema = loader({})("src/lib/db/schema.ts");
const NOW = new Date(Date.UTC(2026, 10, 16, 12, 0, 0));
const at = (ms) => new Date(NOW.getTime() + ms);

function fixture(t) {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  t.after(() => sqlite.close());
  const db = drizzle(sqlite, { schema });
  const signup = loader({ "@/lib/db/schema": schema })("src/lib/signup.ts");
  return { sqlite, db, signup };
}

const settings = (overrides = {}) => ({ signupPolicy: "invite_only", allowedDomains: [], allowedEmails: [], blockedDomains: [], ...overrides });
const facts = (overrides = {}) => ({ inviteCode: null, invite: null, counts: { today: 0, todayInDomain: 0 }, ...overrides });
const invite = (overrides = {}) => ({ workspaceId: "w1", suspended: false, closed: false, freeSeats: null, signupsPerDay: null, signupsToday: 0, ...overrides });

function addUser(db, id, email, extra = {}) {
  db.insert(schema.users).values({ id, email, name: id, createdAt: NOW, ...extra }).run();
}
function addWorkspace(db, id, extra = {}) {
  addUser(db, `${id}-owner`, `${id}-owner@corp.example.com`, { createdAt: at(-48 * 3600_000) });
  db.insert(schema.workspaces).values({ id, name: id, slug: id, inviteCode: `${id}-code`, ownerId: `${id}-owner`, ...extra }).run();
  db.insert(schema.workspaceMembers).values({ workspaceId: id, userId: `${id}-owner`, role: "owner", tenancy: "tenant" }).run();
}

// Value: protects=the order of the sign-up rules, the order the spec fixes; fails_when=a blocked domain
// gets in by invite, an INSTANCE_ADMINS address is held by a counter, an invalid invite falls back to the
// policy, or a counter lets the day overflow; why_new=decideSignup is new; seam=none; no_claim=the facts
// it is given (next test)
test("decideSignup applies its rules in order", (t) => {
  const { signup } = fixture(t);
  const env = { INSTANCE_ADMINS: "boss@corp.example.com", SIGNUP_DAILY_LIMIT: "10" };
  const decide = (s, email, f, e = env) => signup.decideSignup(settings(s), email, facts(f), e);
  const full = { counts: { today: 10, todayInDomain: 0 } };

  // 1. An INSTANCE_ADMINS address, on a blocked domain, past the day's limit.
  assert.deepEqual(decide({ blockedDomains: ["corp.example.com"] }, "Boss@Corp.example.com", full),
    { allowed: true, source: "env_admin", workspaceId: null, counted: false });
  // 2. allowed_emails beats a blocked domain; it still counts against the day.
  assert.deepEqual(decide({ allowedEmails: ["vip@bad.example"], blockedDomains: ["bad.example"] }, "vip@bad.example", {}),
    { allowed: true, source: "allowed", workspaceId: null, counted: true });
  assert.equal(decide({ allowedEmails: ["vip@bad.example"] }, "vip@bad.example", full).code, "SIGNUP_FULL_TODAY");
  // 3. A blocked domain is refused under open and with a valid invite.
  assert.deepEqual(decide({ signupPolicy: "open", blockedDomains: ["bad.example"] }, "x@bad.example", { inviteCode: "c", invite: invite() }),
    { allowed: false, reason: "blocked_domain", code: "SIGNUP_CLOSED" });
  // 4. An invite decides alone, whatever the policy.
  assert.deepEqual(decide({}, "new@else.example", { inviteCode: "c", invite: invite() }), { allowed: true, source: "invite", workspaceId: "w1", counted: false });
  assert.equal(decide({}, "new@else.example", { inviteCode: "c", invite: invite({ signupsPerDay: 5 }) }).counted, true, "a capped workspace's invite counts");
  assert.equal(decide({}, "new@else.example", { inviteCode: "c", invite: invite(), ...full }).allowed, true, "an uncapped invite skips the day's limit");
  for (const bad of [null, invite({ suspended: true }), invite({ closed: true }), invite({ signupsPerDay: 2, signupsToday: 2 })]) {
    assert.deepEqual(decide({ signupPolicy: "open" }, "new@else.example", { inviteCode: "c", invite: bad }),
      { allowed: false, reason: "invite_invalid", code: "SIGNUP_CLOSED_INVITE" }, JSON.stringify(bad));
  }
  assert.equal(decide({}, "n@e.example", { inviteCode: "c", invite: invite({ freeSeats: 0 }) }).code, "WORKSPACE_FULL");
  assert.equal(decide({}, "n@e.example", { inviteCode: "c", invite: invite({ freeSeats: 1 }) }).allowed, true);
  assert.equal(decide({}, "n@e.example", { inviteCode: "c", invite: invite({ signupsPerDay: 5 }), ...full }).code, "SIGNUP_FULL_TODAY",
    "a capped (unpaid) workspace's invite counts against the day");
  // 5. domains.
  assert.deepEqual(decide({ signupPolicy: "domains", allowedDomains: ["corp.example.com"] }, "a@corp.example.com", {}),
    { allowed: true, source: "domain", workspaceId: null, counted: true });
  assert.deepEqual(decide({ signupPolicy: "domains", allowedDomains: ["corp.example.com"] }, "a@sub.corp.example.com", {}),
    { allowed: false, reason: "domain_not_allowed", code: "SIGNUP_CLOSED" }, "no subdomains");
  // 6. open, with the day's limit and one domain's share of it (a fifth of 10 is 2).
  assert.equal(decide({ signupPolicy: "open" }, "a@corp.example.com", {}).source, "open");
  assert.deepEqual(decide({ signupPolicy: "open" }, "a@corp.example.com", full), { allowed: false, reason: "daily_limit", code: "SIGNUP_FULL_TODAY" });
  const domainFull = { counts: { today: 5, todayInDomain: 2 } };
  assert.deepEqual(decide({ signupPolicy: "open" }, "a@corp.example.com", domainFull), { allowed: false, reason: "domain_cap", code: "SIGNUP_FULL_TODAY" });
  assert.equal(decide({ signupPolicy: "open" }, "a@gmail.com", domainFull).allowed, true, "large mail providers are exempt");
  assert.equal(decide({ signupPolicy: "open", allowedDomains: ["corp.example.com"] }, "a@corp.example.com", domainFull).allowed, true, "allowed domains are exempt");
  assert.equal(decide({ signupPolicy: "open" }, "a@corp.example.com", { counts: { today: 500, todayInDomain: 500 } }, {}).allowed, true,
    "no SIGNUP_DAILY_LIMIT, no limit and no share");
  // Added by a coverage audit.
  // Value: protects=under a small SIGNUP_DAILY_LIMIT each domain still gets one account a day; fails_when=domainCap
  // loses its floor of one, so a fifth of 3 is 0 and every non-exempt domain is refused; why_new=no limit below 5 was tried; seam=none; no_claim=limits above 5
  const small = { ...env, SIGNUP_DAILY_LIMIT: "3" };
  assert.equal(decide({ signupPolicy: "open" }, "a@corp.example.com", {}, small).allowed, true, "a small limit's share is at least one");
  assert.equal(decide({ signupPolicy: "open" }, "a@corp.example.com", { counts: { today: 1, todayInDomain: 1 } }, small).reason, "domain_cap");
  // Added by a coverage audit.
  // Value: protects=the documented defaults: no daily limit and 100 refusal mails an hour when unset or empty; fails_when=a
  // default changes or an empty value reads as 0 (no refusal mail at all); why_new=only set values were tried; seam=none; no_claim=start-time validation
  for (const unset of [{}, { SIGNUP_DAILY_LIMIT: "", REFUSAL_EMAIL_HOURLY_CAP: "" }]) {
    assert.equal(signup.signupDailyLimit(unset), null, JSON.stringify(unset));
    assert.equal(signup.refusalEmailHourlyCap(unset), 100, JSON.stringify(unset));
  }
  // 7. Otherwise refused.
  assert.deepEqual(decide({}, "a@corp.example.com", {}), { allowed: false, reason: "policy", code: "SIGNUP_CLOSED" });
});

// Value: protects=the day's counters count exactly the accounts the spec names; fails_when=admins,
// accounts from before sign-up rules, yesterday's accounts or uncapped invites count, a capped invite does
// not, or a domain matches by suffix or LIKE wildcard; why_new=readSignupFacts is new; seam=none;
// no_claim=time zones other than UTC
test("today's sign-ups count only what the limits are for", (t) => {
  const { db, signup } = fixture(t);
  addWorkspace(db, "paid");
  addWorkspace(db, "trial", { inviteSignupsPerDay: 3, memberLimit: 3 });
  addUser(db, "u1", "a@corp.example.com", { signupCounted: true, signupSource: "open" });
  addUser(db, "u2", "b@corp.example.com", { signupCounted: true, signupSource: "domain" });
  addUser(db, "u3", "c@sub.corp.example.com", { signupCounted: true, signupSource: "open" });
  addUser(db, "u4", "d@corpxexample.com", { signupCounted: true, signupSource: "allowed" });
  addUser(db, "u5", "e@corp.example.com", { signupSource: "invite", signupWorkspaceId: "paid" });
  addUser(db, "u6", "f@corp.example.com", { signupCounted: true, signupSource: "invite", signupWorkspaceId: "trial" });
  addUser(db, "u7", "g@corp.example.com", { signupSource: "env_admin" });
  addUser(db, "u8", "h@corp.example.com");
  addUser(db, "u9", "i@corp.example.com", { signupSource: "open", signupCounted: true, createdAt: at(-13 * 3600_000) });
  addUser(db, "u10", "j@a_b.example", { signupCounted: true, signupSource: "open" });
  db.insert(schema.workspaceMembers).values({ workspaceId: "trial", userId: "u6", role: "user", tenancy: "tenant" }).run();

  const read = signup.readSignupFacts(db, "new@corp.example.com", null, NOW);
  assert.deepEqual(read.counts, { today: 6, todayInDomain: 3 }, "open, domain, allowed and the capped invite; three of them at corp.example.com");
  assert.equal(signup.readSignupFacts(db, "new@corp_example.com", null, NOW).counts.todayInDomain, 0, "an underscore is not a wildcard");
  assert.equal(signup.readSignupFacts(db, "new@a_b.example", null, NOW).counts.todayInDomain, 1, "a domain with an underscore matches itself");

  // Whether an account counted is fixed when it is created: deleting its workspace changes nothing,
  // either way (a capped workspace cannot hand its sign-ups back, an uncapped one cannot use up the day).
  const before = signup.readSignupFacts(db, "new@corp.example.com", null, NOW).counts.today;
  db.insert(schema.workspaces).values({ id: "gone", name: "gone", slug: "gone", inviteCode: "gone-code", ownerId: "paid-owner", inviteSignupsPerDay: 2 }).run();
  db.insert(schema.workspaces).values({ id: "loose", name: "loose", slug: "loose", inviteCode: "loose-code", ownerId: "paid-owner" }).run();
  addUser(db, "u11", "k@else.example", { signupSource: "invite", signupWorkspaceId: "gone", signupCounted: true });
  addUser(db, "u12", "l@else.example", { signupSource: "invite", signupWorkspaceId: "loose" });
  assert.equal(signup.readSignupFacts(db, "new@corp.example.com", null, NOW).counts.today, before + 1);
  db.delete(schema.workspaces).where(eq(schema.workspaces.id, "gone")).run();
  db.delete(schema.workspaces).where(eq(schema.workspaces.id, "loose")).run();
  assert.equal(db.select().from(schema.users).where(eq(schema.users.id, "u11")).get().signupWorkspaceId, null, "the account outlives its workspace");
  assert.equal(signup.readSignupFacts(db, "new@corp.example.com", null, NOW).counts.today, before + 1, "the capped one still counts, the uncapped one still does not");

  const trial = signup.readSignupFacts(db, "new@else.example", "trial-code", NOW);
  assert.deepEqual(trial.invite, { workspaceId: "trial", suspended: false, closed: false, freeSeats: 1, signupsPerDay: 3, signupsToday: 1 });
  assert.equal(signup.readSignupFacts(db, "new@else.example", "gone", NOW).invite, null);
  assert.equal(signup.readSignupFacts(db, "new@else.example", "gone", NOW).inviteCode, "gone");
  // Added by a coverage audit.
  // Value: protects=a suspended or closed workspace's invite reads as such, so decideSignup refuses it; fails_when=either flag
  // is read from the wrong column or hard-coded false; why_new=only an open workspace was read; seam=none; no_claim=which flag wins
  addWorkspace(db, "held", { suspendedAt: NOW });
  addWorkspace(db, "shut", { roomsClosedAt: NOW });
  const held = signup.readSignupFacts(db, "new@else.example", "held-code", NOW).invite;
  const shut = signup.readSignupFacts(db, "new@else.example", "shut-code", NOW).invite;
  assert.deepEqual([held.suspended, held.closed, shut.suspended, shut.closed], [true, false, false, true]);
  // Added by a coverage audit.
  // Value: protects=a crafted /join/ path (safeRedirectPath lets it through) cannot throw out of requestMagicLink, which calls
  // this outside its try; fails_when=the decode's catch is dropped; why_new=no malformed escape was tried; seam=none; no_claim=other paths
  assert.equal(signup.inviteCodeFromRedirect("/join/%E0%A4%A"), null, "a malformed escape is no invite");

  assert.equal(signup.inviteCodeFromRedirect("/join/abc123"), "abc123");
  assert.equal(signup.inviteCodeFromRedirect("/join/abc%20d?x=1"), "abc d");
  for (const other of [null, "/", "/join", "/join/", "/join/a/b", "/workspace/x"]) assert.equal(signup.inviteCodeFromRedirect(other), null, String(other));
});

function requestHarness(t, env = {}) {
  const f = fixture(t);
  const saved = {};
  for (const [name, value] of Object.entries({ INSTANCE_ADMINS: "", SIGNUP_DAILY_LIMIT: "", REFUSAL_EMAIL_HOURLY_CAP: "", ...env })) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const logs = [];
  t.mock.method(console, "warn", (line) => logs.push(String(line)));
  const auth = loader({
    "@/lib/db": { db: f.db },
    "@/lib/db/schema": schema,
    "next/headers": { cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }), headers: async () => new Headers({ "x-forwarded-for": `198.51.100.${Math.floor(Math.random() * 250)}` }) },
    "next/navigation": { redirect: () => {} },
  })("src/actions/auth.ts");
  const ask = (email, redirect) => {
    const form = new FormData();
    form.set("email", email);
    if (redirect) form.set("redirect", redirect);
    return auth.requestMagicLink(form);
  };
  const mail = () => f.db.select().from(schema.mailOutbox).all();
  return { ...f, ask, mail, logs };
}

// Value: protects=a sign-in request answers every address the same, on screen and in time, and the
// refused address learns why by email, without its address in the log; fails_when=a refusal answers
// differently or faster, stores a link, sends no mail, or logs the address; why_new=the request now
// decides sign-up; seam=none; no_claim=what the mail server does with the mail
test("a sign-in request answers alike and mails a link or the reason", async (t) => {
  const { db, ask, mail, logs } = requestHarness(t);
  addUser(db, "member", "member@corp.example.com");
  addUser(db, "gone", "gone@corp.example.com", { status: "deactivated", deactivatedAt: NOW });
  db.update(schema.instanceSettings).set({ signupContact: "help@corp.example.com" }).run();

  const started = Date.now();
  const known = await ask("Member@Corp.example.com");
  assert.ok(Date.now() - started >= 390, "every answer takes its minimum time");
  const stranger = await ask("stranger@else.example");
  const deactivated = await ask("gone@corp.example.com");
  assert.deepEqual(known, { success: true, message: "Check your email. We've sent you what to do next." });
  assert.deepEqual(stranger, known);
  assert.deepEqual(deactivated, known);

  const links = db.select().from(schema.magicLinks).all();
  assert.deepEqual(links.map((l) => l.email), ["member@corp.example.com"], "an existing account signs in under invite only");
  const sent = mail().map((m) => [m.kind, m.toAddress, m.subject]);
  assert.deepEqual(sent.map(([kind, to]) => [kind, to]), [
    ["signin", "member@corp.example.com"], ["refusal", "stranger@else.example"], ["refusal", "gone@corp.example.com"],
  ]);
  const [, closed, off] = mail();
  assert.match(closed.textBody, /only opens accounts for people it invites/);
  assert.match(closed.textBody, /Contact help@corp\.example\.com\./);
  assert.match(closed.htmlBody, /href="mailto:help@corp\.example\.com"/);
  assert.match(off.textBody, /has been deactivated/);
  assert.deepEqual(logs.filter((l) => l.startsWith("signup_refused")),
    ["signup_refused reason=policy email_domain=else.example", "signup_refused reason=deactivated email_domain=corp.example.com"]);
  assert.ok(logs.every((l) => !l.includes("stranger@") && !l.includes("gone@")), "no address in the log");
});

// Value: protects=a request from an invite link carries its code to redemption, and an invite that cannot
// admit anyone is refused at request time with the reason; fails_when=the code is dropped, or a full or
// rotated invite still mails a link; why_new=invite sign-up is new; seam=none; no_claim=the join page's own redirect
test("a request from an invite link keeps its code, or says why the invite cannot admit", async (t) => {
  const { db, ask, mail } = requestHarness(t);
  addWorkspace(db, "team");
  addWorkspace(db, "tiny", { memberLimit: 1 });

  await ask("new@else.example", "/join/team-code");
  assert.deepEqual(db.select().from(schema.magicLinks).all().map((l) => [l.email, l.inviteCode, l.redirect]),
    [["new@else.example", "team-code", "/join/team-code"]]);
  await ask("late@else.example", "/join/old-code");
  await ask("crowd@else.example", "/join/tiny-code");
  assert.deepEqual(mail().map((m) => [m.kind, m.subject]), [
    ["signin", "Sign in to Huddle Cafe"],
    ["refusal", "About your Huddle Cafe invite"],
    ["refusal", "About your Huddle Cafe invite"],
  ]);
  assert.match(mail()[1].textBody, /no longer opens an account/);
  assert.match(mail()[2].textBody, /no free seats/);
});

// Value: protects=refusal mail to typed addresses is capped per hour, and past the cap the answer is
// unchanged; fails_when=the cap is ignored or the answer changes; why_new=refusal mail is new; seam=env;
// no_claim=the cap's window across a restart (it counts outbox rows, so it survives)
test("refusal mail stops at its hourly cap and the answer does not change", async (t) => {
  const { ask, mail, logs } = requestHarness(t, { REFUSAL_EMAIL_HOURLY_CAP: "2" });
  const answers = [];
  for (const who of ["a", "b", "c", "d"]) answers.push(await ask(`${who}@else.example`));
  assert.equal(new Set(answers.map((a) => JSON.stringify(a))).size, 1);
  assert.equal(mail().length, 2);
  assert.equal(logs.filter((l) => l.startsWith("signup_refusal_mail_capped")).length, 1, "reaching the cap is logged, once an hour");
});

function redemptionHarness(t, env = {}) {
  const f = fixture(t);
  const redeem = loader({ "@/lib/db/schema": schema })("src/lib/auth/redeem.ts");
  const run = (token) => redeem.redeemMagicLink(f.db, token, NOW, { INSTANCE_ADMINS: "", ...env });
  const link = (token, email, extra = {}) => f.db.insert(schema.magicLinks)
    .values({ id: token, email, token, expiresAt: at(60_000), ...extra }).run();
  const used = (token) => f.db.select().from(schema.magicLinks).where(eq(schema.magicLinks.token, token)).get().used;
  return { ...f, run, link, used };
}

// Value: protects=an invite sign-up creates the account and its membership together, under the seat check
// of that moment, and a refusal still uses up the link; fails_when=a seat taken since the request is
// overfilled, a rotated code still admits, or a refused link can be replayed; why_new=redemption decides
// sign-up now; seam=none; no_claim=the session cookie (the route sets it after commit)
test("redeeming an invite link joins the workspace, or refuses and uses up the link", async (t) => {
  const { db, run, link, used } = redemptionHarness(t);
  addWorkspace(db, "team", { memberLimit: 2 });

  link("t1", "new@else.example", { inviteCode: "team-code", redirect: "/join/team-code" });
  const joined = run("t1");
  assert.equal(joined.ok, true);
  assert.equal(joined.created, "invite");
  assert.equal(joined.joinedWorkspaceId, "team");
  assert.equal(joined.redirect, "/join/team-code");
  const account = db.select().from(schema.users).where(eq(schema.users.id, joined.userId)).get();
  assert.equal(account.signupSource, "invite");
  assert.equal(account.signupWorkspaceId, "team");
  assert.equal(account.signupCounted, false, "an uncapped workspace's invite does not count against the day");
  assert.equal(account.instanceAdminSource, null);
  const member = db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, joined.userId)).get();
  assert.deepEqual([member.workspaceId, member.role, member.tenancy], ["team", "user", "tenant"]);
  assert.ok(db.select().from(schema.offices).where(eq(schema.offices.ownerId, joined.userId)).get(), "a tenant gets a room");

  // The second seat is gone: a link asked for when one was free is refused now.
  link("t2", "second@else.example", { inviteCode: "team-code" });
  assert.deepEqual(run("t2"), { ok: false, code: "WORKSPACE_FULL" });
  assert.equal(used("t2"), true, "a refusal still uses the link");
  assert.equal(db.select().from(schema.users).where(eq(schema.users.email, "second@else.example")).get(), undefined);
  assert.deepEqual(run("t2"), { ok: false, code: "LINK_EXPIRED" });

  link("t3", "third@else.example", { inviteCode: "rotated-code" });
  assert.deepEqual(run("t3"), { ok: false, code: "SIGNUP_CLOSED_INVITE" });

  // A link asked for before invite codes were stored with it carries its invite in its destination.
  addWorkspace(db, "open-team");
  link("legacy", "legacy@else.example", { redirect: "/join/open-team-code" });
  const legacy = run("legacy");
  assert.equal(legacy.ok, true, JSON.stringify(legacy));
  assert.equal(legacy.joinedWorkspaceId, "open-team");
});

// Value: protects=an existing account signs in whatever the policy, a deactivated one does not, the first
// development account bootstraps admin and production never does, and INSTANCE_ADMINS addresses always
// get in; fails_when=any of those flips; why_new=redemption decides sign-up now; seam=env; no_claim=granting admin later
test("redemption signs in existing accounts, bootstraps development only, and admits listed admins", async (t) => {
  const dev = redemptionHarness(t, { NODE_ENV: "development" });
  dev.link("first", "first@else.example");
  const first = dev.run("first");
  assert.equal(first.created, "bootstrap");
  assert.equal(dev.db.select().from(schema.users).get().instanceAdminSource, "bootstrap");
  dev.link("second", "second@else.example");
  assert.deepEqual(dev.run("second"), { ok: false, code: "SIGNUP_CLOSED" }, "only the first account bootstraps");

  const prod = redemptionHarness(t, { NODE_ENV: "production", INSTANCE_ADMINS: "boss@corp.example.com" });
  prod.link("p1", "first@else.example");
  assert.deepEqual(prod.run("p1"), { ok: false, code: "SIGNUP_CLOSED" }, "production has no bootstrap");
  prod.link("p2", "Boss@corp.example.com".toLowerCase());
  assert.equal(prod.run("p2").created, "env_admin");
  addUser(prod.db, "old", "old@else.example");
  prod.link("p3", "old@else.example");
  assert.deepEqual(prod.run("p3"), { ok: true, userId: "old", redirect: null, created: null, joinedWorkspaceId: null });
  addUser(prod.db, "off", "off@else.example", { status: "deactivated", deactivatedAt: NOW });
  prod.link("p4", "off@else.example");
  assert.deepEqual(prod.run("p4"), { ok: false, code: "ACCOUNT_DEACTIVATED" });
});

// Value: protects=the verify route answers refusals as problem+json with their status, code and what to
// do, and only the copy the page needs; fails_when=a refusal answers 200 or loses its code, or the full-today
// answer has no Retry-After; why_new=the route's answers are new; seam=next/headers and the session module;
// no_claim=the page's wording (it branches on these codes)
test("the verify route answers each refusal as problem+json", async (t) => {
  const { db } = redemptionHarness(t);
  const saved = { limit: process.env.SIGNUP_DAILY_LIMIT, admins: process.env.INSTANCE_ADMINS, mode: process.env.NODE_ENV };
  t.after(() => {
    for (const [name, value] of [["SIGNUP_DAILY_LIMIT", saved.limit], ["INSTANCE_ADMINS", saved.admins], ["NODE_ENV", saved.mode]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.SIGNUP_DAILY_LIMIT = "1";
  process.env.INSTANCE_ADMINS = "";
  process.env.NODE_ENV = "test";
  t.mock.method(console, "warn", () => {});
  db.update(schema.instanceSettings).set({ signupPolicy: "open", waitlistUrl: "https://wait.example.com/list", signupContact: "help@corp.example.com" }).run();
  addUser(db, "today", "today@else.example", { signupSource: "open", signupCounted: true, createdAt: new Date() });
  const route = loader({
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/auth/session": { createSession: async () => {} },
    "next/headers": { cookies: async () => ({ set: () => {} }) },
  })("src/app/api/auth/verify/route.ts");
  const post = async (token) => {
    const response = await route.POST({ headers: new Headers({ "content-type": "application/json" }), json: async () => ({ token }) });
    return { status: response.status, type: response.headers.get("content-type"), retry: response.headers.get("retry-after"), body: await response.json() };
  };

  db.insert(schema.magicLinks).values({ id: "full", email: "late@else.example", token: "full", expiresAt: new Date(Date.now() + 60_000) }).run();
  const full = await post("full");
  assert.equal(full.status, 429);
  assert.equal(full.type, "application/problem+json");
  assert.ok(Number(full.retry) > 0 && Number(full.retry) <= 86_400);
  assert.equal(full.body.code, "SIGNUP_FULL_TODAY");
  assert.equal(full.body.waitlist_url, "https://wait.example.com/list");
  assert.equal(full.body.contact, undefined);
  assert.ok(full.body.request_id);

  const expired = await post("full");
  assert.deepEqual([expired.status, expired.body.code], [400, "LINK_EXPIRED"]);
  const missing = await post(undefined);
  assert.deepEqual([missing.status, missing.body.code], [400, "LINK_EXPIRED"]);
  // A cross-site form can post text/plain; only the page's own JSON request redeems a link.
  db.insert(schema.magicLinks).values({ id: "csrf", email: "csrf@else.example", token: "csrf", expiresAt: new Date(Date.now() + 60_000) }).run();
  for (const type of ["text/plain", "application/x-www-form-urlencoded", null]) {
    const headers = new Headers(type ? { "content-type": type } : {});
    const response = await route.POST({ headers, json: async () => ({ token: "csrf" }) });
    assert.equal(response.status, 415, String(type));
  }
  assert.equal(db.select().from(schema.magicLinks).where(eq(schema.magicLinks.id, "csrf")).get().used, false, "a refused request does not use the link");

  // Added by a coverage audit.
  // Value: protects=a deactivated account and a closed sign-up answer 403 with the install's contact (the page shows it), and
  // no waitlist; fails_when=contact goes missing, leaks to other codes, or the status flips; why_new=only full-today was answered; seam=as above; no_claim=page wording
  addUser(db, "off", "off@else.example", { status: "deactivated", deactivatedAt: NOW });
  db.insert(schema.magicLinks).values({ id: "off", email: "off@else.example", token: "off", expiresAt: new Date(Date.now() + 60_000) }).run();
  db.update(schema.instanceSettings).set({ blockedDomains: '["blocked.example"]' }).run();
  db.insert(schema.magicLinks).values({ id: "shut", email: "x@blocked.example", token: "shut", expiresAt: new Date(Date.now() + 60_000) }).run();
  for (const [token, code] of [["off", "ACCOUNT_DEACTIVATED"], ["shut", "SIGNUP_CLOSED"]]) {
    const answer = await post(token);
    assert.deepEqual([answer.status, answer.type, answer.retry, answer.body.code], [403, "application/problem+json", null, code]);
    assert.equal(answer.body.contact, "help@corp.example.com", code);
    assert.equal(answer.body.waitlist_url, undefined, code);
  }

  // Added by a coverage audit.
  // Value: protects=an invite refusal answers 403 with its own code and neither the install's contact nor its waitlist (the page
  // tells the person to ask whoever sent the invite); fails_when=the contact or waitlist is attached to every refusal, or an invite
  // refusal answers another status or code; why_new=only full-today, expired, deactivated and closed were answered; seam=as above;
  // no_claim=page wording
  addWorkspace(db, "tiny", { memberLimit: 1 });
  db.insert(schema.magicLinks).values({ id: "crowd", email: "crowd@else.example", token: "crowd", inviteCode: "tiny-code", expiresAt: new Date(Date.now() + 60_000) }).run();
  db.insert(schema.magicLinks).values({ id: "stale", email: "stale@else.example", token: "stale", inviteCode: "old-code", expiresAt: new Date(Date.now() + 60_000) }).run();
  for (const [token, code] of [["crowd", "WORKSPACE_FULL"], ["stale", "SIGNUP_CLOSED_INVITE"]]) {
    const answer = await post(token);
    assert.deepEqual([answer.status, answer.type, answer.retry, answer.body.code], [403, "application/problem+json", null, code]);
    assert.equal(answer.body.contact, undefined, code);
    assert.equal(answer.body.waitlist_url, undefined, code);
  }
});

// Value: protects=an existing account joining by invite cannot pass a workspace's member limit, and a
// member opening the link again is not refused; fails_when=the join ignores member_limit, or counts the
// member themself; why_new=member limits are enforced now; seam=the session module; no_claim=the join page
test("joining by invite stops at the member limit", async (t) => {
  const { db } = fixture(t);
  addWorkspace(db, "tiny", { memberLimit: 1 });
  addUser(db, "outsider", "out@else.example");
  let current = "outsider";
  const workspacesActions = loader({
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/auth": { getCurrentUser: async () => db.select().from(schema.users).where(eq(schema.users.id, current)).get() },
    "@/lib/auth/session": { getCurrentUser: async () => db.select().from(schema.users).where(eq(schema.users.id, current)).get() },
    "next/cache": { revalidatePath: () => {} },
    "next/headers": { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() },
  })("src/actions/workspaces.ts");
  assert.deepEqual(await workspacesActions.joinWorkspaceByInvite("tiny-code"),
    { success: false, code: "WORKSPACE_FULL", error: "This workspace has no free seats. Ask whoever sent the invite to make room." });
  current = "tiny-owner";
  assert.equal((await workspacesActions.joinWorkspaceByInvite("tiny-code")).success, true, "a member is not refused");
});

// Added by a coverage audit.
// Value: protects=a full-today refusal mails the waitlist as a link, and an install's waitlist or contact that is not
// http(s) or an address never becomes a link in mail; fails_when=webLink/contactLine stop filtering or the waitlist is dropped;
// why_new=no test reached full_today mail or unsafe values; seam=none; no_claim=how mail clients render links
test("refusal mail links only a web waitlist or contact, never another scheme", async (t) => {
  const { db, ask, mail } = requestHarness(t, { SIGNUP_DAILY_LIMIT: "1" });
  addUser(db, "today", "today@else.example", { signupSource: "open", signupCounted: true, createdAt: new Date() });
  db.update(schema.instanceSettings).set({ signupPolicy: "open", waitlistUrl: "https://wait.example.com/list" }).run();
  await ask("late@else.example");
  db.update(schema.instanceSettings).set({ waitlistUrl: "javascript:alert(1)" }).run();
  await ask("later@else.example");
  db.update(schema.instanceSettings).set({ signupPolicy: "invite_only", signupContact: "javascript:alert(2)" }).run();
  await ask("stranger@else.example");
  // A web contact with an `@` in its path, as the settings page accepts it, stays a web link.
  db.update(schema.instanceSettings).set({ signupContact: "https://social.example/@admin" }).run();
  await ask("another@else.example");

  const [waitlisted, unsafeWaitlist, unsafeContact, webContact] = mail();
  assert.match(webContact.htmlBody, /href="https:\/\/social\.example\/@admin"/);
  assert.ok(!webContact.htmlBody.includes("mailto:"), webContact.htmlBody);
  assert.equal(waitlisted.subject, "About your Huddle Cafe sign-in");
  assert.match(waitlisted.textBody, /Join the waiting list: https:\/\/wait\.example\.com\/list/);
  assert.match(waitlisted.htmlBody, /href="https:\/\/wait\.example\.com\/list"/);
  assert.match(unsafeWaitlist.textBody, /Try again tomorrow\./);
  assert.match(unsafeContact.textBody, /Ask someone who already uses this install for an invite\./);
  for (const sent of [unsafeWaitlist, unsafeContact]) {
    assert.ok(!sent.htmlBody.includes("javascript:") && !sent.textBody.includes("javascript:"), sent.subject);
  }
});

// Value: protects=whether an account counts against the day is stored when it is created, and the
// install's lists match however they were written; fails_when=redemption stops storing signup_counted
// (the day never fills), or a list entry with capitals or spaces matches nothing; why_new=review found
// the count could change after creation and the lists were compared as stored; seam=none;
// no_claim=the settings page that will write the lists
test("redemption stores whether the account counts, and the lists match however they were written", (t) => {
  const { db, run, link } = redemptionHarness(t, { SIGNUP_DAILY_LIMIT: "1" });
  db.update(schema.instanceSettings).set({ signupPolicy: "open", blockedDomains: JSON.stringify(["  Bad.Example "]), allowedEmails: JSON.stringify(["VIP@Corp.example.com"]) }).run();
  link("o1", "first@else.example");
  const first = run("o1");
  assert.equal(first.created, "open");
  assert.equal(db.select().from(schema.users).where(eq(schema.users.id, first.userId)).get().signupCounted, true);
  link("o2", "second@else.example");
  assert.deepEqual(run("o2"), { ok: false, code: "SIGNUP_FULL_TODAY" }, "the stored count fills the day");

  const settings = loader({ "@/lib/db/schema": schema })("src/lib/instance-settings.ts").readInstanceSettings(db);
  assert.deepEqual(settings.blockedDomains, ["bad.example"]);
  assert.deepEqual(settings.allowedEmails, ["vip@corp.example.com"]);
  link("b1", "x@bad.example");
  assert.deepEqual(run("b1"), { ok: false, code: "SIGNUP_CLOSED" }, "a blocked domain written with capitals still blocks");
});

// Added by a coverage audit.
// Value: protects=a refusal mail with nothing to click (closed, invite, workspace full, deactivated, full today with no
// waitlist) has no button and no paste-this line, and a deactivated account is pointed at the contact only when there is one;
// fails_when=emailLayout renders its button and paste line without a link (an "undefined" href and an empty button reach the
// inbox), or the deactivated mail loses its contact or its fallback; why_new=no test read the HTML of a link-less refusal mail;
// seam=none; no_claim=how mail clients render the HTML
test("a refusal mail with nothing to click has no button and no paste line", async (t) => {
  const { db, ask, mail } = requestHarness(t, { SIGNUP_DAILY_LIMIT: "1" });
  addUser(db, "gone", "gone@corp.example.com", { status: "deactivated", deactivatedAt: NOW });
  addUser(db, "off", "off@corp.example.com", { status: "deactivated", deactivatedAt: NOW });
  addWorkspace(db, "tiny", { memberLimit: 1 });
  await ask("stranger@else.example");
  await ask("late@else.example", "/join/old-code");
  await ask("crowd@else.example", "/join/tiny-code");
  await ask("gone@corp.example.com");
  db.update(schema.instanceSettings).set({ signupContact: "https://help.example.com/ask" }).run();
  await ask("off@corp.example.com");
  db.update(schema.instanceSettings).set({ signupPolicy: "open", signupContact: null }).run();
  addUser(db, "today", "today@else.example", { signupSource: "open", signupCounted: true, createdAt: new Date() });
  await ask("tomorrow@else.example");

  const sent = mail();
  assert.equal(sent.length, 6);
  assert.ok(sent.every((m) => m.kind === "refusal"), JSON.stringify(sent.map((m) => m.kind)));
  for (const m of sent) {
    assert.ok(!m.htmlBody.includes("If the button does not work"), `${m.toAddress}: no paste line`);
    assert.ok(!m.htmlBody.includes("undefined"), `${m.toAddress}: no undefined link or label`);
  }
  for (const m of [sent[0], sent[1], sent[2], sent[3], sent[5]]) {
    assert.ok(!m.htmlBody.includes("<a "), `${m.toAddress}: nothing to click`);
  }
  const [, , , noContact, withContact, tomorrow] = sent;
  assert.match(noContact.textBody, /has been deactivated\.\n\nAsk whoever runs this install\./);
  assert.match(withContact.textBody, /Contact https:\/\/help\.example\.com\/ask\./);
  assert.match(withContact.htmlBody, /href="https:\/\/help\.example\.com\/ask"/);
  assert.match(tomorrow.textBody, /Try again tomorrow\./);
});

// Added by a coverage audit.
// Value: protects=the refusal-mail cap counts only refusal mail from the last hour, so an install that hit the cap mails
// refusals again an hour later and sign-in mail never uses the cap up; fails_when=the window is longer than an hour (or has
// none), or every outbox row counts against it; why_new=the cap was tried only with refusals sent seconds apart; seam=env;
// no_claim=the exact instant the hour ends
test("the refusal-mail cap counts only refusal mail from the last hour", async (t) => {
  const { db, ask, mail } = requestHarness(t, { REFUSAL_EMAIL_HOURLY_CAP: "1" });
  const queued = (id, kind, ago) => db.insert(schema.mailOutbox).values({
    id, kind, toAddress: `${id}@else.example`, subject: id, textBody: id, createdAt: new Date(Date.now() - ago),
  }).run();
  queued("old-refusal", "refusal", 61 * 60_000);
  queued("recent-signin", "signin", 60_000);
  queued("recent-invite", "invite", 60_000);

  await ask("stranger@else.example");
  const refusals = () => mail().filter((m) => m.kind === "refusal").map((m) => m.toAddress);
  assert.deepEqual(refusals(), ["old-refusal@else.example", "stranger@else.example"],
    "a refusal from over an hour ago and other mail leave room under the cap");
  await ask("another@else.example");
  assert.deepEqual(refusals(), ["old-refusal@else.example", "stranger@else.example"], "the refusal just sent fills the hour");
});

// Added by a coverage audit.
// Value: protects=an invite sign-up joins with its workspace's default tenancy (a visitor gets no room), and an account opened
// through a capped (unpaid) workspace's invite is stored as counting against the day; fails_when=redemption hard-codes the
// tenant tenancy or always opens a room, or stores signup_counted false for every invite; why_new=only an uncapped tenant
// workspace was redeemed into; seam=none; no_claim=a visitor's later move to tenant
test("an invite sign-up joins as its workspace's default tenancy and a capped invite counts", (t) => {
  const { db, run, link } = redemptionHarness(t, { SIGNUP_DAILY_LIMIT: "5" });
  addWorkspace(db, "lobby", { defaultTenancy: "visitor", inviteSignupsPerDay: 3 });
  link("v1", "guest@else.example", { inviteCode: "lobby-code" });
  const joined = run("v1");
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal(joined.joinedWorkspaceId, "lobby");
  const member = db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, joined.userId)).get();
  assert.deepEqual([member.role, member.tenancy], ["user", "visitor"]);
  assert.equal(db.select().from(schema.offices).where(eq(schema.offices.ownerId, joined.userId)).get(), undefined, "a visitor gets no room");
  const account = db.select().from(schema.users).where(eq(schema.users.id, joined.userId)).get();
  assert.deepEqual([account.signupSource, account.signupWorkspaceId, account.signupCounted], ["invite", "lobby", true]);
});
