import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { loader } from "./support/source-loader.mjs";

// The Instance settings page (/admin): its actions over a migrated in-memory
// database with only the edges stubbed (who is signed in, LiveKit, Next's
// cache), the pure pieces it is built from, and its key interface states.

const schema = loader({})("src/lib/db/schema.ts");
const NOW = new Date(Date.UTC(2026, 10, 16, 12, 0, 0));
const at = (ms) => new Date(NOW.getTime() + ms);

/** Set environment variables for one test, put back after it. */
function withEnv(t, values) {
  const saved = {};
  for (const [name, value] of Object.entries(values)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function addUser(db, id, email, extra = {}) {
  db.insert(schema.users).values({ id, email, name: extra.name ?? id, createdAt: NOW, ...extra }).run();
}

function fixture(t, env = {}, { disconnect = async () => true } = {}) {
  withEnv(t, { INSTANCE_ADMINS: "", NODE_ENV: "test", ...env });
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  applyMigrations(sqlite, path.resolve("drizzle"));
  t.after(() => sqlite.close());
  const db = drizzle(sqlite, { schema });

  addUser(db, "boss", "boss@corp.example.com", { name: "Bea Boss", instanceAdminSource: "granted", createdAt: at(-5000) });
  addUser(db, "ann", "ann@corp.example.com", { name: "Ann", createdAt: at(-4000) });
  addUser(db, "bob", "bob@else.example", { name: "Bob", createdAt: at(-3000) });
  addUser(db, "ops", "ops@corp.example.com", { name: "Ops", createdAt: at(-2000) });
  for (const [id, owner] of [["ws1", "ann"], ["ws2", "ann"]]) {
    db.insert(schema.workspaces).values({ id, name: id === "ws1" ? "Design" : "Support", slug: id, inviteCode: `${id}-code`, ownerId: owner }).run();
    db.insert(schema.workspaceMembers).values({ workspaceId: id, userId: owner, role: "owner", tenancy: "tenant" }).run();
    db.insert(schema.workspaceMembers).values({ workspaceId: id, userId: "bob", role: "user", tenancy: "visitor" }).run();
  }

  let current = "boss";
  // A user object read before a change landed, as a request that began earlier holds it.
  let stale = null;
  const evicted = { now: [], later: [] };
  const logs = [];
  t.mock.method(console, "info", (line) => logs.push(String(line)));
  const stubs = { "@/lib/db": { db }, "@/lib/db/schema": schema };
  const settings = loader(stubs)("src/lib/instance-settings.ts");
  const actions = loader({
    ...stubs,
    "@/lib/instance-settings": settings,
    // As the session module answers: no current user for a deactivated account.
    "@/lib/auth": {
      getCurrentUser: async () => {
        if (stale) return stale;
        const user = current && db.select().from(schema.users).where(eq(schema.users.id, current)).get();
        return user && user.status === "active" ? user : null;
      },
    },
    "@/lib/livekit/eviction": {
      disconnectFromWorkspaceRooms: async (userId, workspaceId) => {
        evicted.now.push([userId, workspaceId]);
        return disconnect(userId, workspaceId);
      },
      scheduleFollowUpDisconnects: (userId, workspaceId) => evicted.later.push([userId, workspaceId]),
    },
    "next/cache": { revalidatePath: () => {} },
  })("src/actions/instance-admin.ts");

  const user = (id) => db.select().from(schema.users).where(eq(schema.users.id, id)).get();
  const row = () => db.select().from(schema.instanceSettings).get();
  const lines = () => logs.filter((line) => line.includes('"service":"instance_admin"')).map((line) => JSON.parse(line));
  return {
    db, actions, settings, user, row, logs, lines, evicted,
    signIn: (id) => { current = id; stale = null; },
    holdStale: (snapshot) => { stale = snapshot; },
  };
}

const access = (overrides = {}) => ({
  signupPolicy: "invite_only",
  allowedDomains: [],
  allowedEmails: [],
  blockedDomains: [],
  signupContact: "",
  waitlistUrl: "",
  ...overrides,
});

// Value: protects=nobody but a signed-in, active instance admin reads or changes anything through the page's actions,
// and a new action cannot be added without joining this check; fails_when=an action skips the admin check, answers a
// member, a deactivated admin, a production bootstrap account or nobody, writes before refusing, or trusts a session read
// before the caller's rights were taken away; why_new=the actions
// are new; seam=getCurrentUser and LiveKit stubbed; no_claim=the page's own 404 (a server component, checked in the browser)
test("every instance-admin action refuses anyone who is not an instance admin, and changes nothing", async (t) => {
  const f = fixture(t);
  addUser(f.db, "former", "former@corp.example.com", { instanceAdminSource: "granted", status: "deactivated", deactivatedAt: NOW });
  addUser(f.db, "seed", "seed@corp.example.com", { instanceAdminSource: "bootstrap" });
  const calls = {
    saveSignupAccess: (a) => a.saveSignupAccess(access({ signupPolicy: "open" })),
    saveWorkspaceCreation: (a) => a.saveWorkspaceCreation("everyone"),
    listAccounts: (a) => a.listAccounts({}),
    deactivateAccount: (a) => a.deactivateAccount("bob"),
    reactivateAccount: (a) => a.reactivateAccount("former"),
    grantInstanceAdmin: (a) => a.grantInstanceAdmin("ann"),
    revokeInstanceAdmin: (a) => a.revokeInstanceAdmin("boss"),
  };
  const exported = Object.entries(f.actions).filter(([, value]) => typeof value === "function").map(([name]) => name).sort();
  assert.deepEqual(Object.keys(calls).sort(), exported, "every exported action is checked here");

  const before = { settings: f.row(), users: f.db.select().from(schema.users).all() };
  // Nobody, a member, a deactivated admin (no session answers for it), and a
  // bootstrap grant outside development.
  for (const who of [null, "ann", "former", "seed"]) {
    f.signIn(who);
    for (const [name, call] of Object.entries(calls)) {
      const result = await call(f.actions);
      assert.equal(result.success, false, `${name} as ${who}`);
      assert.equal(result.code, "NOT_INSTANCE_ADMIN", `${name} as ${who}`);
      assert.equal(result.data, undefined, `${name} as ${who}`);
    }
  }
  assert.deepEqual(f.row(), before.settings);
  assert.deepEqual(f.db.select().from(schema.users).all(), before.users);
  assert.deepEqual(f.evicted, { now: [], later: [] });
  // Each refused change is still on the record, with who tried.
  const refused = f.lines();
  assert.equal(refused.length, 4 * 6, "one line per refused change; reads are not logged");
  assert.ok(refused.every((line) => line.outcome === "refused:NOT_INSTANCE_ADMIN"));
  assert.deepEqual([...new Set(refused.map((line) => line.actor_id))], [null, "ann", "seed"]);

  // An admin whose rights went after their request read the session is refused
  // inside the writing transaction.
  f.signIn("boss");
  f.holdStale(f.user("boss"));
  f.db.update(schema.users).set({ instanceAdminSource: null }).where(eq(schema.users.id, "boss")).run();
  assert.equal((await f.actions.deactivateAccount("bob")).code, "NOT_INSTANCE_ADMIN");
  assert.equal((await f.actions.saveWorkspaceCreation("everyone")).code, "NOT_INSTANCE_ADMIN");
  assert.equal((await f.actions.saveSignupAccess(access({ signupPolicy: "open" }))).code, "NOT_INSTANCE_ADMIN");
  assert.equal(f.user("bob").status, "active");
  assert.deepEqual([f.row().workspaceCreation, f.row().signupPolicy], [before.settings.workspaceCreation, before.settings.signupPolicy]);
});

// Value: protects=the sign-up form saves only what decideSignup can use, and says which field is wrong; fails_when=domains
// saves with no domain, `*.` is stored or worded differently, a domain is both allowed and blocked, an entry keeps its
// `@`, capitals or Unicode form, or a contact or waiting list that refusal mail cannot link is stored; why_new=the form is
// new; seam=getCurrentUser stubbed; no_claim=how a mail client renders the stored links
test("saving sign-up access refuses what decideSignup cannot use, and cleans what it can", async (t) => {
  const f = fixture(t);
  const before = f.row();
  const refuse = async (input, field, message) => {
    const result = await f.actions.saveSignupAccess(access(input));
    assert.equal(result.code, "INVALID_INPUT", JSON.stringify(input));
    assert.equal(typeof result.fieldErrors?.[field], "string", `${field}: ${JSON.stringify(result.fieldErrors)}`);
    if (message) assert.match(result.fieldErrors[field], message);
    return result.fieldErrors;
  };

  await refuse({ signupPolicy: "domains" }, "allowedDomains", /at least one domain/);
  assert.deepEqual(await refuse({ signupPolicy: "domains", allowedDomains: ["*.corp.example.com"] }, "allowedDomains"),
    { allowedDomains: "Subdomains don't match; list each one" });
  assert.deepEqual(await refuse({ blockedDomains: ["corp.example.com", "@*.else.example"] }, "blockedDomains"),
    { blockedDomains: "Subdomains don't match; list each one" }, "the subdomain rule wins over other problems in its list");
  await refuse({ signupPolicy: "domains", allowedDomains: ["corp.example.com"], blockedDomains: ["Corp.Example.com"] }, "blockedDomains",
    /corp\.example\.com is both allowed and blocked/);
  await refuse({ allowedDomains: ["not a domain!"] }, "allowedDomains", /isn't a domain/);
  await refuse({ allowedDomains: ["ann@corp.example.com"] }, "allowedDomains", /is an address/);
  await refuse({ allowedEmails: ["nobody"] }, "allowedEmails", /isn't an email address/);
  await refuse({ signupPolicy: "everyone" }, "signupPolicy");
  for (const contact of ["javascript:alert(1)", "ftp://files.example.com", "call us", "mailto:help@corp.example.com"]) {
    await refuse({ signupContact: contact }, "signupContact");
  }
  for (const waitlist of ["javascript:alert(1)", "help@corp.example.com", "wait.example.com", "data:text/html,hi"]) {
    await refuse({ waitlistUrl: waitlist }, "waitlistUrl", /https:\/\//);
  }
  assert.deepEqual(f.row(), before, "nothing refused was stored");

  const saved = await f.actions.saveSignupAccess(access({
    signupPolicy: "domains",
    allowedDomains: ["@Corp.Example.COM", "bücher.example", "corp.example.com", "sub.corp.example.com."],
    allowedEmails: [" VIP@Bücher.Example "],
    // A pasted list arrives as one entry.
    blockedDomains: ["spam.example, junk.example\nbad.example  @Worse.Example"],
    signupContact: " Help@Corp.example.com ",
    waitlistUrl: "https://wait.example.com/list?from=refusal",
  }));
  const value = {
    signupPolicy: "domains",
    allowedDomains: ["corp.example.com", "xn--bcher-kva.example", "sub.corp.example.com"],
    allowedEmails: ["vip@xn--bcher-kva.example"],
    blockedDomains: ["spam.example", "junk.example", "bad.example", "worse.example"],
    signupContact: "help@corp.example.com",
    waitlistUrl: "https://wait.example.com/list?from=refusal",
  };
  assert.deepEqual(saved, { success: true, data: value });
  // Stored the way src/lib/signup.ts reads it.
  const read = f.settings.readInstanceSettings(f.db);
  for (const [key, expected] of Object.entries(value)) assert.deepEqual(read[key], expected, key);
  assert.equal(f.row().allowedDomains, JSON.stringify(value.allowedDomains));

  // A web page is a valid contact too, and empty fields store nothing.
  const web = await f.actions.saveSignupAccess(access({ signupContact: "https://help.example.com/ask" }));
  assert.equal(web.data.signupContact, "https://help.example.com/ask");
  assert.equal(f.row().waitlistUrl, null);
  assert.equal(f.row().signupPolicy, "invite_only");
});

// Value: protects=a list entry is stored as typed or refused, never cut short into a different rule, and a list holds
// at most 500 entries however it was pasted; fails_when=a domain or an address with a path, query, fragment, backslash
// or percent escape saves as the part before it, or entries pasted as a few items get past 500; why_new=domainToASCII
// stops at URL delimiters, and the cap was counted before a pasted item was split; seam=getCurrentUser stubbed;
// no_claim=how fast cleaning runs (de-duplication and the conflict check use Sets, which this does not time)
test("a list entry with a URL part is refused rather than cut short, and a pasted list past 500 entries is refused", async (t) => {
  const f = fixture(t);
  const before = f.row();
  const { cleanDomain, cleanAddress } = loader({})("src/lib/instance-settings-input.ts");
  for (const entry of ["example.com/path", "example.com/", "example.com?x=1", "example.com#top", "example.com\\x", "ex%41mple.com"]) {
    assert.deepEqual(cleanDomain(entry), { ok: false, error: `${entry} isn't a domain` }, entry);
  }
  for (const entry of ["alice@example.com/typo", "alice@example.com?x", "alice@example.com#x", "alice@example.com\\x", "alice@ex%41mple.com"]) {
    assert.deepEqual(cleanAddress(entry), { ok: false, error: `${entry} isn't an email address` }, entry);
  }
  const typo = await f.actions.saveSignupAccess(access({ allowedEmails: ["alice@example.com/typo"], blockedDomains: ["spam.example/path"] }));
  assert.equal(typo.code, "INVALID_INPUT");
  assert.deepEqual(typo.fieldErrors, { allowedEmails: "alice@example.com/typo isn't an email address", blockedDomains: "spam.example/path isn't a domain" });
  const contact = await f.actions.saveSignupAccess(access({ signupContact: "help@corp.example.com/x" }));
  assert.deepEqual(contact.fieldErrors, { signupContact: "help@corp.example.com/x isn't an email address" }, "the contact is cleaned the same way");

  // 30 pasted items of 25 domains each: 750 entries in an array of 30.
  const pasted = Array.from({ length: 30 }, (_, i) => Array.from({ length: 25 }, (_, j) => `${i}-${j}.io`).join(","));
  assert.ok(pasted.every((item) => item.length <= 320), "each item passes the per-entry length");
  const long = await f.actions.saveSignupAccess(access({ blockedDomains: pasted }));
  assert.deepEqual(long.fieldErrors, { blockedDomains: "That's too long; shorten it" });
  assert.deepEqual(f.row(), before, "nothing refused was stored");
  const fits = await f.actions.saveSignupAccess(access({ blockedDomains: pasted.slice(0, 20) }));
  assert.equal(fits.success, true, "exactly 500 entries is allowed");
  assert.equal(fits.data.blockedDomains.length, 500);
});

// Value: protects=an in-app save stops /api/health reporting degraded, shows on the next page at once, and leaves exactly
// one log line naming the change; fails_when=a save leaves recreated_at set, the 10-second cache keeps the old policy,
// a missing row is not recreated, or the save logs nothing, twice, or over several lines; why_new=the app saves settings
// now; seam=getCurrentUser stubbed; no_claim=the health route's own reading (tests/health.test.mjs)
test("a save clears the recreated mark and the cache, and logs one line", async (t) => {
  const f = fixture(t);
  f.db.update(schema.instanceSettings).set({ recreatedAt: NOW }).run();
  assert.equal(f.settings.cachedInstanceSettings(f.db).signupPolicy, "invite_only", "the page cache holds the old policy");

  const saved = await f.actions.saveSignupAccess(access({ signupPolicy: "open", signupContact: "help@corp.example.com\nFAKE LINE" }));
  assert.equal(saved.code, "INVALID_INPUT", "a contact with a line break is not an address");
  f.logs.length = 0;
  assert.equal((await f.actions.saveSignupAccess(access({ signupPolicy: "open" }))).success, true);
  assert.equal(f.row().recreatedAt, null);
  assert.equal(f.settings.cachedInstanceSettings(f.db).signupPolicy, "open", "the cache was cleared");
  assert.equal(f.logs.length, 1, "one line");
  assert.ok(!f.logs[0].includes("\n"));
  const [line] = f.lines();
  assert.deepEqual(Object.keys(line), ["timestamp", "request_id", "service", "actor_id", "action", "target", "from", "to", "outcome"]);
  assert.deepEqual([line.service, line.actor_id, line.action, line.target, line.outcome],
    ["instance_admin", "boss", "save_signup_access", "instance_settings", "ok"]);
  assert.equal(line.from.signupPolicy, "invite_only");
  assert.equal(line.to.signupPolicy, "open");
  assert.ok(line.request_id.length >= 8);

  // Workspace creation is saved the same way, and a missing row is put back.
  f.db.delete(schema.instanceSettings).run();
  assert.equal((await f.actions.saveWorkspaceCreation("nobody")).code, "INVALID_INPUT");
  assert.deepEqual(await f.actions.saveWorkspaceCreation("everyone"), { success: true, data: { workspaceCreation: "everyone" } });
  assert.deepEqual([f.row().workspaceCreation, f.row().signupPolicy, f.row().recreatedAt], ["everyone", "invite_only", null]);
  const creation = f.lines().filter((entry) => entry.action === "save_workspace_creation");
  assert.deepEqual(creation.map((entry) => entry.outcome), ["invalid", "ok"]);
  assert.deepEqual(creation[1].to, { workspaceCreation: "everyone" });
});

// Value: protects=the sign-up save's log line names no address and stays one line Docker keeps whole, however long the
// lists; fails_when=an allowed address or the contact appears in from or to, the policy, the domain lists or the counts
// are dropped, or lists of 500 push the line past 16 KB; why_new=the line copied every list and the contact;
// seam=getCurrentUser stubbed; no_claim=what the log collector does with the line
test("the sign-up save's log line names no address and stays under 16 KB", async (t) => {
  const f = fixture(t);
  assert.equal((await f.actions.saveSignupAccess(access({
    signupPolicy: "domains", allowedDomains: ["corp.example.com"], allowedEmails: ["vip@else.example"], signupContact: "help@corp.example.com",
  }))).success, true);
  const small = f.lines().at(-1);
  assert.deepEqual(small.to, {
    signupPolicy: "domains", allowedDomains: ["corp.example.com"], allowedDomainCount: 1, blockedDomains: [], blockedDomainCount: 0,
    allowedEmailCount: 1, hasSignupContact: true, hasWaitlistUrl: false,
  });
  assert.deepEqual([small.from.signupPolicy, small.from.allowedEmailCount, small.from.hasSignupContact], ["invite_only", 0, false]);

  const domains = (prefix) => Array.from({ length: 500 }, (_, i) => `${prefix}${i}.${"x".repeat(40)}.example`);
  const emails = Array.from({ length: 500 }, (_, i) => `person${i}@corp.example.com`);
  const full = access({
    signupPolicy: "domains", allowedDomains: domains("a"), allowedEmails: emails, blockedDomains: domains("b"),
    signupContact: "help@corp.example.com", waitlistUrl: "https://wait.example.com/list",
  });
  assert.equal((await f.actions.saveSignupAccess(full)).success, true);
  assert.equal((await f.actions.saveSignupAccess({ ...full, allowedEmails: emails.slice(0, 3), signupContact: "" })).success, true);
  const raw = f.logs.at(-1);
  assert.ok(Buffer.byteLength(raw) < 16 * 1024, `${Buffer.byteLength(raw)} bytes`);
  assert.doesNotMatch(raw, /@/, "no address, the contact included");
  const { from, to } = JSON.parse(raw);
  assert.deepEqual([from.allowedDomainCount, from.blockedDomainCount, from.allowedEmailCount, from.hasSignupContact, from.hasWaitlistUrl], [500, 500, 500, true, true]);
  assert.deepEqual([to.allowedEmailCount, to.hasSignupContact], [3, false]);
  assert.ok(to.allowedDomains.length > 0 && to.blockedDomains.length > 0, "some domains are named");
  assert.deepEqual(to.allowedDomains, domains("a").slice(0, to.allowedDomains.length), "the first ones, in order");
});

// Value: protects=a save made from a page opened before someone else's save is refused instead of silently undoing it,
// for both forms, while a save from an up-to-date page goes through; fails_when=the loaded values are ignored, compared
// in a way that list order or case defeats, or one form's save makes the other form stale; why_new=review found two
// admins (or a make target) could quietly reopen sign-up; seam=none; no_claim=the form's reload wording (render test)
test("a save over someone else's change is refused, and a save from an up-to-date form goes through", async (t) => {
  const f = fixture(t);
  const opened = { signupPolicy: "invite_only", allowedDomains: [], allowedEmails: [], blockedDomains: [], signupContact: null, waitlistUrl: null };
  // Another admin (or `make prod-signup-policy`) closes nothing but blocks a domain after this page opened.
  f.db.update(schema.instanceSettings).set({ blockedDomains: JSON.stringify(["spam.example"]) }).run();
  const stale = await f.actions.saveSignupAccess(access({ signupPolicy: "open" }), opened);
  assert.equal(stale.code, "STALE_SETTINGS", JSON.stringify(stale));
  assert.equal(f.row().signupPolicy, "invite_only", "nothing written");
  assert.equal(JSON.parse(f.row().blockedDomains)[0], "spam.example", "the other admin's block stands");
  assert.equal(f.lines().at(-1).outcome, "refused:STALE_SETTINGS");

  // Loaded as stored (lists in any order and case) saves; a workspace-creation save then does not make it stale.
  f.db.update(schema.instanceSettings).set({ allowedEmails: JSON.stringify(["b@corp.example.com", "a@corp.example.com"]) }).run();
  const fresh = { ...opened, blockedDomains: ["spam.example"], allowedEmails: ["A@corp.example.com", "b@corp.example.com"] };
  assert.equal((await f.actions.saveWorkspaceCreation("everyone", "admins")).success, true);
  const saved = await f.actions.saveSignupAccess(access({ signupPolicy: "open", blockedDomains: ["spam.example"] }), fresh);
  assert.equal(saved.success, true, JSON.stringify(saved));
  assert.equal(f.row().signupPolicy, "open");

  // Workspace creation the same way: a choice changed since the page opened is not overwritten.
  assert.equal((await f.actions.saveWorkspaceCreation("admins", "admins")).code, "STALE_SETTINGS");
  assert.equal(f.row().workspaceCreation, "everyone");
  assert.equal((await f.actions.saveWorkspaceCreation("admins", "everyone")).success, true);
});

// Value: protects=a retried save whose first try landed but whose answer was lost says Saved instead of blaming someone
// else, for both forms, while a save over a real change is still refused; fails_when=the stale check ignores that what is
// stored is already what is being saved, or stops refusing when what is stored differs from both the page and the save;
// why_new=a lost answer made every retry say someone had changed the settings; seam=getCurrentUser stubbed;
// no_claim=how the form shows the answer (render tests)
test("a retried save that already landed succeeds, and a save over a real change is still refused", async (t) => {
  const f = fixture(t);
  const opened = { signupPolicy: "invite_only", allowedDomains: [], allowedEmails: [], blockedDomains: [], signupContact: null, waitlistUrl: null };
  const wanted = access({ signupPolicy: "open", blockedDomains: ["Spam.Example"] });
  assert.equal((await f.actions.saveSignupAccess(wanted, opened)).success, true, "the first try lands; its answer is lost");
  const retry = await f.actions.saveSignupAccess(wanted, opened);
  assert.deepEqual(retry, { success: true, data: { ...opened, signupPolicy: "open", blockedDomains: ["spam.example"] } });
  assert.equal(f.lines().at(-1).outcome, "ok");

  // Someone else then changes it: the old page's save differs from both, and is refused.
  f.db.update(schema.instanceSettings).set({ signupPolicy: "domains", allowedDomains: JSON.stringify(["corp.example.com"]) }).run();
  assert.equal((await f.actions.saveSignupAccess(wanted, opened)).code, "STALE_SETTINGS");
  assert.equal(f.row().signupPolicy, "domains");

  // Workspace creation the same way.
  assert.equal((await f.actions.saveWorkspaceCreation("everyone", "admins")).success, true);
  assert.deepEqual(await f.actions.saveWorkspaceCreation("everyone", "admins"), { success: true, data: { workspaceCreation: "everyone" } });
  // The page opened on admins and asks for admins, but stored is now everyone: differs from both.
  assert.equal((await f.actions.saveWorkspaceCreation("admins", "admins")).code, "STALE_SETTINGS");
  assert.equal(f.row().workspaceCreation, "everyone");
});

// Value: protects=deactivating ends everything the account has running: its status and time, every sign-in and push
// subscription, and its calls in every workspace now and again later; reactivating undoes the status;
// fails_when=a session or a subscription survives, another account's are touched, a workspace's call is not ended, or
// the follow-ups are not scheduled; why_new=deactivation is new; seam=LiveKit's eviction module stubbed;
// no_claim=LiveKit actually dropping the participant (tests/livekit.test.mjs covers disconnectFromWorkspaceRooms)
test("deactivating signs the account out everywhere and ends its calls; reactivating lets it back in", async (t) => {
  const f = fixture(t);
  for (const [id, userId] of [["s1", "bob"], ["s2", "bob"], ["s3", "ann"]]) {
    f.db.insert(schema.sessions).values({ id, userId, expiresAt: at(86_400_000) }).run();
    f.db.insert(schema.pushSubscriptions).values({ endpoint: `https://push.example/${id}`, userId, sessionId: id, p256dh: "k", auth: "a" }).run();
  }

  const result = await f.actions.deactivateAccount("bob");
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data.account.status, "deactivated");
  const bob = f.user("bob");
  assert.equal(bob.status, "deactivated");
  assert.ok(bob.deactivatedAt instanceof Date);
  assert.deepEqual(f.db.select().from(schema.sessions).all().map((s) => s.id), ["s3"]);
  assert.deepEqual(f.db.select().from(schema.pushSubscriptions).all().map((s) => s.userId), ["ann"]);
  assert.deepEqual(f.evicted.now.sort(), [["bob", "ws1"], ["bob", "ws2"]]);
  assert.deepEqual(f.evicted.later.sort(), [["bob", "ws1"], ["bob", "ws2"]]);
  assert.deepEqual(f.db.select().from(schema.workspaceMembers).all().filter((m) => m.userId === "bob").length, 2, "memberships stay");

  const back = await f.actions.reactivateAccount("bob");
  assert.equal(back.success, true);
  assert.deepEqual([f.user("bob").status, f.user("bob").deactivatedAt], ["active", null]);
  assert.equal(back.data.account.status, "active");

  const lines = f.lines();
  assert.deepEqual(lines.map((l) => [l.action, l.target, l.from, l.to, l.outcome]), [
    ["deactivate_account", "bob", "active", "deactivated", "ok"],
    ["reactivate_account", "bob", "deactivated", "active", "ok"],
  ]);
  assert.equal(await f.actions.deactivateAccount("nobody-here").then((r) => r.code), "ACCOUNT_NOT_FOUND");
});

// Added by a coverage audit.
// Value: protects=a deactivation stands and says so when LiveKit fails, and a second one (a retry, another tab) keeps the
// first's time but ends the calls again; fails_when=a LiveKit error fails the action or skips the follow-ups, a repeat
// rewrites deactivatedAt, or a repeat skips the disconnects a restart may have cut short; why_new=LiveKit always succeeded
// above and nothing deactivated twice; seam=none; no_claim=LiveKit's own retry
test("deactivating stands when LiveKit fails, and deactivating again keeps the time but ends the calls again", async (t) => {
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args.map(String).join(" ")));
  const f = fixture(t, {}, {
    disconnect: async (_userId, workspaceId) => {
      if (workspaceId === "ws1") throw new Error("livekit down");
      return true;
    },
  });
  const result = await f.actions.deactivateAccount("bob");
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(f.user("bob").status, "deactivated");
  assert.deepEqual(f.evicted.later.sort(), [["bob", "ws1"], ["bob", "ws2"]], "the follow-ups still run, the failed workspace included");
  assert.ok(errors.some((line) => line.includes("Failed to disconnect a deactivated account")), errors.join("\n"));

  // A retry (or a second tab): the first deactivation's time stays, and every call is ended again,
  // since a restart between the first commit and its disconnects would leave one running.
  f.db.update(schema.users).set({ deactivatedAt: NOW }).where(eq(schema.users.id, "bob")).run();
  const evictions = f.evicted.now.length;
  const again = await f.actions.deactivateAccount("bob");
  assert.equal(again.success, true);
  assert.equal(f.user("bob").deactivatedAt.getTime(), NOW.getTime(), "deactivatedAt is not rewritten");
  assert.equal(again.data.account.deactivatedAt, NOW.toISOString());
  assert.equal(f.evicted.now.length, evictions + 2, "both workspaces' calls are ended again");
  assert.deepEqual(f.lines().at(-1).from, "deactivated");
  assert.deepEqual(f.lines().at(-1).to, "deactivated");
});

// Value: protects=a sign-in redeemed while a deactivation commits never outlives it: deactivating again deletes it, and
// reactivating deletes every sign-in and push subscription the account has, so a reactivated account signs in afresh;
// fails_when=a repeat deactivation skips the sessions or the subscriptions, or reactivating keeps a session written while
// the account was deactivated; why_new=a session written after the deletes was never tried; seam=none;
// no_claim=createSession itself, which does not check the status (the reason these deletes run every time)
test("a sign-in written during a deactivation is deleted by deactivating again and by reactivating", async (t) => {
  const f = fixture(t);
  const signIn = (id, userId = "bob") => {
    f.db.insert(schema.sessions).values({ id, userId, expiresAt: at(86_400_000) }).run();
    f.db.insert(schema.pushSubscriptions).values({ endpoint: `https://push.example/${id}`, userId, sessionId: id, p256dh: "k", auth: "a" }).run();
  };
  const left = () => ({
    sessions: f.db.select().from(schema.sessions).all().map((s) => s.id).sort(),
    subscriptions: f.db.select().from(schema.pushSubscriptions).all().map((s) => s.sessionId).sort(),
  });
  signIn("ann-1", "ann");
  assert.equal((await f.actions.deactivateAccount("bob")).success, true);

  // The race: a sign-in redeemed while the deactivation committed writes its session after the deletes.
  signIn("raced-1");
  assert.equal((await f.actions.deactivateAccount("bob")).success, true);
  assert.deepEqual(left(), { sessions: ["ann-1"], subscriptions: ["ann-1"] }, "deactivating again deletes it; Ann's stay");

  signIn("raced-2");
  const back = await f.actions.reactivateAccount("bob");
  assert.equal(back.success, true, JSON.stringify(back));
  assert.equal(f.user("bob").status, "active");
  assert.deepEqual(left(), { sessions: ["ann-1"], subscriptions: ["ann-1"] }, "reactivated, Bob has no sign-in until he signs in again");
});

// Value: protects=deactivating ends calls one workspace after another, so an account in many workspaces never sends
// LiveKit every workspace's room lookups at once, a failure in one still lets the next run, and every workspace gets its
// follow-ups; fails_when=the disconnects run together again, a failure stops the rest, or a workspace's follow-ups are
// dropped; why_new=the order was never pinned; seam=none; no_claim=how long LiveKit takes for one workspace
test("deactivating disconnects one workspace at a time", async (t) => {
  t.mock.method(console, "error", () => {});
  const steps = [];
  const f = fixture(t, {}, {
    disconnect: async (_userId, workspaceId) => {
      steps.push(`start ${workspaceId}`);
      await new Promise((resolve) => setImmediate(resolve));
      steps.push(`end ${workspaceId}`);
      if (steps.length === 2) throw new Error("livekit down");
      return true;
    },
  });
  assert.equal((await f.actions.deactivateAccount("bob")).success, true);
  const order = f.evicted.now.map(([, workspaceId]) => workspaceId);
  assert.deepEqual([...order].sort(), ["ws1", "ws2"]);
  assert.deepEqual(steps, order.flatMap((w) => [`start ${w}`, `end ${w}`]), "each ends before the next starts");
  assert.deepEqual(f.evicted.later.map(([, workspaceId]) => workspaceId).sort(), ["ws1", "ws2"]);
});

// Value: protects=each account row counts the workspaces it owns and names up to three, from workspaces.ownerId, so the
// page can say what a deactivation leaves with nobody to hand it over; fails_when=ownership is read from membership rows,
// more than three names are sent, or the count stops at three; why_new=the field is new; seam=none; no_claim=handing a
// workspace over (no instance-admin transfer exists)
test("an account row counts the workspaces it owns and names up to three", async (t) => {
  const f = fixture(t);
  for (const [id, name] of [["ws3", "Atlas"], ["ws4", "Zebra"]]) {
    f.db.insert(schema.workspaces).values({ id, name, slug: id, inviteCode: `${id}-code`, ownerId: "ann" }).run();
  }
  // A stale "owner" membership row makes nobody an owner.
  f.db.update(schema.workspaceMembers).set({ role: "owner", tenancy: "tenant" }).where(eq(schema.workspaceMembers.userId, "bob")).run();
  const rows = (await f.actions.listAccounts({})).data.accounts;
  assert.deepEqual(rows.find((a) => a.id === "ann").owns, { count: 4, names: ["Atlas", "Design", "Support"] });
  assert.deepEqual(rows.find((a) => a.id === "bob").owns, { count: 0, names: [] });
  const done = await f.actions.deactivateAccount("ann");
  assert.deepEqual(done.data.account.owns, { count: 4, names: ["Atlas", "Design", "Support"] }, "the changed row keeps it");
});

// Value: protects=the page can never lock the install out: nobody deactivates themselves, an INSTANCE_ADMINS address
// is neither deactivated nor has its admin status changed, and with INSTANCE_ADMINS empty the last stored admin stays;
// fails_when=any of those checks is removed (each was removed in turn and this test went red); why_new=the protections
// are new; seam=getCurrentUser stubbed; no_claim=the buttons the page disables for them (rendering test below)
test("the protections: yourself, INSTANCE_ADMINS addresses, and the last stored admin", async (t) => {
  const f = fixture(t, { INSTANCE_ADMINS: "ops@corp.example.com" });
  const refused = async (call, code) => {
    const before = f.db.select().from(schema.users).all();
    const result = await call();
    assert.equal(result.success, false, code);
    assert.equal(result.code, code);
    assert.equal(typeof result.error, "string");
    assert.deepEqual(f.db.select().from(schema.users).all(), before, `${code}: nothing changed`);
  };

  await refused(() => f.actions.deactivateAccount("boss"), "SELF_PROTECTED");
  await refused(() => f.actions.deactivateAccount("ops"), "ADMIN_PROTECTED");
  await refused(() => f.actions.grantInstanceAdmin("ops"), "ADMIN_PROTECTED");
  await refused(() => f.actions.revokeInstanceAdmin("ops"), "ADMIN_PROTECTED");
  // An INSTANCE_ADMINS address is protected however its row is written.
  f.db.update(schema.users).set({ email: " OPS@corp.example.com" }).where(eq(schema.users.id, "ops")).run();
  await refused(() => f.actions.deactivateAccount("ops"), "ADMIN_PROTECTED");
  assert.deepEqual(f.evicted, { now: [], later: [] });
  assert.deepEqual(f.lines().map((l) => l.outcome), [
    "refused:SELF_PROTECTED", "refused:ADMIN_PROTECTED", "refused:ADMIN_PROTECTED", "refused:ADMIN_PROTECTED", "refused:ADMIN_PROTECTED",
  ]);
  // With INSTANCE_ADMINS set, the last stored admin may go: the listed address still runs the install.
  assert.equal((await f.actions.revokeInstanceAdmin("boss")).success, true);

  const dev = fixture(t, { INSTANCE_ADMINS: "", NODE_ENV: "development" });
  dev.db.update(schema.users).set({ instanceAdminSource: "bootstrap" }).where(eq(schema.users.id, "ann")).run();
  // Two stored admins (a grant, and a bootstrap that counts in development): one may lose it.
  assert.equal((await dev.actions.revokeInstanceAdmin("ann")).success, true);
  // Now boss is the last one, so not even boss may give it up.
  const last = async (call, code) => {
    const before = dev.db.select().from(schema.users).all();
    const result = await call();
    assert.equal(result.code, code);
    assert.deepEqual(dev.db.select().from(schema.users).all(), before);
  };
  await last(() => dev.actions.revokeInstanceAdmin("boss"), "LAST_ADMIN");
  await last(() => dev.actions.deactivateAccount("boss"), "SELF_PROTECTED");
  // A bootstrap grant counts only in development; in production it is not an admin to keep.
  const prod = fixture(t, { INSTANCE_ADMINS: "", NODE_ENV: "production" });
  prod.db.update(schema.users).set({ instanceAdminSource: "bootstrap" }).where(eq(schema.users.id, "ann")).run();
  const lastProd = await prod.actions.revokeInstanceAdmin("boss");
  assert.equal(lastProd.code, "LAST_ADMIN", "a production bootstrap row does not count as another admin");
});

// Value: protects=competing deactivations leave one active stored admin who can still manage the install;
// fails_when=an action trusts an earlier session after the other request deactivates its caller;
// why_new=the existing protection tests change one account at a time; seam=none;
// no_claim=multiple server processes or real LiveKit disconnection
test("two admins deactivating each other concurrently leave one active stored admin", async (t) => {
  for (const [first, second] of [["boss", "ann"], ["ann", "boss"]]) {
    await t.test(`${first} starts first`, async (t) => {
      const f = fixture(t, { NODE_ENV: "development" });
      f.db.update(schema.users).set({ instanceAdminSource: "granted" }).where(eq(schema.users.id, "ann")).run();

      // Both requests begin with active callers before either awaits its session
      // read. The writing transactions must check that authority again.
      f.signIn(first);
      const firstRequest = f.actions.deactivateAccount(second);
      f.signIn(second);
      const secondRequest = f.actions.deactivateAccount(first);
      const results = await Promise.all([firstRequest, secondRequest]);

      assert.deepEqual(results.map((result) => result.success), [true, false]);
      assert.equal(results[1].code, "NOT_INSTANCE_ADMIN");
      const remaining = f.db.select().from(schema.users).all()
        .filter((user) => user.status === "active" && user.instanceAdminSource === "granted");
      assert.deepEqual(remaining.map((user) => user.id), [first]);
      assert.equal(f.user(second).status, "deactivated");
      f.signIn(first);
      assert.equal((await f.actions.listAccounts({})).success, true, "the surviving admin still runs the install");
      f.signIn(second);
      assert.equal((await f.actions.listAccounts({})).code, "NOT_INSTANCE_ADMIN");
    });
  }
});

// Value: protects=granting makes an account an instance admin at once and revoking takes it away, shown on its row with
// why; fails_when=the grant is not stored as `granted`, the row's badge or lock is wrong, or a revoked admin can still
// use the page; why_new=nothing wrote a grant before; seam=getCurrentUser stubbed; no_claim=INSTANCE_ADMINS itself
test("granting and revoking instance admin", async (t) => {
  const f = fixture(t, { INSTANCE_ADMINS: "ops@corp.example.com" });
  const granted = await f.actions.grantInstanceAdmin("ann");
  assert.equal(granted.success, true);
  assert.equal(f.user("ann").instanceAdminSource, "granted");
  assert.deepEqual([granted.data.account.admin, granted.data.account.locked], ["granted", null]);

  f.signIn("ann");
  assert.equal((await f.actions.listAccounts({})).success, true, "a new admin uses the page at once");
  const self = (await f.actions.listAccounts({})).data.accounts.find((a) => a.id === "ann");
  assert.equal(self.locked, "self");
  assert.equal((await f.actions.listAccounts({})).data.accounts.find((a) => a.id === "ops").locked, "env");
  assert.equal((await f.actions.listAccounts({})).data.accounts.find((a) => a.id === "ops").admin, "env");

  f.signIn("boss");
  const revoked = await f.actions.revokeInstanceAdmin("ann");
  assert.deepEqual([revoked.success, revoked.data.account.admin], [true, null]);
  assert.equal(f.user("ann").instanceAdminSource, null);
  f.signIn("ann");
  assert.equal((await f.actions.listAccounts({})).code, "NOT_INSTANCE_ADMIN");
  assert.deepEqual(f.lines().map((l) => [l.action, l.from, l.to, l.outcome]), [
    ["grant_admin", null, "granted", "ok"],
    ["revoke_admin", "granted", null, "ok"],
  ]);
});

// Value: protects=the accounts list finds an address by any part of it, `%` and `_` included, filters exactly, pages by
// 50, and describes each row from the best signals kept; fails_when=a wildcard matches other addresses, a filter lets a
// deactivated or non-admin account through, a page repeats or drops an account, or last active ignores a sign-in or a
// heartbeat; why_new=the list is new; seam=getCurrentUser stubbed; no_claim=sorting two accounts created the same second
test("the accounts list searches literally, filters, and pages by 50", async (t) => {
  const f = fixture(t, { INSTANCE_ADMINS: "ops@corp.example.com" });
  for (let i = 0; i < 60; i++) addUser(f.db, `u${i}`, `user${String(i).padStart(2, "0")}@bulk.example`, { createdAt: at(-1_000_000 - i * 1000) });
  addUser(f.db, "pct", "100%off@deals.example", { createdAt: at(-100_000) });
  addUser(f.db, "pctx", "100xoff@deals.example", { createdAt: at(-101_000) });
  addUser(f.db, "under", "a_b@deals.example", { createdAt: at(-102_000) });
  addUser(f.db, "underx", "axb@deals.example", { createdAt: at(-103_000) });
  addUser(f.db, "gone", "gone@deals.example", { status: "deactivated", deactivatedAt: NOW, instanceAdminSource: "granted", createdAt: at(-104_000) });
  addUser(f.db, "seed", "seed@deals.example", { instanceAdminSource: "bootstrap", createdAt: at(-105_000) });
  const list = async (input) => {
    const result = await f.actions.listAccounts(input);
    assert.equal(result.success, true, JSON.stringify(result));
    return result.data;
  };
  const emails = (page) => page.accounts.map((a) => a.email);

  assert.deepEqual(emails(await list({ query: "100%" })), ["100%off@deals.example"]);
  assert.deepEqual(emails(await list({ query: "A_B" })), ["a_b@deals.example"]);
  assert.deepEqual(emails(await list({ query: "\\" })), [], "a backslash is a character, not an escape");
  assert.deepEqual(emails(await list({ query: "nothing-like-this" })), []);

  assert.deepEqual(emails(await list({ filter: "deactivated" })), ["gone@deals.example"]);
  assert.deepEqual(emails(await list({ filter: "admins" })).sort(), ["boss@corp.example.com", "ops@corp.example.com"],
    "an active grant and the INSTANCE_ADMINS address; not a deactivated grant, not a production bootstrap");
  assert.deepEqual(emails(await list({ filter: "admins", query: "ops" })), ["ops@corp.example.com"]);

  const first = await list({});
  assert.deepEqual([first.total, first.page, first.pageSize, first.accounts.length], [70, 1, 50, 50]);
  const second = await list({ page: 2 });
  assert.equal(second.accounts.length, 20);
  const all = [...emails(first), ...emails(second)];
  assert.equal(new Set(all).size, 70, "no account twice, none dropped");
  assert.deepEqual(all.slice(0, 5), ["ops@corp.example.com", "bob@else.example", "ann@corp.example.com", "boss@corp.example.com", "100%off@deals.example"], "newest first");
  assert.equal((await list({ page: 3 })).accounts.length, 0);
  for (const bad of [{ filter: "everyone" }, { page: 0 }, { page: 1.5 }, { query: "x".repeat(321) }, "page"]) {
    assert.equal((await f.actions.listAccounts(bad)).code, "INVALID_INPUT", JSON.stringify(bad));
  }

  // A row: workspaces by name, and last active from the later of a heartbeat and a sign-in.
  f.db.insert(schema.sessions).values({ id: "old", userId: "bob", expiresAt: at(86_400_000), createdAt: at(-86_400_000 * 3) }).run();
  f.db.insert(schema.sessions).values({ id: "new", userId: "bob", expiresAt: at(86_400_000), createdAt: at(-86_400_000) }).run();
  f.db.insert(schema.userPresence).values({ userId: "ann", lastSeenAt: at(-60_000) }).run();
  f.db.insert(schema.sessions).values({ id: "ann-old", userId: "ann", expiresAt: at(86_400_000), createdAt: at(-86_400_000 * 9) }).run();
  const rows = (await list({ query: "@" })).accounts;
  const bob = rows.find((a) => a.id === "bob");
  assert.deepEqual(bob.workspaces, { count: 2, names: ["Design", "Support"] });
  assert.equal(bob.lastActiveAt, at(-86_400_000).toISOString());
  assert.equal(rows.find((a) => a.id === "ann").lastActiveAt, at(-60_000).toISOString());
  assert.equal(rows.find((a) => a.id === "ops").lastActiveAt, null);
  assert.equal(rows.find((a) => a.id === "seed").admin, null, "a bootstrap grant outside development is no admin");
  assert.equal(rows.find((a) => a.id === "boss").locked, "self");
});

// Own the process-global counter state in tests; production has no reset operation.
function isolateRefusalCounts(t) {
  const key = Symbol.for("huddlecafe.signup-refusals");
  const previous = globalThis[key];
  globalThis[key] = new Map();
  t.after(() => {
    if (previous === undefined) delete globalThis[key];
    else globalThis[key] = previous;
  });
  return () => globalThis[key].clear();
}

// Value: protects=the refusal counts the page shows cover exactly the last 24 hours by reason, and the sign-in request
// feeds them; fails_when=an old refusal is still counted, a recent one is dropped, an unknown reason shows, or
// requestMagicLink stops counting; why_new=the counts are new; seam=next/headers and the gate stubbed; no_claim=counts
// across a restart (they are in memory, and the page says so)
test("refusal counts cover the last 24 hours, by reason, and a refused sign-in request adds one", async (t) => {
  const refusals = loader({})("src/lib/signup-refusals.ts");
  const resetCounts = isolateRefusalCounts(t);
  const T = NOW.getTime();
  const HOUR = 3600_000;
  refusals.countSignupRefusal("policy", T);
  refusals.countSignupRefusal("policy", T + 2 * HOUR);
  refusals.countSignupRefusal("blocked_domain", T + 2 * HOUR);
  refusals.countSignupRefusal("made_up", T);
  const counts = (ms) => refusals.signupRefusalCounts(ms);
  assert.deepEqual(counts(T + 2 * HOUR), {
    policy: 2, domain_not_allowed: 0, blocked_domain: 1, invite_invalid: 0, daily_limit: 0, domain_cap: 0, deactivated: 0,
  });
  assert.equal(counts(T + 24 * HOUR - 60_000).policy, 2, "still inside the day");
  assert.equal(counts(T + 24 * HOUR + 60_000).policy, 1, "the first has aged out");
  assert.deepEqual(Object.values(counts(T + 27 * HOUR)), [0, 0, 0, 0, 0, 0, 0]);
  assert.equal("made_up" in counts(T), false);

  // The sign-in request counts its refusal where it logs it.
  resetCounts();
  const f = fixture(t);
  t.mock.method(console, "warn", () => {});
  withEnv(t, { SIGNUP_DAILY_LIMIT: "", REFUSAL_EMAIL_HOURLY_CAP: "" });
  const auth = loader({
    "@/lib/db": { db: f.db },
    "@/lib/db/schema": schema,
    "next/headers": { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers({ "x-forwarded-for": "198.51.100.77" }) },
    "next/navigation": { redirect: () => {} },
  })("src/actions/auth.ts");
  const form = new FormData();
  form.set("email", "stranger@nowhere.example");
  await auth.requestMagicLink(form);
  assert.equal(refusals.signupRefusalCounts().policy, 1);
});

// Value: protects=a refusal is counted only once its sign-in request has been written, so the page's counts match what
// happened; fails_when=the count is taken inside the transaction and stays after a rollback; why_new=queuing the refusal
// mail can throw after the count was taken; seam=the mail queue stubbed to throw; no_claim=the signup_refused log line
test("a refused sign-in request whose transaction rolls back is not counted", async (t) => {
  const refusals = loader({})("src/lib/signup-refusals.ts");
  isolateRefusalCounts(t);
  const f = fixture(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  withEnv(t, { SIGNUP_DAILY_LIMIT: "", REFUSAL_EMAIL_HOURLY_CAP: "" });
  let throwing = true;
  const auth = loader({
    "@/lib/db": { db: f.db },
    "@/lib/db/schema": schema,
    "@/lib/email": {
      queueMagicLinkEmail: () => {},
      queueSignupRefusalEmail: () => { if (throwing) throw new Error("outbox unavailable"); },
    },
    "next/headers": { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers({ "x-forwarded-for": "198.51.100.78" }) },
    "next/navigation": { redirect: () => {} },
  })("src/actions/auth.ts");
  const ask = (email) => {
    const form = new FormData();
    form.set("email", email);
    return auth.requestMagicLink(form);
  };
  assert.equal((await ask("stranger@nowhere.example")).success, false, "the request failed");
  assert.equal(refusals.signupRefusalCounts().policy, 0, "nothing was written, so nothing is counted");
  throwing = false;
  assert.equal((await ask("other@nowhere.example")).success, true);
  assert.equal(refusals.signupRefusalCounts().policy, 1, "a refusal that was written is counted");
});

// Value: protects=an instance-admin log line is always one line of JSON with every field, whatever the values hold;
// fails_when=a newline or a Unicode line separator in a value splits the line, or a field is renamed or dropped;
// why_new=the log line is new; seam=none; no_claim=what the log collector does with it
test("an instance-admin log line is one line of JSON whatever its values contain", () => {
  const { instanceAdminLogLine } = loader({})("src/lib/instance-admin-log.ts");
  const to = { signupContact: "a\nb", name: "x\u2028y\u2029z", quote: '"}{' };
  const line = instanceAdminLogLine(
    { actorId: "boss", action: "save_signup_access", target: "instance_settings", from: undefined, to, outcome: "ok" },
    { at: NOW, requestId: "req-1" },
  );
  assert.equal(line.split(/\r\n|\r|\n|\u2028|\u2029/).length, 1);
  assert.deepEqual(JSON.parse(line), {
    timestamp: NOW.toISOString(), request_id: "req-1", service: "instance_admin", actor_id: "boss",
    action: "save_signup_access", target: "instance_settings", from: null, to, outcome: "ok",
  });
});

// Value: protects=the one-sentence summary says what the chosen policy allows, including that a valid invite skips the
// domain rule, and the cleaning helpers keep sign-in's address rule; fails_when=the summary drops the invite clause, the
// listed addresses or the blocked domains, or a domain keeps its `@` or Unicode form; why_new=the summary is new;
// seam=none; no_claim=the wording's tone
test("the policy summary and the list cleaning", () => {
  const { signupPolicySummary, cleanDomain, cleanAddress, splitList } = loader({})("src/lib/instance-settings-input.ts");
  const s = (overrides) => signupPolicySummary({ signupPolicy: "invite_only", allowedDomains: [], allowedEmails: [], blockedDomains: [], ...overrides });
  assert.equal(s({}), "Only people with a valid workspace invite can open an account.");
  assert.equal(s({ signupPolicy: "domains", allowedDomains: ["a.example", "b.example", "c.example", "d.example"] }),
    "People with an address at a.example, b.example and 2 other domains can open an account, and a valid invite skips the domain rule.");
  assert.match(s({ signupPolicy: "domains" }), /until you list one; a valid invite skips the domain rule\.$/);
  assert.equal(s({ signupPolicy: "open", allowedEmails: ["x@y.example"], blockedDomains: ["a.example", "b.example"] }),
    "Anyone who can receive a sign-in link can open an account, as can 1 listed address; nobody else at 2 blocked domains can, invite or not.");
  assert.deepEqual(splitList(" a.example,b.example;\n c.example\t d.example "), ["a.example", "b.example", "c.example", "d.example"]);
  assert.deepEqual(cleanDomain("@Bücher.Example."), { ok: true, value: "xn--bcher-kva.example" });
  assert.deepEqual(cleanDomain("*.example.com"), { ok: false, error: "Subdomains don't match; list each one" });
  assert.equal(cleanDomain("localhost").ok, false, "one label is not a domain anyone signs in from");
  assert.deepEqual(cleanAddress("Ann.Lee+tag@Corp.Example.com"), { ok: true, value: "ann.lee+tag@corp.example.com" });
  assert.equal(cleanAddress("ann@corp").ok, false);
});

// --- Rendering ---------------------------------------------------------------

async function renderKit() {
  const React = (await import("react")).default;
  const element = (tag) => {
    const Stub = ({ children, ...props }) => React.createElement(tag, props, children);
    Stub.displayName = `Stub(${tag})`;
    return Stub;
  };
  // Call every function component (none of those expanded here use hooks), so the tree is host elements only.
  const expand = (tree) => {
    if (Array.isArray(tree)) return tree.map(expand);
    if (!React.isValidElement(tree)) return tree;
    if (typeof tree.type === "function") return expand(tree.type(tree.props));
    return React.cloneElement(tree, undefined, expand(tree.props.children));
  };
  const nodes = (tree) => (Array.isArray(tree) ? tree.flatMap(nodes) : React.isValidElement(tree) ? [tree, ...nodes(tree.props.children)] : []);
  const textOf = (tree) => (Array.isArray(tree) ? tree.map(textOf).join("")
    : typeof tree === "string" || typeof tree === "number" ? String(tree)
      : React.isValidElement(tree) ? textOf(tree.props.children) : "");
  const ui = {
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/skeleton": { Skeleton: element("div") },
    "@/components/ui/dialog": Object.fromEntries(["Dialog", "DialogContent", "DialogDescription", "DialogFooter", "DialogHeader", "DialogTitle"].map((name) => [name, element(name.toLowerCase())])),
    "lucide-react": new Proxy({}, { get: () => () => null }),
  };
  return { React, element, expand, nodes, textOf, ui };
}

const account = (overrides = {}) => ({
  id: "bob", email: "bob@else.example", name: "Bob", status: "active", admin: null,
  workspaces: { count: 4, names: ["Design", "Ops", "Sales"] }, owns: { count: 0, names: [] }, createdAt: NOW.toISOString(), lastActiveAt: null,
  deactivatedAt: null, locked: null, ...overrides,
});

// Value: protects=the accounts list's states as the spec draws them: row skeletons with a status for screen readers,
// the two empty states, the error with Retry, a locked row's disabled actions with their reason, one row's progress
// and error without touching the others, the details disclosure, and paging; fails_when=a state's words or role change,
// a locked action is clickable or unexplained, or progress shows on another row; why_new=the page is new; seam=UI
// primitives stubbed as plain elements; no_claim=layout at each width (checked in a browser)
test("the accounts list draws loading, empty, error and row states", async () => {
  const { expand, nodes, textOf, ui } = await renderKit();
  const { AccountsList, RefusalCounts } = loader({ ...ui, "@/actions/instance-admin": {} })("src/components/admin/accounts-section.tsx");
  const actions = [];
  const draw = (props) => expand(AccountsList({
    searched: false, busy: {}, rowErrors: {}, onRetry: () => actions.push("retry"),
    onAction: (a, action) => actions.push(`${a.id}:${action}`), onPage: (page) => actions.push(`page:${page}`), ...props,
  }));
  const page = (accounts, extra = {}) => ({ status: "ready", data: { accounts, total: accounts.length, page: 1, pageSize: 50, ...extra } });

  const loading = draw({ load: { status: "loading" } });
  assert.equal(nodes(loading).filter((n) => n.props["data-accounts-loading"]).length, 1);
  assert.equal(nodes(loading).find((n) => n.props.role === "status") && textOf(nodes(loading).find((n) => n.props.role === "status")), "Loading accounts…");
  assert.equal(nodes(loading).filter((n) => n.type === "li").length, 5, "skeleton rows");

  assert.equal(textOf(draw({ load: page([]) })), "Nobody here yet");
  assert.equal(textOf(draw({ load: page([]), searched: true })), "No account matches");

  const failed = draw({ load: { status: "error" } });
  const alert = nodes(failed).find((n) => n.props.role === "alert");
  assert.match(textOf(alert), /^Couldn't load accounts\.Retry$/);
  nodes(failed).find((n) => n.type === "button").props.onClick();
  assert.deepEqual(actions.splice(0), ["retry"]);

  const rows = [
    account({ id: "me", email: "me@corp.example.com", admin: "granted", locked: "self" }),
    account({ id: "ops", email: "ops@corp.example.com", admin: "env", locked: "env" }),
    account(),
    account({ id: "gone", email: "gone@else.example", status: "deactivated", workspaces: { count: 0, names: [] } }),
  ];
  const tree = draw({ load: page(rows, { total: 120, page: 2 }), busy: { bob: "deactivate" }, rowErrors: { gone: "Couldn't change this account. Try again." } });
  const row = (id) => nodes(tree).find((n) => n.props["data-account"] === id);
  const buttons = (id) => nodes(row(id)).filter((n) => n.type === "button");
  for (const id of ["me", "ops"]) {
    for (const b of buttons(id)) {
      assert.equal(b.props.disabled, true, `${id}: ${textOf(b)}`);
      const reason = nodes(row(id)).find((n) => n.props.id === b.props["aria-describedby"]);
      assert.ok(reason, `${id}: the reason is linked`);
    }
  }
  assert.match(textOf(row("me")), /This is you\./);
  assert.match(textOf(row("ops")), /Listed in INSTANCE_ADMINS/);
  assert.match(textOf(row("ops")), /Admin · INSTANCE_ADMINS/);
  assert.deepEqual(buttons("me").map(textOf), ["Deactivate", "Remove admin"]);
  // Bob's deactivation is running: his button says so and stays focusable; nothing else changes.
  assert.deepEqual(buttons("bob").map(textOf), ["Deactivating…", "Make admin"]);
  assert.ok(buttons("bob").every((b) => b.props["aria-disabled"] === true && !b.props.disabled));
  buttons("bob")[1].props.onClick({ currentTarget: null });
  assert.deepEqual(actions.splice(0), [], "a busy row takes no second action");
  assert.deepEqual(buttons("gone").map(textOf), ["Reactivate", "Make admin"]);
  assert.ok(buttons("gone").every((b) => !b.props["aria-disabled"] && !b.props.disabled));
  buttons("gone")[0].props.onClick({ currentTarget: null });
  assert.deepEqual(actions.splice(0), ["gone:reactivate"]);
  const rowError = nodes(row("gone")).find((n) => n.props.role === "alert");
  assert.equal(textOf(rowError), "Couldn't change this account. Try again.");
  assert.ok(buttons("gone").every((b) => b.props["aria-describedby"] === rowError.props.id));
  assert.equal(nodes(row("bob")).find((n) => n.props.role === "alert"), undefined, "the error is on its own row");
  // Details: inline from 768px, behind a disclosure below it.
  const disclosure = nodes(row("bob")).find((n) => n.type === "details");
  assert.equal(disclosure.props.className.includes("md:hidden"), true);
  assert.match(textOf(disclosure), /^DetailsWorkspaces4 · Design, Ops, Sales, …Created2026-11-16Last activeNever$/);
  assert.match(textOf(row("gone")), /WorkspacesNone/);
  // Paging.
  assert.match(textOf(tree), /Page 2 of 3 · 120 accounts/);
  const [previous, next] = nodes(tree).filter((n) => n.type === "button" && ["Previous", "Next"].includes(textOf(n)));
  previous.props.onClick();
  next.props.onClick();
  assert.deepEqual(actions.splice(0), ["page:1", "page:3"]);

  const counts = expand(RefusalCounts({ counts: { policy: 3, blocked_domain: 1 } }));
  assert.match(textOf(counts), /Sign-up closed to them3/);
  assert.match(textOf(counts), /Deactivated account0/);
  assert.match(textOf(counts), /restart starts again from zero/);
});

// Value: protects=the sign-up form's save states: locked with "Saving…", the server's field error inline and linked
// to its field, "Saved" with the cleaned values, a confirmation before Open, and the live summary; fails_when=the form
// stays editable while saving, an error loses its aria-describedby link or its role=status announcement, Open is chosen
// without asking, or saved values are not the server's; why_new=the form is new; seam=the action and UI primitives
// stubbed; no_claim=focus after a failed save (the next test)
test("the sign-up form locks while saving, shows field errors inline, and says Saved", async () => {
  const { React, element, expand, nodes, textOf, ui } = await renderKit();
  const slots = [];
  let slot = 0;
  let tree = null;
  let pending = null;
  const answers = [];
  const baselines = [];
  const render = () => { slot = 0; tree = expand(SignupAccessForm({ initial }) ); };
  const initial = { signupPolicy: "invite_only", allowedDomains: [], allowedEmails: [], blockedDomains: ["junk.example"], signupContact: null, waitlistUrl: null };
  const { SignupAccessForm } = loader({
    ...ui,
    react: {
      ...React,
      useState: (first) => {
        const here = slot++;
        if (slots.length <= here) slots[here] = first;
        return [slots[here], (next) => { slots[here] = typeof next === "function" ? next(slots[here]) : next; render(); }];
      },
      useEffect: () => {},
    },
    "@/components/admin/chip-field": { ChipField: element("chip-field"), asDomain: (x) => x, asAddress: (x) => x },
    "@/actions/instance-admin": {
      saveSignupAccess: (input, loaded) => { answers.push(input); baselines.push(loaded); return new Promise((resolve) => { pending = resolve; }); },
    },
  })("src/components/admin/signup-access-form.tsx");
  render();

  const find = (predicate) => nodes(tree).find(predicate);
  const radio = (value) => find((n) => n.type === "input" && n.props.type === "radio" && n.props.value === value);
  const status = () => textOf(find((n) => n.props.role === "status"));
  const locked = () => find((n) => n.type === "fieldset").props.disabled;
  const chip = (id) => find((n) => n.type === "chip-field" && n.props.id === id);
  const summary = () => textOf(find((n) => n.props["data-policy-summary"]));

  assert.equal(chip("allowed-domains"), undefined, "allowed domains only where they apply");
  assert.match(summary(), /^Only people with a valid workspace invite can open an account; nobody else at 1 blocked domain can, invite or not\.$/);
  radio("domains").props.onChange();
  assert.ok(chip("allowed-domains"));
  assert.match(summary(), /a valid invite skips the domain rule/);

  // Open asks first; keeping it as it is changes nothing.
  radio("open").props.onChange();
  assert.equal(find((n) => n.type === "dialog").props.open, true);
  assert.equal(radio("domains").props.checked, true);
  find((n) => n.type === "button" && textOf(n) === "Keep it as it is").props.onClick();
  assert.equal(find((n) => n.type === "dialog").props.open, false);
  // Closing puts focus back on the chosen policy (the dialog has no trigger to return to).
  const focused = [];
  const prevented = [];
  const savedDocument = globalThis.document;
  globalThis.document = { querySelector: (selector) => ({ focus: () => focused.push(selector) }) };
  try {
    find((n) => n.type === "dialogcontent").props.onCloseAutoFocus({ preventDefault: () => prevented.push(true) });
  } finally {
    globalThis.document = savedDocument;
  }
  assert.deepEqual([prevented.length, focused], [1, ['input[name="signupPolicy"]:checked']]);
  radio("open").props.onChange();
  find((n) => n.type === "button" && textOf(n) === "Choose Open").props.onClick();
  assert.equal(radio("open").props.checked, true);
  radio("domains").props.onChange();

  // Saving: locked, announced, then the server's field error inline.
  const submit = () => find((n) => n.type === "form").props.onSubmit({ preventDefault() {} });
  let saved = submit();
  assert.equal(locked(), true);
  assert.equal(status(), "Saving…");
  assert.match(textOf(find((n) => n.type === "button" && n.props.type === "submit")), /Saving…/);
  pending({ success: false, code: "INVALID_INPUT", error: "Check the fields marked below.", fieldErrors: { allowedDomains: "List at least one domain, or choose another policy", waitlistUrl: "Enter a web address starting with https://" } });
  await saved;
  assert.equal(locked(), false);
  assert.equal(status(), "Check the fields marked below.");
  assert.equal(chip("allowed-domains").props.error, "List at least one domain, or choose another policy");
  const waitlist = find((n) => n.type === "input" && n.props.id === "waitlist-url");
  assert.equal(waitlist.props["aria-invalid"], true);
  assert.equal(waitlist.props["aria-describedby"], "waitlist-url-hint waitlist-url-error");
  assert.equal(textOf(find((n) => n.props.id === "waitlist-url-error")), "Enter a web address starting with https://");
  assert.deepEqual(answers[0], { signupPolicy: "domains", allowedDomains: [], allowedEmails: [], blockedDomains: ["junk.example"], signupContact: "", waitlistUrl: "" });
  assert.deepEqual(baselines[0], initial, "a save says what the form loaded, so the server can refuse a stale one");

  // Saved: the server's cleaned values replace what was typed.
  chip("allowed-domains").props.onChange(["Corp.Example.com"]);
  saved = submit();
  pending({ success: true, data: { ...initial, signupPolicy: "domains", allowedDomains: ["corp.example.com"], blockedDomains: ["junk.example"] } });
  await saved;
  assert.equal(status(), "Saved");
  assert.deepEqual(chip("allowed-domains").props.values, ["corp.example.com"]);
  assert.equal(chip("allowed-domains").props.error, undefined);
  // An edit makes "Saved" stale.
  chip("blocked-domains").props.onChange([]);
  assert.equal(status(), "");

  // Under Invite only the list is hidden but still saved: an error in it shows the list so it can be fixed.
  // The next save's baseline is what the last save stored, not what the page first loaded.
  radio("invite_only").props.onChange();
  assert.equal(chip("allowed-domains"), undefined);
  saved = submit();
  pending({ success: false, code: "INVALID_INPUT", error: "Check the fields marked below.", fieldErrors: { allowedDomains: "Subdomains don't match; list each one" } });
  await saved;
  assert.equal(chip("allowed-domains").props.error, "Subdomains don't match; list each one");
  assert.deepEqual(baselines.at(-1).allowedDomains, ["corp.example.com"]);
});

// Value: protects=a failed save moves focus to the first field with an error once the form shows it: unlocked, and a
// field the error revealed (Allowed domains under Invite only) already there, on every failed save; fails_when=focus is
// asked for before the failed state renders, so the form is still locked or the field does not exist yet; why_new=focus
// ran right after the state updates were scheduled; seam=hooks stubbed to render after the handler's synchronous code,
// as React batches, and document answered from the rendered tree; no_claim=the browser's focus ring
test("a failed save focuses the first field with an error after the form renders it", async (t) => {
  const { React, element, expand, nodes, ui } = await renderKit();
  const slots = [];
  const effects = [];
  let slot = 0;
  let effectSlot = 0;
  let queued = [];
  let tree = null;
  let scheduled = false;
  let answer = null;
  const initial = { signupPolicy: "invite_only", allowedDomains: [], allowedEmails: [], blockedDomains: [], signupContact: null, waitlistUrl: null };
  const { SignupAccessForm } = loader({
    ...ui,
    react: {
      ...React,
      useState: (first) => {
        const here = slot++;
        if (slots.length <= here) slots[here] = first;
        return [slots[here], (next) => {
          slots[here] = typeof next === "function" ? next(slots[here]) : next;
          if (!scheduled) { scheduled = true; queueMicrotask(render); }
        }];
      },
      useEffect: (run, deps) => {
        const here = effectSlot++;
        const before = effects[here];
        if (before && deps.every((dep, i) => Object.is(dep, before.deps[i]))) return;
        effects[here] = { deps };
        queued.push(() => { effects[here].cleanup = run(); });
      },
    },
    "@/components/admin/chip-field": { ChipField: element("chip-field"), asDomain: (x) => x, asAddress: (x) => x },
    "@/actions/instance-admin": { saveSignupAccess: () => new Promise((resolve) => { answer = resolve; }) },
  })("src/components/admin/signup-access-form.tsx");
  function render() {
    scheduled = false;
    slot = 0;
    effectSlot = 0;
    tree = expand(SignupAccessForm({ initial }));
    const run = queued;
    queued = [];
    for (const effect of run) effect();
  }
  render();
  const locked = () => nodes(tree).find((n) => n.type === "fieldset").props.disabled;
  const focused = [];
  const savedDocument = globalThis.document;
  t.after(() => { globalThis.document = savedDocument; });
  globalThis.document = {
    getElementById: (id) => (nodes(tree).some((n) => n.props.id === id) ? { focus: () => focused.push({ id, locked: locked() }) } : null),
  };
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const failedSave = async () => {
    const saving = nodes(tree).find((n) => n.type === "form").props.onSubmit({ preventDefault() {} });
    await settled();
    assert.equal(locked(), true, "locked while saving");
    answer({
      success: false, code: "INVALID_INPUT", error: "Check the fields marked below.",
      fieldErrors: { allowedDomains: "Subdomains don't match; list each one", waitlistUrl: "Enter a web address starting with https://" },
    });
    await saving;
    await settled();
  };

  assert.equal(nodes(tree).some((n) => n.props.id === "allowed-domains"), false, "hidden under Invite only");
  await failedSave();
  assert.deepEqual(focused, [{ id: "allowed-domains", locked: false }]);
  await failedSave();
  assert.deepEqual(focused.length, 2, "the same error again is focused again");
});

// Value: protects=a list field adds a pasted list as separate, cleaned entries and never adds one twice;
// fails_when=a paste becomes one chip, the leading `@` or capitals survive, or Enter submits the form instead of adding;
// why_new=the field is new; seam=none (hooks stubbed); no_claim=the browser's paste event itself
test("a list field splits a pasted list and cleans each entry", async () => {
  const { React, nodes, ui } = await renderKit();
  const slots = [];
  let slot = 0;
  let tree = null;
  let values = ["corp.example.com"];
  const render = () => { slot = 0; tree = ChipField({ id: "blocked", label: "Blocked domains", hint: "", values, onChange: (next) => { values = next; render(); }, normalize: asDomain }); };
  const { ChipField, asDomain } = loader({
    ...ui,
    react: { ...React, useState: (first) => {
      const here = slot++;
      if (slots.length <= here) slots[here] = first;
      return [slots[here], (next) => { slots[here] = typeof next === "function" ? next(slots[here]) : next; render(); }];
    } },
  })("src/components/admin/chip-field.tsx");
  render();
  const box = () => nodes(tree).find((n) => n.type === "input");
  let prevented = false;
  box().props.onPaste({ clipboardData: { getData: () => "@Spam.Example, junk.example\ncorp.example.com  Bad.Example" }, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(values, ["corp.example.com", "spam.example", "junk.example", "bad.example"]);
  box().props.onChange({ target: { value: "@Worse.Example" } });
  let enter = false;
  box().props.onKeyDown({ key: "Enter", preventDefault: () => { enter = true; } });
  assert.equal(enter, true, "Enter adds rather than submitting");
  assert.deepEqual(values.at(-1), "worse.example");
  assert.equal(box().props.value, "");
  const remove = nodes(tree).find((n) => n.type === "button" && n.props["aria-label"] === "Remove junk.example");
  remove.props.onClick();
  assert.deepEqual(values, ["corp.example.com", "spam.example", "bad.example", "worse.example"]);
});

// Added by a coverage audit.
// Value: protects=/admin sends a signed-out visitor to sign in and answers anyone but an instance admin with a 404 before it
// reads the stored rules; fails_when=the page's admin check goes or weakens, or the settings are read first; why_new=only the
// actions' checks were tested; seam=none; no_claim=Next's own 404 rendering
test("the Instance settings page is a 404 to anyone but an instance admin, and starts from what is stored", async (t) => {
  const { element, expand, nodes, textOf } = await renderKit();
  withEnv(t, { INSTANCE_ADMINS: "ops@corp.example.com", NODE_ENV: "production" });
  const stored = {
    signupPolicy: "domains", allowedDomains: ["corp.example.com"], allowedEmails: ["vip@else.example"], blockedDomains: ["junk.example"],
    signupContact: "help@corp.example.com", waitlistUrl: null, workspaceCreation: "admins", recreatedAt: null,
  };
  let signedIn = null;
  let reads = 0;
  const { default: InstanceSettingsPage } = loader({
    "@/lib/auth": { getCurrentUser: async () => signedIn },
    "next/navigation": {
      redirect: (to) => { throw new Error(`redirect:${to}`); },
      notFound: () => { throw new Error("notFound"); },
    },
    "next/link": element("a"),
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/lib/db": { db: {} },
    "@/lib/instance-settings": { readInstanceSettings: () => { reads++; return stored; } },
    "@/lib/signup-refusals": { signupRefusalCounts: () => ({ policy: 2 }) },
    "@/components/workspace/settings-section": { SettingsSection: element("section") },
    "@/components/admin/signup-access-form": { SignupAccessForm: element("signup-access-form") },
    "@/components/admin/workspace-creation-form": { WorkspaceCreationForm: element("workspace-creation-form") },
    "@/components/admin/accounts-section": { AccountsSection: element("accounts-section") },
    "@/components/admin/connection-test": { ConnectionTest: element("connection-test") },
    "@/lib/build-info": { buildLabel: () => "0.2.0 · e023a13" },
  })("src/app/(main)/admin/page.tsx");
  const person = (overrides) => ({ id: "x", email: "x@corp.example.com", status: "active", instanceAdminSource: null, ...overrides });

  await assert.rejects(InstanceSettingsPage(), /redirect:\/login\?redirect=\/admin/);
  for (const who of [person({}), person({ instanceAdminSource: "bootstrap" }), person({ instanceAdminSource: "granted", status: "deactivated" })]) {
    signedIn = who;
    await assert.rejects(InstanceSettingsPage(), /notFound/, JSON.stringify(who));
  }
  assert.equal(reads, 0, "nothing stored is read for someone the page turns away");

  for (const who of [person({ instanceAdminSource: "granted" }), person({ email: " OPS@corp.example.com" })]) {
    signedIn = who;
    const tree = expand(await InstanceSettingsPage());
    const form = nodes(tree).find((n) => n.type === "signup-access-form");
    const access = Object.fromEntries(["signupPolicy", "allowedDomains", "allowedEmails", "blockedDomains", "signupContact", "waitlistUrl"]
      .map((key) => [key, stored[key]]));
    assert.deepEqual(form.props.initial, access, "the sign-up form starts from the stored rules");
    assert.equal(nodes(tree).find((n) => n.type === "workspace-creation-form").props.initial, stored.workspaceCreation);
    assert.deepEqual(nodes(tree).find((n) => n.type === "accounts-section").props.refusals, { policy: 2 });
    // The connection test is the page's first section, at the anchor install prints (/admin#calls).
    const sections = nodes(tree).filter((n) => n.type === "section");
    assert.equal(sections[0].props.id, "calls");
    assert.ok(nodes(sections[0]).some((n) => n.type === "connection-test"));
    assert.doesNotMatch(textOf(tree), /recreated closed/);
    const header = nodes(tree).find((n) => n.type === "header");
    assert.match(textOf(header).replace(/\s+/g, " "), /Version 0\.2\.0 · e023a13/, "the header names the running build");
    assert.equal(nodes(header).find((n) => n.props?.["data-build"] !== undefined)?.props.href, "/changelog", "the version leads to the changelog");
  }
  stored.recreatedAt = NOW;
  assert.match(textOf(expand(await InstanceSettingsPage())), /recreated closed when the app started\. Save them to confirm them/);
});

// Added by a coverage audit.
// Value: protects=the workspace-creation form locks and says Saving…, ignores a second submit, shows the server's or the
// network's error, then Saved, which an edit clears; fails_when=a state's words change, a double submit saves twice, or a
// thrown action leaves it stuck; why_new=the form had no test; seam=none (hooks stubbed); no_claim=focus
test("the workspace-creation form saves once, shows errors, then says Saved", async () => {
  const { React, expand, nodes, textOf, ui } = await renderKit();
  const slots = [];
  let slot = 0;
  let tree = null;
  const sent = [];
  const sentLoaded = [];
  let settle = null;
  const { WorkspaceCreationForm } = loader({
    ...ui,
    react: { ...React, useState: (first) => {
      const here = slot++;
      if (slots.length <= here) slots[here] = first;
      return [slots[here], (next) => { slots[here] = typeof next === "function" ? next(slots[here]) : next; render(); }];
    } },
    "@/actions/instance-admin": {
      saveWorkspaceCreation: (choice, loaded) => { sent.push(choice); sentLoaded.push(loaded); return new Promise((resolve, reject) => { settle = { resolve, reject }; }); },
    },
  })("src/components/admin/workspace-creation-form.tsx");
  const render = () => { slot = 0; tree = expand(WorkspaceCreationForm({ initial: "admins" })); };
  render();
  const find = (predicate) => nodes(tree).find(predicate);
  const radio = (value) => find((n) => n.type === "input" && n.props.value === value);
  const status = () => textOf(find((n) => n.props.role === "status"));
  const locked = () => find((n) => n.type === "fieldset").props.disabled;
  const submit = () => find((n) => n.type === "form").props.onSubmit({ preventDefault() {} });

  assert.equal(radio("admins").props.checked, true);
  radio("everyone").props.onChange();
  let saving = submit();
  assert.equal(locked(), true);
  assert.equal(status(), "Saving…");
  assert.match(textOf(find((n) => n.type === "button")), /Saving…/);
  void submit();
  assert.deepEqual(sent, ["everyone"], "a second submit while saving sends nothing");
  settle.resolve({ success: false, code: "NOT_INSTANCE_ADMIN", error: "Only this install's administrators can do this." });
  await saving;
  assert.equal(locked(), false);
  assert.equal(status(), "Only this install's administrators can do this.");
  assert.equal(radio("everyone").props.checked, true, "the choice is kept to try again");

  saving = submit();
  settle.reject(new Error("offline"));
  await saving;
  assert.equal(status(), "Couldn't reach the server. Check your connection and try again.");

  saving = submit();
  settle.resolve({ success: true, data: { workspaceCreation: "everyone" } });
  await saving;
  assert.equal(status(), "Saved");
  radio("admins").props.onChange();
  assert.equal(status(), "", "an edit makes Saved stale");
  assert.deepEqual(sent, ["everyone", "everyone", "everyone"]);
  // Each save says the choice the form last saw stored; after a save that is the saved one.
  saving = submit();
  settle.resolve({ success: true, data: { workspaceCreation: "admins" } });
  await saving;
  assert.deepEqual(sentLoaded, ["admins", "admins", "admins", "everyone"]);
});

/**
 * The accounts section with its hooks stubbed and a stand-in server: listAccounts answers from `server` (filtered and
 * paged as the action does), and each row action waits for the test to answer it.
 */
async function accountsSectionKit(accounts, { pageSize = 50 } = {}) {
  const { React, expand, nodes, textOf, ui } = await renderKit();
  const slots = [];
  const refs = [];
  const effects = [];
  let slot = 0;
  let refSlot = 0;
  let effectSlot = 0;
  let queued = [];
  let tree = null;
  const calls = [];
  const answers = {};
  const listed = [];
  const server = new Map(accounts.map((a) => [a.id, a]));
  const shown = { all: () => true, deactivated: (a) => a.status === "deactivated", admins: (a) => a.status === "active" && Boolean(a.admin) };
  const reply = (name) => (id) => { calls.push(`${name}:${id}`); return new Promise((resolve) => { answers[name] = resolve; }); };
  const { AccountsSection } = loader({
    ...ui,
    react: {
      ...React,
      useState: (first) => {
        const here = slot++;
        if (slots.length <= here) slots[here] = first;
        return [slots[here], (next) => { slots[here] = typeof next === "function" ? next(slots[here]) : next; render(); }];
      },
      useRef: (first) => (refs[refSlot++] ??= { current: first }),
      useEffect: (run, deps) => {
        const here = effectSlot++;
        const before = effects[here];
        if (before && deps.every((dep, i) => Object.is(dep, before.deps[i]))) return;
        effects[here] = { deps };
        queued.push(() => { before?.cleanup?.(); effects[here].cleanup = run(); });
      },
    },
    "@/actions/instance-admin": {
      listAccounts: async (input) => {
        listed.push(input);
        const matching = [...server.values()].filter(shown[input.filter]);
        const start = (input.page - 1) * pageSize;
        return { success: true, data: { accounts: matching.slice(start, start + pageSize), total: matching.length, page: input.page, pageSize } };
      },
      deactivateAccount: reply("deactivate"),
      reactivateAccount: reply("reactivate"),
      grantInstanceAdmin: reply("grant"),
      revokeInstanceAdmin: reply("revoke"),
    },
  })("src/components/admin/accounts-section.tsx");
  function render() {
    slot = 0; refSlot = 0; effectSlot = 0;
    tree = expand(AccountsSection({ refusals: {} }));
    const run = queued;
    queued = [];
    for (const effect of run) effect();
  }
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  render();
  await settled();
  const row = (id) => nodes(tree).find((n) => n.props["data-account"] === id);
  return {
    nodes, textOf, calls, answers, listed, server, settled,
    tree: () => tree,
    row,
    button: (id, action) => nodes(row(id)).find((n) => n.type === "button" && n.props["data-action"] === action),
    filter: (value) => nodes(tree).find((n) => n.type === "input" && n.props.name === "account-filter" && n.props.value === value).props.onChange(),
    ids: () => nodes(tree).filter((n) => n.props["data-account"]).map((n) => n.props["data-account"]),
  };
}

// Added by a coverage audit.
// Value: protects=Deactivate asks first and Cancel changes nothing; a done action replaces that row with the server's and
// says so, a refused one shows on its own row; fails_when=one click deactivates, the row keeps stale buttons, or an error
// lands elsewhere; why_new=only the stateless list was tested; seam=none (hooks stubbed); no_claim=focus return
test("the accounts section confirms a deactivation and updates only the row it changed", async () => {
  const bob = account();
  const ann = account({ id: "ann", email: "ann@corp.example.com", name: "Ann" });
  const kit = await accountsSectionKit([bob, ann]);
  const { nodes, textOf, calls, answers, settled, row, button } = kit;
  const dialog = () => nodes(kit.tree()).find((n) => n.type === "dialog");
  const footer = (words) => nodes(dialog()).find((n) => n.type === "button" && textOf(n) === words);
  const notice = () => textOf(nodes(kit.tree()).find((n) => n.type === "p" && n.props.role === "status"));

  button("bob", "deactivate").props.onClick({ currentTarget: null });
  assert.equal(dialog().props.open, true, "Deactivate asks first");
  assert.match(textOf(dialog()), /Deactivate Bob\?/);
  assert.deepEqual(calls, [], "nothing is sent before the confirmation");
  footer("Cancel").props.onClick();
  assert.equal(dialog().props.open, false);
  assert.deepEqual(calls, []);

  button("bob", "deactivate").props.onClick({ currentTarget: null });
  footer("Deactivate account").props.onClick();
  assert.deepEqual(calls, ["deactivate:bob"]);
  assert.equal(dialog().props.open, false);
  assert.match(textOf(button("bob", "deactivate")), /Deactivating…/);
  kit.server.set("bob", { ...bob, status: "deactivated", deactivatedAt: NOW.toISOString() });
  answers.deactivate({ success: true, data: { account: kit.server.get("bob") } });
  await settled();
  assert.ok(button("bob", "reactivate"), "the row is the server's: Bob is now deactivated");
  assert.match(textOf(row("bob")), /Deactivated/);
  assert.equal(notice(), "bob@else.example: Deactivated. Their call ends within a minute.");
  assert.ok(button("ann", "deactivate"), "Ann's row is untouched");

  // Make admin needs no confirmation; its refusal stays on Ann's row.
  button("ann", "grant").props.onClick({ currentTarget: null });
  assert.deepEqual(calls.at(-1), "grant:ann");
  answers.grant({ success: false, code: "ACCOUNT_NOT_FOUND", error: "That account no longer exists. Reload the list." });
  await settled();
  assert.equal(textOf(nodes(row("ann")).find((n) => n.props.role === "alert")), "That account no longer exists. Reload the list.");
  assert.equal(nodes(row("bob")).find((n) => n.props.role === "alert"), undefined);
  assert.equal(notice(), "");
});

// Value: protects=the Deactivate confirmation says when the account owns workspaces, naming them, that nobody can hand
// them over while it is deactivated, worded for one or several, and the row lists them; fails_when=the sentence is missing,
// shows for an account that owns none, or says "it" of several workspaces; why_new=the warning is new; seam=none (hooks
// stubbed); no_claim=handing a workspace over (no instance-admin transfer exists)
test("the Deactivate confirmation warns about the workspaces the account owns", async () => {
  const kit = await accountsSectionKit([
    account(),
    account({ id: "ann", email: "ann@corp.example.com", name: "Ann", owns: { count: 1, names: ["Design"] } }),
    account({ id: "cy", email: "cy@corp.example.com", name: "Cy", owns: { count: 2, names: ["Design", "Support"] } }),
    account({ id: "dee", email: "dee@corp.example.com", name: "Dee", owns: { count: 5, names: ["Atlas", "Design", "Ops"] } }),
  ]);
  const { nodes, textOf, button } = kit;
  const said = (id) => {
    button(id, "deactivate").props.onClick({ currentTarget: null });
    const text = textOf(nodes(kit.tree()).find((n) => n.type === "dialogdescription"));
    nodes(kit.tree()).find((n) => n.type === "button" && textOf(n) === "Cancel").props.onClick();
    return text;
  };
  assert.doesNotMatch(said("bob"), /own/, "nothing to say for an account that owns none");
  assert.match(said("ann"), /messages stay\. They own Design\. Its members keep working, but nobody can hand it over while they are deactivated\.$/);
  assert.match(said("cy"), / They own Design and Support\. Their members keep working, but nobody can hand those workspaces over while they are deactivated\.$/);
  assert.match(said("dee"), / They own Atlas, Design, Ops and 2 more\. Their members keep working, but nobody can hand those workspaces over/);
  assert.match(textOf(kit.row("cy")), /Owns2 · Design, Support/);
  assert.match(textOf(kit.row("dee")), /Owns5 · Atlas, Design, Ops, …/);
  assert.doesNotMatch(textOf(kit.row("bob")), /Owns/);
});

// Value: protects=after a row action the list is read again with its search, filter and page, so an account that no
// longer fits the filter leaves it and the total is right, and a page the action emptied steps back to the last one;
// fails_when=a done action only swaps the row in place (a reactivated account stays under Deactivated, a revoked one
// under Admins), the re-read drops the filter or search, or an emptied page stays empty; why_new=the list kept rows the
// filter no longer matched; seam=listAccounts answers from a stand-in server; no_claim=the server's own filtering
test("after a row action the accounts list is read again under its filter, and an emptied last page steps back", async () => {
  const gone = (id) => account({ id, email: `${id}@else.example`, name: id, status: "deactivated", deactivatedAt: NOW.toISOString() });
  const boss = account({ id: "boss", email: "boss@corp.example.com", admin: "granted" });
  const kit = await accountsSectionKit([gone("g1"), gone("g2"), boss, account()], { pageSize: 1 });
  const { textOf, answers, listed, server, settled, button } = kit;
  const reactivate = async (id) => {
    button(id, "reactivate").props.onClick({ currentTarget: null });
    server.set(id, { ...server.get(id), status: "active", deactivatedAt: null });
    answers.reactivate({ success: true, data: { account: server.get(id) } });
    await settled();
    await settled();
  };

  kit.filter("deactivated");
  await settled();
  assert.deepEqual(kit.ids(), ["g1"]);
  assert.match(textOf(kit.tree()), /Page 1 of 2 · 2 accounts/);
  // Page 2 holds g2 alone; reactivating it empties that page, so the list steps back to page 1.
  kit.nodes(kit.tree()).find((n) => n.type === "button" && textOf(n) === "Next").props.onClick();
  await settled();
  assert.deepEqual(kit.ids(), ["g2"]);
  listed.length = 0;
  await reactivate("g2");
  assert.deepEqual(listed, [{ query: "", filter: "deactivated", page: 2 }, { query: "", filter: "deactivated", page: 1 }],
    "read again as it was, then the last page");
  assert.deepEqual(kit.ids(), ["g1"]);
  assert.match(textOf(kit.tree()), /Page 1 of 1 · 1 account/);
  assert.match(textOf(kit.tree()), /g2@else\.example: Reactivated\. They can sign in again\./, "the row's notice stays");

  // Reactivating the last one under Deactivated leaves nobody listed.
  await reactivate("g1");
  assert.deepEqual(kit.ids(), []);
  assert.match(textOf(kit.tree()), /No account matches/);

  // Revoking under Admins takes the account off that list.
  kit.filter("admins");
  await settled();
  assert.deepEqual(kit.ids(), ["boss"]);
  button("boss", "revoke").props.onClick({ currentTarget: null });
  server.set("boss", { ...boss, admin: null });
  answers.revoke({ success: true, data: { account: server.get("boss") } });
  await settled();
  assert.deepEqual(kit.ids(), []);
});

// Added by a coverage audit.
// Value: protects=when the database fails mid-action, every instance-admin action answers with its retry message instead of
// throwing, logs one `error` line (no address in it), and changes nothing or ends no call; fails_when=a catch is removed or
// rethrows, the error line is dropped or names an address, or a failed deactivation still disconnects; why_new=only refusals and
// successes were exercised; seam=none; no_claim=which database errors happen in practice
test("a database failure answers each action with its retry message, logs one error line, and changes nothing", async (t) => {
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args.map(String).join(" ")));
  const f = fixture(t);
  const before = { settings: f.row(), users: f.db.select().from(schema.users).all() };
  const transaction = t.mock.method(f.db, "transaction", () => { throw new Error("database is locked"); });

  assert.deepEqual(await f.actions.saveSignupAccess(access({ signupPolicy: "open", allowedEmails: ["vip@else.example"] })),
    { success: false, error: "Couldn't save. Try again." });
  assert.deepEqual(await f.actions.saveWorkspaceCreation("everyone"), { success: false, error: "Couldn't save. Try again." });
  const changeFailed = { success: false, error: "Couldn't change this account. Try again." };
  assert.deepEqual(await f.actions.deactivateAccount("bob"), changeFailed);
  assert.deepEqual(await f.actions.reactivateAccount("bob"), changeFailed);
  assert.deepEqual(await f.actions.grantInstanceAdmin("ann"), changeFailed);
  assert.deepEqual(await f.actions.revokeInstanceAdmin("boss"), changeFailed);
  assert.deepEqual(f.evicted, { now: [], later: [] }, "a deactivation that did not land ends no call");
  assert.deepEqual(f.lines().map((line) => [line.action, line.target, line.outcome]), [
    ["save_signup_access", "instance_settings", "error"],
    ["save_workspace_creation", "instance_settings", "error"],
    ["deactivate_account", "bob", "error"],
    ["reactivate_account", "bob", "error"],
    ["grant_admin", "ann", "error"],
    ["revoke_admin", "boss", "error"],
  ]);
  assert.doesNotMatch(f.logs.filter((line) => line.includes("save_signup_access")).join("\n"), /@/, "the error line names no address");
  assert.equal(errors.length, 6, errors.join("\n"));
  transaction.mock.restore();

  // The list reads outside a transaction: its failure is answered too.
  f.holdStale(f.user("boss"));
  const select = t.mock.method(f.db, "select", () => { throw new Error("database is locked"); });
  assert.deepEqual(await f.actions.listAccounts({}), { success: false, error: "Couldn't load accounts." });
  select.mock.restore();
  assert.deepEqual(f.row(), before.settings);
  assert.deepEqual(f.db.select().from(schema.users).all(), before.users);
});

// Added by a coverage audit.
// Value: protects=an account action given something that is not an account id is refused as INVALID_INPUT, logged against
// `invalid` rather than the raw input, and changes nothing; a non-admin is still told NOT_INSTANCE_ADMIN first;
// fails_when=the id check goes (an object or an over-long string reaches the query), the log records the raw value, or
// the order of the two checks flips; why_new=every account test passed a valid id; seam=none; no_claim=the page's own ids
test("an account action refuses an input that is not an account id, and logs it as invalid", async (t) => {
  const f = fixture(t);
  const before = f.db.select().from(schema.users).all();
  const calls = [f.actions.deactivateAccount, f.actions.reactivateAccount, f.actions.grantInstanceAdmin, f.actions.revokeInstanceAdmin];
  const inputs = ["", 42, null, undefined, "b".repeat(101), { id: "bob" }];
  for (const call of calls) {
    for (const input of inputs) {
      assert.deepEqual(await call(input), { success: false, code: "INVALID_INPUT", error: "That account can't be changed." }, JSON.stringify(input));
    }
  }
  assert.deepEqual(f.db.select().from(schema.users).all(), before);
  assert.deepEqual(f.evicted, { now: [], later: [] });
  const logged = f.lines();
  assert.equal(logged.length, calls.length * inputs.length);
  assert.ok(logged.every((line) => line.target === "invalid" && line.outcome === "invalid" && line.actor_id === "boss"),
    JSON.stringify(logged.find((line) => line.target !== "invalid" || line.outcome !== "invalid")));

  f.signIn("ann");
  assert.equal((await f.actions.deactivateAccount({ id: "bob" })).code, "NOT_INSTANCE_ADMIN", "who asks is checked first");
  assert.deepEqual([f.lines().at(-1).target, f.lines().at(-1).actor_id, f.lines().at(-1).outcome], ["invalid", "ann", "refused:NOT_INSTANCE_ADMIN"]);
});

// Added by a coverage audit.
// Value: protects=a sign-up save whose shape is wrong says which field and why: too long as "shorten it", a wrong type or a
// missing field as a valid value to choose, and no object at all under the policy; fails_when=the shape errors lose their
// field, a too-long entry is worded as invalid, or a payload with no fields comes back with no field error for the form to
// show; why_new=only one wrong policy was sent; seam=none; no_claim=zod's own messages
test("a sign-up save with the wrong shape names the field and says why", async (t) => {
  const { parseSignupAccess } = loader({})("src/lib/instance-settings-input.ts");
  const TOO_LONG = "That's too long; shorten it";
  const INVALID = "Choose or enter a valid value";
  const errorsFor = (input) => {
    const parsed = parseSignupAccess(input);
    assert.equal(parsed.ok, false, JSON.stringify(input));
    return parsed.fieldErrors;
  };
  for (const nothing of [null, undefined, "open", []]) {
    assert.deepEqual(errorsFor(nothing), { signupPolicy: "Choose who may open an account" }, JSON.stringify(nothing));
  }
  assert.deepEqual(errorsFor(access({
    allowedDomains: [`${"a".repeat(318)}.io`],
    blockedDomains: Array.from({ length: 501 }, (_, i) => `d${i}.io`),
    waitlistUrl: `https://wait.example.com/${"x".repeat(2000)}`,
    signupContact: `${"c".repeat(490)}@corp.example.com`,
  })), { allowedDomains: TOO_LONG, blockedDomains: TOO_LONG, waitlistUrl: TOO_LONG, signupContact: TOO_LONG });
  assert.deepEqual(errorsFor(access({ allowedEmails: "vip@else.example", signupContact: 5, allowedDomains: [7] })),
    { allowedEmails: INVALID, signupContact: INVALID, allowedDomains: INVALID });
  assert.deepEqual(errorsFor({ signupPolicy: "open" }), {
    allowedDomains: INVALID, allowedEmails: INVALID, blockedDomains: INVALID, signupContact: INVALID, waitlistUrl: INVALID,
  });

  const f = fixture(t);
  const before = f.row();
  assert.deepEqual(await f.actions.saveSignupAccess(null), {
    success: false, code: "INVALID_INPUT", error: "Check the fields marked below.", fieldErrors: { signupPolicy: "Choose who may open an account" },
  });
  assert.deepEqual(f.row(), before);
  assert.deepEqual([f.lines().at(-1).outcome, f.lines().at(-1).from, f.lines().at(-1).to], ["invalid", null, null]);
});

// Added by a coverage audit.
// Value: protects=closing the deactivation dialog, by Cancel or after confirming, puts focus back on the Deactivate button that
// opened it, on that row; fails_when=the opener is not remembered, another row's button gets it, or Radix's default focus is not
// prevented; why_new=the section test said no_claim=focus return; seam=none (hooks stubbed); no_claim=the browser's focus ring
test("closing the deactivation dialog returns focus to the button that opened it", async () => {
  const kit = await accountsSectionKit([account(), account({ id: "ann", email: "ann@corp.example.com", name: "Ann" })]);
  const { nodes, textOf, button } = kit;
  const content = () => nodes(kit.tree()).find((n) => n.type === "dialogcontent");
  const footer = (words) => nodes(kit.tree()).find((n) => n.type === "button" && textOf(n) === words);
  const focused = [];
  const opener = (id) => ({ focus: () => focused.push(id) });
  const close = () => {
    let prevented = false;
    content().props.onCloseAutoFocus({ preventDefault: () => { prevented = true; } });
    return prevented;
  };

  button("bob", "deactivate").props.onClick({ currentTarget: opener("bob") });
  footer("Cancel").props.onClick();
  assert.equal(close(), true, "Radix's own focus placement is prevented");
  assert.deepEqual(focused.splice(0), ["bob"]);

  button("ann", "deactivate").props.onClick({ currentTarget: opener("ann") });
  footer("Deactivate account").props.onClick();
  assert.equal(close(), true);
  assert.deepEqual(focused.splice(0), ["ann"], "the row that opened it this time");
});
