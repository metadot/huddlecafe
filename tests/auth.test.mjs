import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { eq } from "drizzle-orm";
import { loader } from "./support/source-loader.mjs";

const root = process.cwd();

// Exercise the source with Node's test runner, without adding a test framework.
function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const sourceModule = { exports: {} };
  const requireDependency = (name) =>
    Object.hasOwn(dependencies, name) ? dependencies[name] : require(name);
  new Function("require", "module", "exports", outputText)(
    requireDependency,
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

const schema = loadSource("src/lib/db/schema.ts");
const rateLimit = loadSource("src/lib/rate-limit.ts");

function developmentDatabase(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-auth-"));
  const previousMode = process.env.NODE_ENV;
  const previousPath = process.env.DATABASE_PATH;
  process.env.NODE_ENV = "development";
  process.env.DATABASE_PATH = path.join(directory, "test.db");

  const { db } = loadSource("src/lib/db/index.ts", { "./schema": schema });
  t.after(() => {
    db.$client.close();
    if (previousMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousMode;
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  return db;
}

function authActions(db, overrides = {}) {
  return loadSource("src/actions/auth.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/db/seed": loader({ "@/lib/db/schema": schema })("src/lib/db/seed.ts"),
    "@/lib/email": { queueMagicLinkEmail: () => {}, queueSignupRefusalEmail: () => {} },
    "@/lib/auth/session": { createSession: async () => {} },
    "next/navigation": {},
    "next/headers": { headers: async () => new Headers() },
    ...overrides,
  });
}

/** Let any address open an account, for tests about links rather than who may sign up. */
function openSignup(db) {
  db.update(schema.instanceSettings).set({ signupPolicy: "open" }).run();
}

/** The verify route over `db`, recording the accounts it starts sessions for. */
function verifyRoute(db, sessions = []) {
  return loadSource("src/app/api/auth/verify/route.ts", {
    "@/lib/db": { db },
    "@/lib/auth/session": { createSession: async (userId) => { sessions.push(userId); } },
    "next/headers": { cookies: async () => ({ set: () => {} }) },
  });
}

async function redeem(route, token) {
  const response = await route.POST({ headers: new Headers({ "content-type": "application/json" }), json: async () => ({ token }) });
  return { status: response.status, body: await response.json() };
}

test("a fresh development database supports login and every app table", (t) => {
  const db = developmentDatabase(t);
  for (const table of [
    schema.users,
    schema.sessions,
    schema.magicLinks,
    schema.workspaces,
    schema.workspaceMembers,
    schema.offices,
    schema.conversations,
    schema.messages,
  ]) {
    assert.deepEqual(db.select().from(table).all(), []);
  }

  db.insert(schema.users)
    .values({ id: "existing-user", email: "existing@example.com", name: "Existing" })
    .run();
  const { db: reopened } = loadSource("src/lib/db/index.ts", { "./schema": schema });
  try {
    assert.equal(reopened.select().from(schema.users).get().id, "existing-user");
  } finally {
    reopened.$client.close();
  }
});

test("requesting a magic link stores a usable token and queues its mail", async (t) => {
  const db = developmentDatabase(t);
  let delivered;
  const { requestMagicLink } = authActions(db, {
    "@/lib/email": {
      queueMagicLinkEmail: (email) => { delivered = email; },
    },
  });
  openSignup(db);
  const form = new FormData();
  form.set("email", "Login-Check@example.com");
  assert.equal((await requestMagicLink(form)).success, true);
  const [link] = db.select().from(schema.magicLinks).all();
  assert.equal(link.email, "login-check@example.com");
  assert.equal(link.used, false);
  assert.ok(link.expiresAt > new Date());
  assert.match(link.code, /^\d{6}$/, "six digits, for an app that cannot open the link");
  assert.equal(link.codeAttempts, 0);
  assert.deepEqual(delivered, { email: link.email, token: link.token, code: link.code });
});

// Value: protects=a fresh development checkout can sign in by email at all: its first address gets a link
// under invite only, and only the first; fails_when=the request refuses before the bootstrap redemption can
// run, or every address is let in; why_new=review found the bootstrap unreachable; seam=none;
// no_claim=production, which has no bootstrap (tests/signup.test.mjs)
test("an empty development install mails its first address a link whatever the policy", async (t) => {
  const db = developmentDatabase(t);
  const sent = [];
  const { requestMagicLink } = authActions(db, {
    "@/lib/email": { queueMagicLinkEmail: ({ email }) => { sent.push(email); }, queueSignupRefusalEmail: () => {} },
  });
  const ask = (email) => { const form = new FormData(); form.set("email", email); return requestMagicLink(form); };
  await ask("first@example.com");
  assert.deepEqual(sent, ["first@example.com"]);
  db.insert(schema.users).values({ id: "first", email: "first@example.com", name: "First" }).run();
  await ask("second@example.com");
  assert.deepEqual(sent, ["first@example.com"], "once an account exists, the policy decides");
});

test("admin login creates one reusable development account and requests sessions", async (t) => {
  const db = developmentDatabase(t);
  const sessionUsers = [];
  const { loginAsAdmin } = authActions(db, {
    "@/lib/auth/session": {
      createSession: async (userId) => { sessionUsers.push(userId); },
    },
  });
  assert.equal((await loginAsAdmin()).success, true);
  assert.equal((await loginAsAdmin()).success, true);
  const admins = db.select().from(schema.users).where(eq(schema.users.email, "admin@huddlecafe.local")).all();
  assert.equal(admins.length, 1);
  assert.equal(admins[0].email, "admin@huddlecafe.local");
  assert.deepEqual(sessionUsers, [admins[0].id, admins[0].id]);
  assert.deepEqual(db.select().from(schema.magicLinks).all(), []);
});

// Value: protects=a second browser can be a second admin in one click, as a fixed seed account and
// never an arbitrary one; fails_when=the second login signs in as the first account, creates a
// duplicate Alex on every click, or accepts an email from the client; why_new=two-person testing
// needed a trip through Mailpit; seam=createSession; no_claim=the login page wiring
test("the second development login signs in as Alex, one account however many clicks", async (t) => {
  const db = developmentDatabase(t);
  const sessionUsers = [];
  const actions = authActions(db, {
    "@/lib/auth/session": { createSession: async (userId) => { sessionUsers.push(userId); } },
  });
  assert.equal((await actions.loginAsSecondAdmin()).success, true);
  assert.equal((await actions.loginAsSecondAdmin()).success, true);
  assert.equal((await actions.loginAsAdmin()).success, true);

  const accounts = db.select().from(schema.users).all().sort((a, b) => a.email.localeCompare(b.email));
  assert.deepEqual(accounts.map((u) => [u.email, u.name]), [["admin@huddlecafe.local", "Admin"], ["alex@huddlecafe.local", "Alex"], ["sam@huddlecafe.local", "Sam"]]);
  const alex = accounts.find((u) => u.email === "alex@huddlecafe.local");
  const admin = accounts.find((u) => u.email === "admin@huddlecafe.local");
  assert.deepEqual(sessionUsers, [alex.id, alex.id, admin.id]);
  // The exported logins take no arguments, so a client cannot name another account.
  assert.equal(actions.loginAsSecondAdmin.length, 0);
  assert.equal(actions.loginAsAdmin.length, 0);
});

// Value: protects=the one-click development logins keep landing on the seeded people after the seed
// emails change (the seed keeps an existing account's old email); fails_when=the login looks the
// account up by email only, so it creates a stray Admin with no workspace; why_new=the product rename
// moved the seed emails to @huddlecafe.local while every existing dev database holds @dropin.local;
// seam=createSession; no_claim=accounts the seed did not create
test("the development logins find the seeded accounts by id when their email is older", async (t) => {
  const db = developmentDatabase(t);
  db.insert(schema.users).values([
    { id: "dev-admin", email: "admin@dropin.local", name: "Admin" },
    { id: "dev-alex", email: "alex@dropin.local", name: "Alex" },
  ]).run();
  const sessionUsers = [];
  const actions = authActions(db, {
    "@/lib/auth/session": { createSession: async (userId) => { sessionUsers.push(userId); } },
  });
  assert.equal((await actions.loginAsAdmin()).success, true);
  assert.equal((await actions.loginAsSecondAdmin()).success, true);
  assert.deepEqual(sessionUsers, ["dev-admin", "dev-alex"]);
  assert.equal(db.select().from(schema.users).all().length, 3, "only Sam is added; the existing Admin and Alex are reused");
});

// Value: protects=an Admin or Alex that the old development login created (random id, @dropin.local)
// is still the one the login signs in as; fails_when=the login knows only the seed id and the current
// email, so it makes a second, empty account; why_new=the id test covers seed-created accounts only
// (found in review); seam=createSession; no_claim=emails from before @dropin.local
test("the development logins still find accounts the old login created under the old email", async (t) => {
  const db = developmentDatabase(t);
  db.insert(schema.users).values([
    { id: "made-by-old-login", email: "admin@dropin.local", name: "Admin" },
    { id: "alex-by-old-login", email: "alex@dropin.local", name: "Alex" },
  ]).run();
  const sessionUsers = [];
  const actions = authActions(db, {
    "@/lib/auth/session": { createSession: async (userId) => { sessionUsers.push(userId); } },
  });
  assert.equal((await actions.loginAsAdmin()).success, true);
  assert.equal((await actions.loginAsSecondAdmin()).success, true);
  assert.deepEqual(sessionUsers, ["made-by-old-login", "alex-by-old-login"]);
  assert.equal(db.select().from(schema.users).all().length, 3, "only Sam is added; the legacy Admin and Alex are reused");
});

for (const mode of ["production", "test", undefined]) {
  test(`admin login refuses NODE_ENV=${mode} before accessing the database`, async (t) => {
    const previousMode = process.env.NODE_ENV;
    if (mode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = mode;
    t.after(() => {
      if (previousMode === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousMode;
    });
    const actions = authActions(undefined, {
      "@/lib/auth/session": {
        createSession: async () => { assert.fail("must not create a session"); },
      },
    });
    // Both development logins, before the (absent) database is ever touched.
    for (const login of [actions.loginAsAdmin, actions.loginAsSecondAdmin]) {
      const result = await login();
      assert.equal(result.success, false);
      assert.match(result.error, /only available in development/i);
    }
  });
}

test("auth status names the signed-in user so open tabs can detect an account switch", async () => {
  const cookieStore = (value) => ({
    deleted: false,
    get: () => (value ? { value } : undefined),
    delete() { this.deleted = true; },
  });
  const status = (store, user) => authActions(undefined, {
    "@/lib/auth/session": { getCurrentUser: async () => user, renewSession: async () => {} },
    "next/headers": { cookies: async () => store },
  }).checkAuthStatus();

  assert.deepEqual(await status(cookieStore("s1"), { id: "user-1" }), { authenticated: true, userId: "user-1" });
  assert.deepEqual(await status(cookieStore(undefined), null), { authenticated: false });
  const stale = cookieStore("expired");
  assert.deepEqual(await status(stale, null), { authenticated: false });
  assert.equal(stale.deleted, true);
});

test("concurrent verification redeems a magic link only once", async (t) => {
  const db = developmentDatabase(t);
  const sessions = [];
  const route = verifyRoute(db, sessions);
  db.insert(schema.users)
    .values({ id: "magic-user", email: "magic@example.com", name: "Magic" })
    .run();
  db.insert(schema.magicLinks)
    .values({
      id: "magic-link",
      email: "magic@example.com",
      token: "single-use-token",
      expiresAt: new Date(Date.now() + 60_000),
      used: false,
    })
    .run();

  const results = await Promise.all([
    redeem(route, "single-use-token"),
    redeem(route, "single-use-token"),
  ]);

  assert.equal(results.filter((r) => r.body.success).length, 1);
  assert.deepEqual(sessions, ["magic-user"]);
  const refused = results.find((r) => !r.body.success);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, "LINK_EXPIRED");
});

test("concurrent links for one new email create one account and both sign in", async (t) => {
  const db = developmentDatabase(t);
  openSignup(db);
  // Not the first account, which development makes an instance admin.
  db.insert(schema.users).values({ id: "first", email: "first@example.com", name: "First" }).run();
  const sessions = [];
  const route = verifyRoute(db, sessions);
  for (const [id, token] of [["link-a", "token-a"], ["link-b", "token-b"]]) {
    db.insert(schema.magicLinks)
      .values({
        id,
        email: "newcomer@example.com",
        token,
        expiresAt: new Date(Date.now() + 60_000),
        used: false,
      })
      .run();
  }

  const results = await Promise.all([
    redeem(route, "token-a"),
    redeem(route, "token-b"),
  ]);

  assert.deepEqual(results.map((r) => r.body), [{ success: true }, { success: true }]);
  assert.equal(sessions.length, 2);
  const accounts = db.select().from(schema.users).where(eq(schema.users.email, "newcomer@example.com")).all();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].signupSource, "open");
  assert.deepEqual(sessions, [accounts[0].id, accounts[0].id]);
});

// Value: protects=a sign-in link can only ever land on a page of this site; fails_when=a redirect
// with a control character between its slashes ("/" TAB "/evil.example") is stored with the link,
// or a link stored that way before the fix is still followed after sign-in; why_new=found in review;
// seam=the magic_links row and the verify route's JSON; no_claim=the verify page's router.push,
// which reads the same safeRedirectPath (tests/redirect.test.mjs)
test("a magic link never carries or returns a redirect to another site", async (t) => {
  const db = developmentDatabase(t);
  const { requestMagicLink } = authActions(db);
  openSignup(db);
  const form = new FormData();
  form.set("email", "phished@example.com");
  form.set("redirect", "/\t/evil.example/session-expired");
  assert.equal((await requestMagicLink(form)).success, true);
  assert.equal(db.select().from(schema.magicLinks).get().redirect, null, "the redirect is not stored");

  // Links stored before the check got stricter still hold the bad value.
  for (const [id, token] of [["old-route", "old-route-token"]]) {
    db.insert(schema.magicLinks).values({
      id,
      email: "phished@example.com",
      token,
      redirect: "/\t/evil.example/session-expired",
      expiresAt: new Date(Date.now() + 60_000),
      used: false,
    }).run();
  }
  const { body } = await redeem(verifyRoute(db), "old-route-token");
  assert.equal(body.success, true);
  assert.equal(body.redirect, undefined);
});

// Value: protects=nobody can flood an inbox with sign-in mail, from one address or many, and the
// answer never says whether a request was held back; fails_when=every request inserts a link and
// sends a mail, or a held-back request answers differently from a sent one (which would tell a
// caller that someone else had just asked for that address); why_new=found in review; seam=the
// injected clock, the request's X-Forwarded-For and the email stub; no_claim=mail delivery itself
test("magic links are limited per email address and per client address, with the same answer", async (t) => {
  const db = developmentDatabase(t);
  openSignup(db);
  const clock = { now: 0 };
  let forwarded = "203.0.113.7";
  const sent = [];
  const { requestMagicLink } = authActions(db, {
    "@/lib/email": { queueMagicLinkEmail: ({ email }) => { sent.push(email); } },
    "@/lib/rate-limit": {
      ...rateLimit,
      createRateLimiter: (options) => rateLimit.createRateLimiter({ ...options, now: () => clock.now }),
    },
    "next/headers": { headers: async () => new Headers({ "x-forwarded-for": forwarded }) },
  });
  const ask = (email) => {
    const form = new FormData();
    form.set("email", email);
    return requestMagicLink(form);
  };
  const answer = await ask("victim@example.com");
  assert.equal(answer.success, true);

  // Three for one address in fifteen minutes, from wherever they come.
  forwarded = "198.51.100.2";
  await ask("victim@example.com");
  forwarded = "198.51.100.3";
  await ask("Victim@Example.com");
  forwarded = "198.51.100.4";
  assert.deepEqual(await ask("victim@example.com"), answer, "the same answer when held back");
  assert.equal(sent.filter((email) => email === "victim@example.com").length, 3);

  // Ten from one client address, whichever addresses they name.
  forwarded = "192.0.2.10";
  for (let i = 0; i < 10; i += 1) await ask(`person-${i}@example.com`);
  assert.deepEqual(await ask("someone-else@example.com"), answer, "the same answer when held back");
  assert.equal(sent.includes("someone-else@example.com"), false);
  assert.equal(db.select().from(schema.magicLinks).all().length, 13, "nothing is stored for a held-back request");

  clock.now += 15 * 60 * 1000;
  await ask("victim@example.com");
  await ask("someone-else@example.com");
  assert.equal(sent.filter((email) => email === "victim@example.com").length, 4);
  assert.equal(sent.includes("someone-else@example.com"), true);
});

// Value: protects=sign-in no longer needs a site cookie while instance signup policy still governs new accounts;
// fails_when=the retired password blocks a request or its old cookie bypasses invite-only policy;
// why_new=gate removal; seam=mail/cookies/request headers; no_claim=SMTP delivery
test("magic-link requests need no gate cookie and still enforce instance signup policy", async (t) => {
  const db = developmentDatabase(t);
  openSignup(db);
  process.env.NODE_ENV = "production";
  const sent = [];
  let gateCookie;
  const { requestMagicLink } = authActions(db, {
    "@/lib/email": {
      queueMagicLinkEmail: ({ email }) => sent.push(email),
      queueSignupRefusalEmail: () => {},
    },
    "next/headers": {
      headers: async () => new Headers({ "x-forwarded-for": "203.0.113.199" }),
      cookies: async () => ({ get: name => name === "site_gate" && gateCookie ? { value: gateCookie } : undefined }),
    },
  });
  const ask = async email => {
    const form = new FormData();
    form.set("email", email);
    return requestMagicLink(form);
  };
  for (const [index, cookie] of [undefined, "forged", "passed"].entries()) {
    gateCookie = cookie;
    assert.equal((await ask(`ungated-${index}@company.io`)).success, true);
  }
  assert.equal(sent.length, 3, "all three requests are mailed without a site password");
  assert.equal(db.select().from(schema.magicLinks).all().length, 3);
  db.update(schema.instanceSettings).set({ signupPolicy: "invite_only" }).run();
  gateCookie = "passed";
  assert.equal((await ask("still-closed@company.io")).success, true, "refusal remains indistinguishable");
  assert.equal(sent.length, 3, "a retired cookie does not open sign-up");
  assert.equal(db.select().from(schema.magicLinks).all().length, 3);
});

// Value: protects=the per-address limit counts one inbox once, however its address is tagged;
// fails_when=victim+1@, victim+2@ ... each get their own allowance, so one inbox can be flooded through
// plus-addressing; why_new=found in review; seam=the injected clock and the email stub; no_claim=
// provider-specific aliases other than "+tag" (dots in Gmail local parts are not folded)
test("the per-address limit treats plus-tagged addresses as one inbox", async (t) => {
  const db = developmentDatabase(t);
  openSignup(db);
  const sent = [];
  let client = 0;
  const { requestMagicLink } = authActions(db, {
    "@/lib/email": { queueMagicLinkEmail: ({ email }) => { sent.push(email); } },
    "next/headers": { headers: async () => new Headers({ "x-forwarded-for": `198.51.100.${(client += 1)}` }) },
  });
  for (const email of ["victim+a1@example.com", "victim+a2@example.com", "Victim+A3@Example.com", "victim@example.com", "victim+a4@example.com"]) {
    const form = new FormData();
    form.set("email", email);
    assert.equal((await requestMagicLink(form)).success, true, email);
  }
  assert.deepEqual(sent, ["victim+a1@example.com", "victim+a2@example.com", "victim+a3@example.com"],
    "three for the inbox, each mailed to the address as typed");
});

// Value: protects=a deactivated account is signed out everywhere at once, because every caller gets
// its user from getCurrentSession; fails_when=the session lookup ignores users.status; why_new=account
// status is new; seam=none; no_claim=deleting the sessions on deactivation (a later change)
test("a deactivated account's session no longer signs anyone in", async (t) => {
  const db = developmentDatabase(t);
  db.insert(schema.users).values({ id: "u1", email: "u1@example.com", name: "Una" }).run();
  db.insert(schema.sessions).values({ id: "s1", userId: "u1", expiresAt: new Date(Date.now() + 60_000) }).run();
  const session = loadSource("src/lib/auth/session.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "next/headers": { cookies: async () => ({ get: (name) => (name === "session" ? { value: "s1" } : undefined) }) },
  });
  assert.equal((await session.getCurrentUser())?.id, "u1");
  db.update(schema.users).set({ status: "deactivated", deactivatedAt: new Date() }).where(eq(schema.users.id, "u1")).run();
  assert.equal(await session.getCurrentUser(), null);
  assert.equal(await session.getCurrentSession(), null);
});


/** A live link with a code for `email`, `minutes` old. */
function codeLink(db, { id, email = "phone@example.com", code = "123456", minutesAgo = 0, expired = false, used = false, attempts = 0 }) {
  const created = new Date(Date.now() - minutesAgo * 60_000);
  db.insert(schema.magicLinks).values({
    id, email, token: `token-${id}`, code, codeAttempts: attempts, used, createdAt: created,
    expiresAt: new Date(expired ? Date.now() - 1000 : created.getTime() + 15 * 60_000),
  }).run();
}
const linkRow = (db, id) => db.select().from(schema.magicLinks).where(eq(schema.magicLinks.id, id)).get();
const redeemModule = () => loadSource("src/lib/auth/redeem.ts", { "@/lib/db/schema": schema });

// Value: protects=an iPhone's installed app can sign in with the emailed code, the right one and only for its own
// address, from the newest email or an earlier one still live, once; fails_when=a code signs in another address, an
// expired or spent link, or twice, or the answer says whether a link was asked for; why_new=the link opens Safari,
// whose sign-in the installed app does not share; seam=a real development database; no_claim=the rate limits
test("the emailed code signs in its own address once, from any live email", (t) => {
  const db = developmentDatabase(t);
  const { redeemSignInCode } = redeemModule();
  db.insert(schema.users).values({ id: "phone-user", email: "phone@example.com", name: "Phone" }).run();
  codeLink(db, { id: "older", code: "111111", minutesAgo: 5 });
  codeLink(db, { id: "newest", code: "222222" });
  codeLink(db, { id: "elsewhere", email: "other@example.com", code: "333333" });
  codeLink(db, { id: "expired", code: "444444", expired: true });
  codeLink(db, { id: "spent", code: "555555", used: true });

  // Three wrong guesses count against both live links; the badly formed ones do not count at all.
  for (const code of ["333333", "444444", "555555", "12345", "abcdef", "1234567"]) {
    assert.deepEqual(redeemSignInCode(db, "phone@example.com", code), { ok: false, code: "CODE_INVALID" }, code);
  }
  assert.deepEqual(redeemSignInCode(db, "nobody@example.com", "222222"), { ok: false, code: "CODE_INVALID" }, "no link: the same answer");
  assert.deepEqual([linkRow(db, "older").codeAttempts, linkRow(db, "newest").codeAttempts], [3, 3]);
  const signedIn = redeemSignInCode(db, " Phone@Example.com ", "111 111");
  assert.equal(signedIn.ok, true, "the code from an earlier email, typed with a space and capitals");
  assert.equal(signedIn.userId, "phone-user");
  assert.equal(linkRow(db, "older").used, true);
  assert.equal(linkRow(db, "newest").used, false, "the newer link is still there");
  assert.deepEqual(redeemSignInCode(db, "phone@example.com", "111111"), { ok: false, code: "CODE_INVALID" }, "once");
  assert.equal(linkRow(db, "elsewhere").used, false, "another address's link is untouched");
});

// Value: protects=guessing is bounded without letting a stranger spend someone's email: each wrong code counts
// against every live link for the address, a link that has taken five loses its code (its link still works), and
// past twenty wrong codes a day the address takes no code at all, restarts or not; fails_when=wrong codes are not
// counted, are counted against another address, a spent code still signs in, the link dies with it, or the daily cap
// is missing; why_new=a six-digit code can be guessed (found in review); seam=a real development database;
// no_claim=the in-memory limits (the action's)
test("five wrong codes switch a link's code off and keep its link", (t) => {
  const db = developmentDatabase(t);
  const { redeemSignInCode, redeemMagicLink, MAX_CODE_ATTEMPTS, MAX_CODE_ATTEMPTS_PER_DAY } = redeemModule();
  db.insert(schema.users).values({ id: "phone-user", email: "phone@example.com", name: "Phone" }).run();
  codeLink(db, { id: "first", code: "123456", minutesAgo: 2 });
  codeLink(db, { id: "second", code: "654321", attempts: 3 });
  codeLink(db, { id: "theirs", email: "other@example.com", code: "999999" });
  assert.deepEqual([MAX_CODE_ATTEMPTS, MAX_CODE_ATTEMPTS_PER_DAY], [5, 20]);
  redeemSignInCode(db, "phone@example.com", "000000");
  assert.deepEqual([linkRow(db, "first").codeAttempts, linkRow(db, "second").codeAttempts, linkRow(db, "theirs").codeAttempts], [1, 4, 0]);
  redeemSignInCode(db, "phone@example.com", "000001");
  assert.deepEqual([linkRow(db, "second").code, linkRow(db, "second").used], [null, false], "its code is off, its link is not spent");
  assert.deepEqual(redeemSignInCode(db, "phone@example.com", "654321"), { ok: false, code: "CODE_INVALID" });
  assert.equal(redeemMagicLink(db, "token-second").ok, true, "the email in the inbox still signs in");
  for (const guess of ["000002", "000003", "000004"]) redeemSignInCode(db, "phone@example.com", guess);
  assert.deepEqual(redeemSignInCode(db, "phone@example.com", "123456"), { ok: false, code: "CODE_INVALID" }, "off before the right code came");
  assert.equal(linkRow(db, "theirs").used, false);

  // Seven wrong guesses (the two spent codes typed again count too), each one row however many links it was checked against.
  assert.equal(db.select().from(schema.signInCodeFailures).all().length, 7);
});

// Value: protects=past twenty wrong codes a day an inbox takes no code at all, counted from the database (a restart
// or fresh links do not reset it), the same for an address that was never sent a link (so the answer does not say
// which addresses can sign in), shared by +tags, gone after a day; fails_when=the cap is missing, counts only addresses
// with links, resets with new links, or never ends; why_new=found in review (a code can be guessed; the first cap told
// accepted addresses apart); seam=a real development database
test("twenty wrong codes a day lock an inbox, whether or not it was sent a link", (t) => {
  const db = developmentDatabase(t);
  const { redeemSignInCode } = redeemModule();
  db.insert(schema.users).values({ id: "phone-user", email: "phone@example.com", name: "Phone" }).run();
  const DAY = 24 * 60 * 60 * 1000;
  const start = new Date();
  const guess = (email, code, at = start) => redeemSignInCode(db, email, code, at);
  for (let i = 0; i < 19; i++) assert.deepEqual(guess(i % 2 ? "phone+tag@example.com" : "phone@example.com", "000000"), { ok: false, code: "CODE_INVALID" });
  for (let i = 0; i < 20; i++) guess("nobody@example.com", "000000");
  codeLink(db, { id: "fresh", code: "111111" });
  assert.equal(guess("phone@example.com", "111111").ok, true, "nineteen wrong, then right: in");
  codeLink(db, { id: "fresher", code: "222222" });
  guess("phone@example.com", "000000");
  assert.deepEqual(guess("phone@example.com", "222222"), { ok: false, code: "CODE_LOCKED" }, "twenty: even the right code is not checked");
  assert.deepEqual(guess("nobody@example.com", "000000"), { ok: false, code: "CODE_LOCKED" }, "an address never sent a link answers the same");
  assert.equal(linkRow(db, "fresher").used, false, "the link in the inbox still works");
  assert.equal(guess("phone@example.com", "222222", new Date(start.getTime() + DAY + 1000)).ok, false, "a day on, the link itself has expired");
  codeLink(db, { id: "tomorrow", code: "333333" });
  db.update(schema.magicLinks).set({ createdAt: new Date(start.getTime() + DAY), expiresAt: new Date(start.getTime() + DAY + 600_000) }).where(eq(schema.magicLinks.id, "tomorrow")).run();
  assert.equal(guess("phone@example.com", "333333", new Date(start.getTime() + DAY + 1000)).ok, true, "a day on, the inbox takes codes again");
  assert.equal(db.select().from(schema.signInCodeFailures).all().length, 1, "a day's rows are cleared as new ones come: only the late wrong guess is left");
});

// Value: protects=a code follows the same rules as its link: a deactivated account and a closed install refuse it;
// fails_when=code sign-in skips the checks links make; why_new=found in review (untested); seam=a real database
test("a code refuses a deactivated account and an address the install does not take", (t) => {
  const db = developmentDatabase(t);
  const { redeemSignInCode } = redeemModule();
  db.insert(schema.users).values([
    { id: "first-user", email: "first@example.com", name: "First" },
    { id: "gone", email: "gone@example.com", name: "Gone", status: "deactivated" },
  ]).run();
  db.update(schema.instanceSettings).set({ signupPolicy: "invite_only" }).run();
  codeLink(db, { id: "gone-link", email: "gone@example.com", code: "123456" });
  codeLink(db, { id: "new-link", email: "stranger@example.com", code: "123456" });
  assert.deepEqual(redeemSignInCode(db, "gone@example.com", "123456"), { ok: false, code: "ACCOUNT_DEACTIVATED" });
  assert.deepEqual(redeemSignInCode(db, "stranger@example.com", "123456"), { ok: false, code: "SIGNUP_CLOSED" });
  assert.equal(db.select().from(schema.users).where(eq(schema.users.email, "stranger@example.com")).get(), undefined);
});

/** The code action over `db`, with its own limiters and one client address. */
function codeActions(db, sessions, ip = "203.0.113.9") {
  return authActions(db, {
    "@/lib/auth/session": { createSession: async (id) => { sessions.push(id); } },
    "@/lib/auth/redeem": redeemModule(),
    "@/lib/invite-landing": { inviteLanding: () => "/workspace/joined" },
    "next/headers": { headers: async () => new Headers({ "x-forwarded-for": ip }) },
  });
}
const codeForm = (email, code) => { const form = new FormData(); form.set("email", email); form.set("code", code); return form; };

// Value: protects=the sign-in screen's code starts a session and lands where the link would, refusals read in plain
// words, and tries are limited per inbox; fails_when=a right code makes no session, a wrong one does, or tries are
// unlimited; why_new=the code box on the sign-in screen; seam=a real database, stub session and headers;
// no_claim=the screen itself
test("signing in with a code starts a session, and tries are limited per inbox", async (t) => {
  const db = developmentDatabase(t);
  const sessions = [];
  const { signInWithCode } = codeActions(db, sessions);
  db.insert(schema.users).values({ id: "phone-user", email: "phone@example.com", name: "Phone" }).run();
  codeLink(db, { id: "live", code: "246810" });
  db.update(schema.magicLinks).set({ redirect: "/workspace/team" }).run();

  assert.deepEqual(await signInWithCode(codeForm("phone@example.com", "12")), { success: false, error: "Type the six digits from the email." });
  const wrong = await signInWithCode(codeForm("phone@example.com", "000000"));
  assert.equal(wrong.success, false);
  assert.match(wrong.error, /did not work/);
  assert.deepEqual(sessions, []);
  assert.deepEqual(await signInWithCode(codeForm("phone@example.com", "246810")), { success: true, redirect: "/workspace/team" });
  assert.deepEqual(sessions, ["phone-user"]);

  const limited = codeActions(db, [], "198.51.100.1");
  const answers = [];
  for (let i = 0; i < 12; i++) answers.push((await limited.signInWithCode(codeForm("victim@example.com", "000000"))).error);
  assert.equal(answers.filter((error) => /Too many tries/.test(error)).length, 2, "ten per inbox in fifteen minutes");

  const spray = codeActions(db, [], "198.51.100.77");
  const sprayed = [];
  for (let i = 0; i < 22; i++) sprayed.push((await spray.signInWithCode(codeForm(`target${i}@example.com`, "000000"))).error);
  assert.equal(sprayed.filter((error) => /Too many tries/.test(error)).length, 2, "twenty per device, across addresses");
});

// Value: protects=someone who keeps opening the app stays signed in: a live session is renewed (at most daily) and its
// cookie moved with it, an expired or unknown one never is; fails_when=renewal is lost, runs on every call, or brings
// back an expired session; why_new=phones were signed out after 30 days; seam=a real database and a stub cookie
// store; no_claim=browsers' own cookie limits
test("opening the app renews a live session, at most once a day, never an expired one", async (t) => {
  const db = developmentDatabase(t);
  let cookie = null;
  const store = (id) => ({ get: () => (id ? { value: id } : undefined), set: (name, value, options) => { cookie = { name, value, expires: options.expires }; } });
  let current = null;
  const session = loadSource("src/lib/auth/session.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "next/headers": { cookies: async () => store(current) },
  });
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  db.insert(schema.users).values([
    { id: "u", email: "u@example.com", name: "U" },
    { id: "off", email: "off@example.com", name: "Off", status: "deactivated" },
  ]).run();
  db.insert(schema.sessions).values([
    { id: "old", userId: "u", expiresAt: new Date(now + 10 * DAY) },
    { id: "fresh", userId: "u", expiresAt: new Date(now + 400 * DAY - 60_000) },
    { id: "gone", userId: "u", expiresAt: new Date(now - 1000) },
    { id: "deactivated", userId: "off", expiresAt: new Date(now + 10 * DAY) },
  ]).run();
  const expiry = (id) => db.select().from(schema.sessions).where(eq(schema.sessions.id, id)).get().expiresAt.getTime();

  current = "old";
  await session.renewSession(now);
  assert.ok(Math.abs(expiry("old") - (now + 400 * DAY)) < 1000, "400 days from now");
  // The database keeps whole seconds.
  assert.deepEqual([cookie.name, cookie.value, Math.abs(cookie.expires.getTime() - expiry("old")) < 1000], ["session", "old", true]);
  for (const id of ["fresh", "gone", "deactivated", "unknown"]) {
    cookie = null;
    current = id;
    const before = id === "unknown" ? null : expiry(id);
    await session.renewSession(now);
    assert.equal(cookie, null, `${id}: no cookie`);
    if (before !== null) assert.equal(expiry(id), before, `${id}: unchanged`);
  }
  // Sessions last until sign-out: a new one is also 400 days.
  current = null;
  await session.createSession("u");
  assert.ok(Math.abs(cookie.expires.getTime() - (Date.now() + 400 * DAY)) < 5000);
});

test("checking who is signed in renews the session, and a failed renewal still answers", async () => {
  let renewals = 0;
  const status = (renew) => authActions(undefined, {
    "@/lib/auth/session": { getCurrentUser: async () => ({ id: "u" }), renewSession: renew },
    "next/headers": { cookies: async () => ({ get: () => ({ value: "s" }), delete() {} }) },
  }).checkAuthStatus();
  assert.deepEqual(await status(async () => { renewals++; }), { authenticated: true, userId: "u" });
  assert.equal(renewals, 1);
  const errors = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await status(async () => { throw new Error("locked"); }), { authenticated: true, userId: "u" });
  } finally {
    console.error = errors;
  }
});
