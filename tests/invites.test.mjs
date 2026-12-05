import { inviteRecoveryStub } from "./support/invite-recovery-stub.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import ts from "typescript";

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
const owner = { id: "owner", email: "owner@example.com", name: "Olivia Owner" };
const member = { id: "member", email: "member@example.com", name: "Max Member" };
const outsider = { id: "outsider", email: "outsider@example.com", name: "Otto" };

function workspaceDatabase(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-invites-"));
  const previousMode = process.env.NODE_ENV;
  const previousPath = process.env.DATABASE_PATH;
  process.env.NODE_ENV = "development";
  process.env.DATABASE_PATH = path.join(directory, "test.db");

  // Development mode makes the db module apply migrations; restore it right away.
  const { db } = loadSource("src/lib/db/index.ts", { "./schema": schema });
  if (previousMode === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousMode;
  t.after(() => {
    db.$client.close();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });

  db.insert(schema.users).values([owner, member, outsider]).run();
  db.insert(schema.workspaces)
    .values({ id: "ws", name: "Design Team", slug: "design-team", inviteCode: "code123", ownerId: owner.id })
    .run();
  db.insert(schema.workspaceMembers)
    .values([
      { workspaceId: "ws", userId: owner.id, role: "owner" },
      { workspaceId: "ws", userId: member.id, role: "user" },
    ])
    .run();
  return db;
}

function inviteActions(db, { user = owner, send, limits } = {}) {
  const delivered = [];
  // The signed-in account as the session returns it: the stored row.
  const signedIn = user && db.select().from(schema.users).where(eq(schema.users.id, user.id)).get();
  const actions = loadSource("src/actions/invites.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    // Each harness gets its own send windows; pass `limits` to share them across harnesses.
    "@/lib/limits": limits ?? loadSource("src/lib/limits.ts"),
    "@/lib/auth": { getCurrentUser: async () => signedIn },
    "@/lib/email": {
      queueWorkspaceInviteEmail: send || ((params) => { delivered.push(params); }),
    },
  });
  return { ...actions, delivered };
}

test("members can email the join link, and existing members are skipped", async (t) => {
  const db = workspaceDatabase(t);
  const previousUrl = process.env.APP_URL;
  process.env.APP_URL = "https://office.example.com";
  t.after(() => {
    if (previousUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previousUrl;
  });
  const { sendWorkspaceInvites, delivered } = inviteActions(db, { user: member });

  const result = await sendWorkspaceInvites(
    "ws",
    " New@Example.com, owner@example.com\nnew@example.com;second@example.com "
  );

  assert.deepEqual(result, {
    success: true,
    data: {
      sent: ["new@example.com", "second@example.com"],
      alreadyMembers: ["owner@example.com"],
      failed: [],
      notSent: [],
    },
  });
  assert.deepEqual(delivered[0], {
    email: "new@example.com",
    inviterName: "Max Member",
    inviterEmail: "member@example.com",
    workspaceName: "Design Team",
    inviteUrl: "https://office.example.com/join/code123",
  });
});

test("invites require a signed-in member and valid addresses", async (t) => {
  const db = workspaceDatabase(t);

  const anonymous = inviteActions(db, { user: null });
  assert.equal((await anonymous.sendWorkspaceInvites("ws", "a@example.com")).error, "Not authenticated");

  const stranger = inviteActions(db, { user: outsider });
  assert.equal((await stranger.sendWorkspaceInvites("ws", "a@example.com")).error, "Workspace not found");

  const { sendWorkspaceInvites, delivered } = inviteActions(db);
  assert.match((await sendWorkspaceInvites("ws", "a@example.com, not-an-email")).error, /not-an-email/);
  assert.match((await sendWorkspaceInvites("ws", "  ")).error, /at least one/);
  const tooMany = Array.from({ length: 11 }, (_, i) => `p${i}@example.com`).join(",");
  assert.match((await sendWorkspaceInvites("ws", tooMany)).error, /up to 10/);
  assert.equal(delivered.length, 0);
});

test("each user can send at most 30 invites a day, the rest are named with when to retry, and failures give their place back", async (t) => {
  const db = workspaceDatabase(t);
  t.mock.method(console, "warn", () => {});
  const { sendWorkspaceInvites, delivered } = inviteActions(db);
  for (let batch = 0; batch < 3; batch++) {
    const emails = Array.from({ length: 10 }, (_, i) => `b${batch}-${i}@example.com`).join(",");
    assert.equal((await sendWorkspaceInvites("ws", emails)).success, true);
  }
  assert.equal(delivered.length, 30);
  const over = await sendWorkspaceInvites("ws", "one-more@example.com, two-more@example.com");
  assert.equal(over.success, true);
  assert.deepEqual([over.data.sent, over.data.notSent], [[], ["one-more@example.com", "two-more@example.com"]]);
  assert.equal(over.data.limit.code, "INVITE_LIMIT_DAILY");
  assert.ok(over.data.limit.retryAfter > 0 && over.data.limit.retryAfter <= 24 * 3600, String(over.data.limit.retryAfter));
  assert.match(over.data.limit.message, /today/);
  assert.equal(delivered.length, 30, "nothing past the limit is queued");

  const limits = loadSource("src/lib/limits.ts");
  const failing = inviteActions(db, {
    user: member,
    limits,
    send: ({ email }) => {
      if (email === "bounce@example.com") throw new Error("the outbox could not be written");
    },
  });
  t.mock.method(console, "error", () => {});
  const result = await failing.sendWorkspaceInvites("ws", "ok@example.com, bounce@example.com");
  assert.deepEqual(result.data, { sent: ["ok@example.com"], alreadyMembers: [], failed: ["bounce@example.com"], notSent: [] });
  // The failed send gave its place back: 29 more fit, the 30th does not.
  const rest = inviteActions(db, { user: member, limits });
  const batch = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix}${i}@example.com`).join(",");
  for (const [n, prefix] of [[10, "r"], [10, "s"], [9, "t"]]) assert.equal((await rest.sendWorkspaceInvites("ws", batch(n, prefix))).data.notSent.length, 0);
  assert.deepEqual((await rest.sendWorkspaceInvites("ws", "last@example.com")).data.notSent, ["last@example.com"]);
});

// Value: protects=a brand-new account on an open install sends only a few invites, an instance admin has no
// per-account limit, and the install's hourly budget stops everyone; fails_when=the new-account cap applies
// under invite_only too or not at all, admins are limited, or the budget ignores queued mail; why_new=the
// limits are new; seam=none; no_claim=a restart (the per-account windows are in memory, documented)
test("new accounts on an open install send a few invites, admins are not limited, and the install has a budget", async (t) => {
  const db = workspaceDatabase(t);
  t.mock.method(console, "warn", () => {});
  const batch = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix}${i}@example.com`).join(",");
  db.update(schema.users).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(schema.users.id, member.id)).run();

  // Under invite_only (the default) a new account has the ordinary windows.
  assert.equal((await inviteActions(db, { user: member }).sendWorkspaceInvites("ws", batch(8, "a"))).data.notSent.length, 0);

  db.update(schema.instanceSettings).set({ signupPolicy: "open" }).run();
  const fresh = await inviteActions(db, { user: member }).sendWorkspaceInvites("ws", batch(8, "b"));
  assert.equal(fresh.data.sent.length, 5);
  assert.equal(fresh.data.notSent.length, 3);
  assert.equal(fresh.data.limit.code, "INVITE_LIMIT_NEW_ACCOUNT");
  assert.ok(fresh.data.limit.retryAfter > 23 * 3600, "it frees when the account is a day old");

  // An INSTANCE_ADMINS address has no per-account windows.
  const saved = process.env.INSTANCE_ADMINS;
  t.after(() => { if (saved === undefined) delete process.env.INSTANCE_ADMINS; else process.env.INSTANCE_ADMINS = saved; });
  process.env.INSTANCE_ADMINS = "owner@example.com";
  const admin = inviteActions(db, { user: owner });
  for (const prefix of ["c", "d", "e", "f"]) assert.equal((await admin.sendWorkspaceInvites("ws", batch(10, prefix))).data.notSent.length, 0);

  // The install budget counts invite and notification mail queued in the last hour, admins included.
  const budget = process.env.EMAIL_HOURLY_BUDGET;
  t.after(() => { if (budget === undefined) delete process.env.EMAIL_HOURLY_BUDGET; else process.env.EMAIL_HOURLY_BUDGET = budget; });
  process.env.EMAIL_HOURLY_BUDGET = "3";
  for (const [i, kind] of [[1, "invite"], [2, "notification"], [3, "signin"]]) {
    db.insert(schema.mailOutbox).values({ id: `m${i}`, kind, toAddress: `x${i}@example.com`, subject: "s", textBody: "t", createdAt: new Date() }).run();
  }
  db.insert(schema.mailOutbox).values({ id: "old", kind: "invite", toAddress: "old@example.com", subject: "s", textBody: "t", createdAt: new Date(Date.now() - 2 * 3600_000) }).run();
  const budgeted = await admin.sendWorkspaceInvites("ws", "g1@example.com, g2@example.com");
  assert.deepEqual([budgeted.data.sent, budgeted.data.notSent], [["g1@example.com"], ["g2@example.com"]]);
  assert.equal(budgeted.data.limit.code, "INVITE_BUDGET_INSTALL");
});

test("invite emails escape names and reply to the inviter", async () => {
  const queued = [];
  const sent = [];
  const queue = { insert: () => ({ values: (row) => ({ run: () => queued.push(row) }) }) };
  const email = loadSource("src/lib/email/index.ts", {
    "@/lib/db": { db: queue },
    "./smtp.mjs": { sendSmtpMail: async (payload) => { sent.push(payload); } },
  });

  email.queueWorkspaceInviteEmail({
    email: "new@example.com",
    inviterName: "Eve <script>",
    inviterEmail: "eve@example.com",
    workspaceName: "R&D",
    inviteUrl: "https://office.example.com/join/code123",
  }, queue);

  const [row] = queued;
  assert.equal(row.kind, "invite");
  assert.equal(row.toAddress, "new@example.com");
  assert.equal(row.replyTo, "eve@example.com");
  assert.equal(row.subject, "Eve <script> invited you to R&D on Huddle Cafe");
  assert.match(row.htmlBody, /Eve &lt;script&gt;/);
  assert.doesNotMatch(row.htmlBody, /<script>/);
  assert.match(row.htmlBody, /Join R&amp;D/);
  assert.match(row.htmlBody, /href="https:\/\/office\.example\.com\/join\/code123"/);
  assert.match(row.textBody, /https:\/\/office\.example\.com\/join\/code123/);

  // The outbox hands the row to SMTP with the reply-to intact.
  await email.smtpTransport({ to: row.toAddress, replyTo: row.replyTo, subject: row.subject, text: row.textBody, html: row.htmlBody }, new AbortController().signal);
  assert.equal(sent[0].to, "new@example.com");
  assert.equal(sent[0].replyTo, "eve@example.com");
});

// Value: protects=every message goes from the install's sender with its reply-to, and a stalled relay holds a
// send for under a minute on a socket of its own; fails_when=the from address, reply-to, timeouts or per-send
// socket are dropped from src/lib/email/smtp.mjs; why_new=moved from the invite test when the transport moved;
// seam=the injected createTransport; no_claim=a real relay (tests/smtp-transport.test.mjs)
test("the SMTP send uses the install's sender, bounded timeouts and its own socket", async () => {
  const { sendSmtpMail } = await import("../src/lib/email/smtp.mjs");
  const options = [];
  const sent = [];
  const createTransport = (option) => { options.push(option); return { sendMail: async (message) => { sent.push(message); return { response: "250 ok" }; } }; };
  const env = { SMTP_HOST: "smtp.example.org", SMTP_PORT: "587", SMTP_FROM: "noreply@example.com" };
  await sendSmtpMail({ to: "new@example.com", replyTo: "eve@example.com", subject: "s", text: "t", html: null }, new AbortController().signal, { env, createTransport });
  assert.equal(sent[0].from, '"Huddle Cafe" <noreply@example.com>');
  assert.equal(sent[0].replyTo, "eve@example.com");
  assert.equal(sent[0].html, undefined);
  assert.ok(options[0].connectionTimeout <= 30_000 && options[0].greetingTimeout <= 30_000 && options[0].socketTimeout <= 60_000, JSON.stringify(Object.keys(options[0])));
  assert.ok(options[0].socket, "each send has its own socket, which an aborted send destroys");
  assert.equal(options[0].host, "smtp.example.org");
});

// Added by a coverage audit.
// Value: protects=under open sign-up the five-invite cap lifts once an account is a day old; fails_when=the
// age check is dropped or inverted, so every account on an open install is held to five; why_new=the existing
// test only sends from a minute-old account; seam=none; no_claim=the exact moment the cap lifts
test("under open sign-up, an account more than a day old is not held to the new-account cap", async (t) => {
  const db = workspaceDatabase(t);
  t.mock.method(console, "warn", () => {});
  db.update(schema.instanceSettings).set({ signupPolicy: "open" }).run();
  db.update(schema.users).set({ createdAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(schema.users.id, member.id)).run();
  const emails = Array.from({ length: 8 }, (_, i) => `older${i}@example.com`).join(",");
  const result = await inviteActions(db, { user: member }).sendWorkspaceInvites("ws", emails);
  assert.equal(result.data.sent.length, 8);
  assert.deepEqual(result.data.notSent, []);
  assert.equal(result.data.limit, undefined);
});

// Added by a coverage audit.
// Value: protects=the daily window slides: a send frees exactly a day after it was made, and the retry time
// says so to the second; fails_when=old sends are never pruned, the window is longer or shorter than a day,
// or retryAfter is computed from the wrong send; why_new=the existing test only checks retryAfter is under a
// day; seam=none (reserveInvites takes `now`); no_claim=behaviour across a process restart
test("an account's daily invites free up a day after they were sent", () => {
  const { reserveInvites } = loadSource("src/lib/limits.ts");
  const account = { id: "slider", createdAt: new Date(0), isInstanceAdmin: false };
  const at = (now) => ({ signupPolicy: "invite_only", budgetTimes: [], now, env: {} });
  const start = Date.parse("2026-01-01T00:00:00Z");
  const day = 24 * 3600_000;
  assert.deepEqual(reserveInvites(account, 30, at(start)), { reserved: 30, limit: null });
  assert.deepEqual(reserveInvites(account, 1, at(start + day - 1000)), { reserved: 0, limit: { code: "INVITE_LIMIT_DAILY", retryAfter: 1 } });
  assert.deepEqual(reserveInvites(account, 30, at(start + day)), { reserved: 30, limit: null });
});

// Added by a coverage audit.
// Value: protects=an empty or invalid EMAIL_HOURLY_BUDGET means the documented 500, and a spent budget says to
// retry when enough of its mail is an hour old; fails_when=an invalid value becomes NaN and every invite is
// refused, the default drifts from PRODUCTION.md, or the budget's retryAfter ignores when its mail was
// queued; why_new=the existing test only sets a valid budget and never reads retryAfter; seam=none (env and
// now are parameters); no_claim=that the deploy check refuses bad values
test("EMAIL_HOURLY_BUDGET falls back to 500 when empty or invalid, and a spent budget frees as its mail ages", () => {
  const { emailHourlyBudget, reserveInvites } = loadSource("src/lib/limits.ts");
  for (const value of [undefined, "", "  ", "lots", "0", "-3", "2.5"]) {
    assert.equal(emailHourlyBudget({ EMAIL_HOURLY_BUDGET: value }), 500, String(value));
  }
  assert.equal(emailHourlyBudget({ EMAIL_HOURLY_BUDGET: "40" }), 40);
  const admin = { id: "admin", createdAt: new Date(0), isInstanceAdmin: true };
  const now = Date.parse("2026-01-01T12:00:00Z");
  const queued = Array(499).fill(now - 50 * 60_000);
  assert.deepEqual(
    reserveInvites(admin, 3, { signupPolicy: "invite_only", budgetTimes: queued, now, env: { EMAIL_HOURLY_BUDGET: "lots" } }),
    { reserved: 1, limit: { code: "INVITE_BUDGET_INSTALL", retryAfter: 600 } },
    "the two not sent need two places: the 499 queued 50 minutes ago free in 10",
  );
});

// Value: protects=the retry time a sender is given is when all the addresses not sent could go; fails_when=it
// names a limit that frees sooner while another still stops them, or it counts until one place frees when
// several are needed; why_new=review found both; seam=none (now and the budget's times are parameters);
// no_claim=that the install budget stays free for others in the meantime
test("the retry time is when every address not sent could go, under every limit that stopped them", () => {
  const { reserveInvites } = loadSource("src/lib/limits.ts");
  const start = Date.parse("2026-01-01T00:00:00Z");
  const hour = 3600_000;
  const at = (now, budgetTimes = []) => ({ signupPolicy: "invite_only", budgetTimes, now, env: {} });

  const both = { id: "both", createdAt: new Date(0), isInstanceAdmin: false };
  reserveInvites(both, 30, at(start));
  const late = start + 24 * hour - 30_000;
  assert.deepEqual(
    reserveInvites(both, 1, at(late, Array(500).fill(late - 60_000))),
    { reserved: 0, limit: { code: "INVITE_BUDGET_INSTALL", retryAfter: 3540 } },
    "the day frees in 30 seconds, but the install budget only in 59 minutes",
  );

  const many = { id: "many", createdAt: new Date(0), isInstanceAdmin: false };
  reserveInvites(many, 10, at(start));
  reserveInvites(many, 20, at(start + 12 * hour));
  assert.deepEqual(
    reserveInvites(many, 15, at(start + 20 * hour)),
    { reserved: 0, limit: { code: "INVITE_LIMIT_DAILY", retryAfter: 16 * 3600 } },
    "15 places free only once the second batch, sent at hour 12, is a day old",
  );
});

// Added by a coverage audit.
// Value: protects=the invite form names who a limit stopped, says when to retry in words, and keeps the unsent
// and failed addresses in the box (clearing it when all went); fails_when=retryIn rounds or pluralises wrong,
// the limit message or the not-sent list is dropped, or the box is cleared or keeps sent addresses;
// why_new=no test renders InvitePeople; seam=none (hooks and the action stubbed at module edges);
// no_claim=styling or the copy buttons
test("the invite form says who a limit stopped and when to retry, and keeps them in the box", async () => {
  const React = (await import("react")).default;
  const { loader } = await import("./support/source-loader.mjs");
  const element = (tag) => {
    const Stub = ({ children, ...props }) => React.createElement(tag, props, children);
    Stub.displayName = `Stub(${tag})`;
    return Stub;
  };
  const nodes = (tree) => (Array.isArray(tree) ? tree.flatMap(nodes) : React.isValidElement(tree) ? [tree, ...nodes(tree.props.children)] : []);
  const textOf = (tree) => (Array.isArray(tree) ? tree.map(textOf).join("") : typeof tree === "string" ? tree : React.isValidElement(tree) ? textOf(tree.props.children) : "");

  const slots = [];
  let slot = 0;
  let tree = null;
  let answer = null;
  const render = () => { slot = 0; tree = InvitePeople({ workspaceId: "ws", inviteCode: "code123" }); };
  const { InvitePeople } = loader({
    "@/components/app-origin": { useAppOrigin: () => "https://office.example.com" }, 
    react: {
      ...React,
      useState: (initial) => {
        const here = slot++;
        if (slots.length <= here) slots[here] = initial;
        return [slots[here], (next) => { slots[here] = typeof next === "function" ? next(slots[here]) : next; render(); }];
      },
      useRef: (initial) => {
        const here = slot++;
        if (slots.length <= here) slots[here] = { current: initial };
        return slots[here];
      },
      useSyncExternalStore: (_subscribe, _client, server) => server(),
    },
    "@/components/workspace/invite-recovery-provider": inviteRecoveryStub(), "@/actions/invites": { beginWorkspaceInviteRequest: async () => ({ success: true, data: { operationId: "server-issued-operation" } }), sendWorkspaceInvites: async () => answer },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/input": { Input: element("input") },
    "lucide-react": new Proxy({}, { get: () => () => null }),
  })("src/components/workspace/invite-people.tsx");
  render();

  const box = () => nodes(tree).find((node) => node.props.id === "invite-emails");
  const shown = (className) => nodes(tree).filter((node) => node.type === "p" && node.props.className === className).map(textOf);
  const send = async (data) => {
    answer = { success: true, data: { sent: [], alreadyMembers: [], failed: [], notSent: [], ...data } };
    box().props.onChange({ target: { value: "typed@example.com" } });
    await nodes(tree).find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  };
  const daily = (retryAfter) => ({ code: "INVITE_LIMIT_DAILY", message: "You've sent as many invites as you can today.", retryAfter });

  await send({ sent: ["a@example.com"], failed: ["f@example.com"], notSent: ["n1@example.com", "n2@example.com"], limit: daily(61) });
  assert.deepEqual(shown("text-sm text-open"), ["Invite on its way to a@example.com."]);
  assert.deepEqual(shown("text-sm text-shut"), [
    "Couldn't send to f@example.com. Try again or share the link.",
    "You've sent as many invites as you can today. Not sent: n1@example.com, n2@example.com. Try again in 2 minutes, or share the link.",
  ]);
  assert.equal(box().props.value, "n1@example.com, n2@example.com, f@example.com");

  for (const [seconds, words] of [[60, "in 1 minute,"], [3540, "in 59 minutes,"], [3600, "in about 1 hour,"], [5 * 3600 - 100, "in about 5 hours,"]]) {
    await send({ notSent: ["n@example.com"], limit: daily(seconds) });
    assert.ok(shown("text-sm text-shut")[0].includes(`Try again ${words}`), `${seconds}s: ${shown("text-sm text-shut")[0]}`);
  }

  await send({ sent: ["all@example.com"] });
  assert.deepEqual(shown("text-sm text-shut"), []);
  assert.equal(box().props.value, "");
});

// Value: protects=names in invite mail are plain text without links and at most 60 characters, since the
// sender types them and the mail goes from this install's domain; fails_when=a URL or bare domain in a name
// or workspace reaches the subject or body, or a name runs on; why_new=the plan's invite-mail rule was
// not built; seam=none; no_claim=every way to write a link (spelled-out domains get through)
test("invite mail shows names without links and cut to 60 characters", () => {
  const queued = [];
  const queue = { insert: () => ({ values: (row) => ({ run: () => queued.push(row) }) }) };
  const email = loadSource("src/lib/email/index.ts", {
    "@/lib/db": { db: queue },
    "./smtp.mjs": { sendSmtpMail: async () => {} },
  });
  email.queueWorkspaceInviteEmail({
    email: "new@example.com",
    inviterName: "Claim your prize at https://evil.example/win or www.evil.example now",
    inviterEmail: "eve@example.com",
    workspaceName: `Visit evil.example/login ${"x".repeat(80)}`,
    inviteUrl: "https://office.example.com/join/code123",
  });
  const [row] = queued;
  for (const part of [row.subject, row.textBody.split("\n\nJoin here")[0], row.htmlBody.split("<a href")[0]]) {
    assert.doesNotMatch(part, /evil\.example/, part);
  }
  assert.match(row.subject, /^Claim your prize at or now invited you to Visit x+… on Huddle Cafe$/);
  assert.equal(Array.from(row.subject.match(/to (.*) on Huddle Cafe$/)[1]).length, 60);
  assert.equal(email.inviteDisplayName("https://only.example", "Someone"), "Someone", "a name that was only a link falls back");
  // An account's default name is its address's local part; its dots read as spaces, not as a domain.
  email.queueWorkspaceInviteEmail({
    email: "new@example.com",
    inviterName: "john.smith",
    inviterEmail: "john.smith@example.com",
    workspaceName: "Acme",
    inviteUrl: "https://office.example.com/join/code123",
  });
  assert.equal(queued[1].subject, "john smith invited you to Acme on Huddle Cafe");
  // Added by a coverage audit.
  // Value: protects=the 60-character cut counts characters, not UTF-16 units, cuts only past 60 and leaves no
  // space before the ellipsis; fails_when=a 60-character name gets cut (>= for >), an emoji is split into a lone
  // surrogate, or the cut ends " …"; why_new=only a cut ASCII name was checked; seam=none; no_claim=grapheme
  // clusters (a ZWJ emoji may still be cut between its parts)
  for (const [name, shown] of [
    ["a".repeat(60), "a".repeat(60)],
    ["a".repeat(61), `${"a".repeat(59)}…`],
    [`${"a".repeat(58)} bcd`, `${"a".repeat(58)}…`],
    ["😀".repeat(60), "😀".repeat(60)],
    ["😀".repeat(61), `${"😀".repeat(59)}…`],
  ]) {
    assert.equal(email.inviteDisplayName(name, "x"), shown, `${Array.from(name).length} characters`);
  }
  for (const name of ["Dr. Smith", "Acme Inc.", "St. Louis Team", "R&D", "Équipe Zoë", "東京チーム", "ﾃｽﾄ", "می\u200cخواهم", "👨\u200d👩\u200d👧 team"]) {
    assert.equal(email.inviteDisplayName(name, "x"), name);
  }
});

// Value: protects=the invite-mail link filter against domains it would otherwise miss; fails_when=a domain
// written after an underscore, in another script, with a full-width or ideographic dot, split by a
// zero-width character or reversed by a bidi override reaches the mail; why_new=review found each of these
// passing; seam=none; no_claim=spelled-out domains ("evil dot com")
test("invite mail names lose domains in any script and invisible characters", () => {
  const email = loadSource("src/lib/email/index.ts", {
    "@/lib/db": { db: {} },
    "./smtp.mjs": { sendSmtpMail: async () => {} },
  });
  for (const name of [
    "Visit _evil.com",
    "x_evil.com/login",
    "Visit пример.рф now",
    "evil\uff0ecom",
    "evil\u3002com",
    "ev\u200bil.com",
    "\u202emoc.1live",
    "ftp://evil.example",
    "Visit www.\u{1f4a9}.la now",
    "\u{1f4a9}.la",
  ]) {
    const shown = email.inviteDisplayName(name, "x");
    assert.doesNotMatch(shown, /evil|live|пример|рф|\.la|[\u200b\u202e]/u, `${JSON.stringify(name)} became ${JSON.stringify(shown)}`);
  }
  assert.equal(email.inviteDisplayName("Visit пример.рф now", "x"), "Visit now");
  // A name written as a domain loses it too (the accepted cost): what is left shows, or the fallback.
  assert.equal(email.inviteDisplayName("Booking.com team", "a workspace"), "team");
  assert.equal(email.inviteDisplayName("Acme.io", "a workspace"), "a workspace");
  // Added by a coverage audit.
  // Value: protects=a name without a link still loses control characters and bidi or zero-width formatting
  // before it reaches the subject; fails_when=the control-character pass is dropped (NUL, BEL, NEL are not \s,
  // so the split keeps them) or only link words are cleaned; why_new=every invisible character above sat in a
  // dropped link word; seam=none; no_claim=lookalike letters
  assert.equal(email.inviteDisplayName("Eve\u0000\u0007\u0085Mallory", "x"), "Eve Mallory");
  assert.equal(email.inviteDisplayName("‮Eve​ Smith⁦", "x"), "Eve Smith");
});

// Added by a coverage audit.
// Value: protects=requests sent at once from one account (a double submit, two tabs) together stay within the
// day's 30; fails_when=the windows are checked, then awaited, then recorded (as persisting them, a TODOS.md
// item, would invite), so each request sees the full allowance; why_new=every other test sends one request at
// a time; seam=none; no_claim=several processes, which the app does not run
test("invite requests sent at once from one account still stop at the day's 30", async (t) => {
  const db = workspaceDatabase(t);
  t.mock.method(console, "warn", () => {});
  const { sendWorkspaceInvites, delivered } = inviteActions(db);
  const batch = (prefix) => Array.from({ length: 10 }, (_, i) => `${prefix}${i}@example.com`).join(",");
  const results = await Promise.all(["p", "q", "r", "s"].map((prefix) => sendWorkspaceInvites("ws", batch(prefix))));
  assert.equal(delivered.length, 30);
  assert.equal(results.reduce((total, result) => total + result.data.sent.length, 0), 30);
  assert.deepEqual(results.flatMap((result) => result.data.notSent).length, 10);
  assert.ok(results.every((result) => result.data.notSent.length === 0 || result.data.limit.code === "INVITE_LIMIT_DAILY"));
});
