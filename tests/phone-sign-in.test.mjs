import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { loader } from "./support/source-loader.mjs";

// Value: protects=the sign-in mail leads with the code, so a phone's notification shows it, and says the iPhone app
// needs the code, while a link from before codes reads as before; fails_when=the code is missing, buried after the
// link, or anything but six digits reaches the HTML; why_new=the installed iPhone app cannot use the link;
// seam=a fake outbox; no_claim=how mail apps render it
test("the sign-in mail leads with the code and says the iPhone app needs it", (t) => {
  const saved = process.env.APP_URL;
  t.after(() => { if (saved === undefined) delete process.env.APP_URL; else process.env.APP_URL = saved; });
  process.env.APP_URL = "https://office.acme.io";
  const queued = [];
  const queue = { insert: () => ({ values: (row) => ({ run: () => queued.push(row) }) }) };
  const email = loader({ "@/lib/db": { db: queue }, "./smtp.mjs": { sendSmtpMail: async () => {} } })("src/lib/email/index.ts");

  email.queueMagicLinkEmail({ email: "me@acme.io", token: "t0k3n", code: "042817" }, queue);
  const [mail] = queued;
  assert.match(mail.textBody, /^Your Huddle Cafe sign-in code is 042817\./, "the code is the first thing a notification shows");
  assert.match(mail.textBody, /^https:\/\/office\.acme\.io\/auth\/verify\?token=t0k3n$/m, "the link is still there");
  assert.match(mail.textBody, /In the Huddle Cafe app on an iPhone, type the code: the link signs in your browser, not the app\./);
  assert.match(mail.htmlBody, />042817</);
  assert.ok(mail.htmlBody.indexOf("042817") < mail.htmlBody.indexOf("auth/verify"), "the code comes before the button");

  queued.length = 0;
  email.queueMagicLinkEmail({ email: "me@acme.io", token: "t0k3n", code: "<b>1</b>" }, queue);
  email.queueMagicLinkEmail({ email: "me@acme.io", token: "t0k3n" }, queue);
  for (const old of queued) {
    assert.doesNotMatch(old.htmlBody, /<b>1<\/b>|sign-in code/, "only six digits ever reach the mail");
    assert.match(old.textBody, /^You asked for a sign-in link for Huddle Cafe\./);
  }
});

/** localStorage, on a map, for the remembered address. */
function storage(t, { refuse = false } = {}) {
  const map = new Map();
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const fail = () => { throw new Error("SecurityError"); };
  Object.defineProperty(globalThis, "localStorage", {
    value: refuse ? { getItem: fail, setItem: fail, removeItem: fail }
      : { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), removeItem: (key) => map.delete(key) },
    configurable: true, writable: true,
  });
  t.after(() => { if (saved) Object.defineProperty(globalThis, "localStorage", saved); else delete globalThis.localStorage; });
  return map;
}

// Value: protects=the code box comes back when an iPhone restarts the app while the person reads their mail, for as
// long as the code lasts, and goes after sign-in; fails_when=the address is forgotten on a restart, kept past the
// code, or a refusing window breaks the sign-in screen; why_new=as above; seam=a stand-in localStorage;
// no_claim=iOS's own restarts
test("the address a code went to is kept for fifteen minutes, then forgotten", (t) => {
  const map = storage(t);
  const { readPending, writePending, PENDING_KEY } = loader({})("src/lib/sign-in-pending.ts");
  const at = 1_800_000_000_000;
  const pending = { email: "me@acme.io", at, redirect: "/join/team", resent: true };
  writePending(pending);
  assert.deepEqual(readPending(at + 14 * 60_000), pending, "restoring does not reset the clock");
  assert.equal(readPending(at + 15 * 60_000), null, "the code has expired");
  assert.equal(map.has(PENDING_KEY), false, "an expired request no longer stores an invite");
  writePending(pending);
  assert.equal(readPending(at - 60_000), null, "a clock set back does not keep it");
  writePending(pending);
  writePending(null);
  assert.equal(map.has(PENDING_KEY), false, "signing in forgets it");
  map.set(PENDING_KEY, JSON.stringify({ email: "me@acme.io", at, redirect: "//example.com" }));
  assert.equal(readPending(at).redirect, null, "never follow an external destination from storage");
  map.set(PENDING_KEY, "{not json");
  assert.equal(readPending(at), null);

  storage(t, { refuse: true });
  const again = loader({})("src/lib/sign-in-pending.ts");
  assert.doesNotThrow(() => again.writePending(pending));
  assert.equal(again.readPending(), null);
});

/** Call function components until only host elements are left: a client component under stubbed hooks. */
function expand(node) {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== "object" || !("type" in node)) return node;
  if (typeof node.type === "function") return expand(node.type(node.props));
  if (typeof node.type === "symbol") return expand(node.props.children);
  return { ...node, props: { ...node.props, children: expand(node.props.children) } };
}
const textOf = (node) => (Array.isArray(node) ? node.map(textOf).join("") : node && typeof node === "object" ? textOf(node.props.children) : node == null || node === false ? "" : String(node));
const nodes = (node) => (Array.isArray(node) ? node.flatMap(nodes) : node && typeof node === "object" ? [node, ...nodes(node.props.children)] : []);

/**
 * The link page with stubbed hooks: every effect runs as it mounts, and a
 * stand-in fetch counts what is sent.
 */
function verifyPage(t, token) {
  const asked = [];
  const pushed = [];
  const saved = { fetch: globalThis.fetch, document: Object.getOwnPropertyDescriptor(globalThis, "document") };
  globalThis.fetch = async (...args) => { asked.push(args); return { json: async () => ({ success: true, redirect: "/workspace/team" }) }; };
  Object.defineProperty(globalThis, "document", { value: { cookie: "" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.fetch = saved.fetch;
    if (saved.document) Object.defineProperty(globalThis, "document", saved.document); else delete globalThis.document;
  });
  const element = (tag) => function Element({ children, ...props }) { return React.createElement(tag, props, children); };
  const effects = [];
  const { default: VerifyPage } = loader({
    react: { ...React, useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}], useEffect: (run) => { effects.push(run()); } },
    "next/navigation": { useSearchParams: () => ({ get: () => token }), useRouter: () => ({ push: (to) => pushed.push(to) }) },
    "next/link": element("a"),
    "lucide-react": new Proxy({}, { get: () => () => null }),
    "@/components/ui/button": { Button: element("button") },
    "@/components/auth-shell": { AuthShell: element("main"), AuthTitle: element("h1"), AuthNote: element("p") },
  })("src/app/auth/verify/page.tsx");
  const tree = expand(VerifyPage());
  return { tree, text: textOf(tree).replace(/\s+/g, " "), asked, pushed };
}

// Value: protects=opening a sign-in link spends nothing until the person taps Sign in, so a mail scanner or a second
// load cannot use it up; the tap sends the link once; an iPhone app user is told to type the code; fails_when=the page
// redeems while it mounts, the button sends nothing or sends twice, or the note is dropped; why_new=links read
// "expired" on phones; seam=stubbed hooks (every effect run), a stand-in fetch; no_claim=real scanners
test("a sign-in link waits for a tap, sends once on it, and points an iPhone app user to the code", async (t) => {
  const page = verifyPage(t, "t0k3n");
  assert.deepEqual(page.asked, [], "nothing is sent while the page mounts, its effects included");
  assert.match(page.text, /Sign in to Huddle Cafe.*This signs you in in this browser\..*Sign in/);
  assert.match(page.text, /Using the Huddle Cafe app on an iPhone\? Type the six-digit code from the email in the app instead/);
  const buttons = nodes(page.tree).filter((node) => node.type === "button");
  assert.equal(buttons.length, 1);
  buttons[0].props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.asked.length, 1, "the tap sends the link");
  assert.deepEqual([page.asked[0][0], JSON.parse(page.asked[0][1].body)], ["/api/auth/verify", { token: "t0k3n" }]);
  assert.deepEqual(page.pushed, ["/workspace/team"]);

  const empty = verifyPage(t, null);
  assert.match(empty.text, /That link did not work.*This link has no sign-in code in it\./);
  assert.deepEqual(empty.asked, []);
});

// Value: protects=the app checks who is signed in as it starts (which renews the sign-in on an iPhone app opened from
// scratch, with no focus event) and forgets a pending sign-in address, so the next person never sees it;
// fails_when=only focus and visibility check, or the address outlives the sign-in; why_new=found in review;
// seam=stub React effect, storage and action
test("the app checks the sign-in as it starts and forgets the pending address", async (t) => {
  const map = storage(t);
  map.set("huddlecafe.signin-email", JSON.stringify({ email: "previous@acme.io", at: Date.now() }));
  const saved = { document: Object.getOwnPropertyDescriptor(globalThis, "document"), window: Object.getOwnPropertyDescriptor(globalThis, "window") };
  const listen = { addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(globalThis, "document", { value: { ...listen, visibilityState: "visible" }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "window", { value: { ...listen }, configurable: true, writable: true });
  t.after(() => { for (const [name, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, name, d); else delete globalThis[name]; } });
  let checks = 0;
  const { SessionWatcher } = loader({
    react: { ...React, useEffect: (run) => { run(); } },
    "@/actions/auth": { checkAuthStatus: async () => { checks++; return { authenticated: true, userId: "me" }; } },
  })("src/components/session-watcher.tsx");
  SessionWatcher({ userId: "me" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 1, "checked once on start");
  assert.equal(map.has("huddlecafe.signin-email"), false, "the pending address is gone");
});
