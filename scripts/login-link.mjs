// Print a single-use sign-in link for an instance admin, valid 15 minutes,
// for the first sign-in on a new install or an admin locked out of mail:
//
//   node scripts/login-link.mjs [--email <admin address>] [--json]
//
// In production it runs in the app container (the CLI's `login-link`):
//
//   docker compose exec app node scripts/login-link.mjs
//
// The link is an ordinary sign-in link (the magic_links table), redeemed at
// /auth/verify like one from an email, so deactivation and the sign-up rules
// apply there: an INSTANCE_ADMINS address with no account yet gets one on first
// use. Only an INSTANCE_ADMINS address can get a link; without --email it is
// the first one. The link goes to stdout and nowhere else, never to a log.
//
// Exit codes: 0 printed; 1 refused (a deactivated account, no database); 2 usage
// or a setting (INSTANCE_ADMINS, APP_URL).
import Database from "better-sqlite3";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { nanoid } from "nanoid";
import { parseInstanceAdmins } from "../src/lib/instance.mjs";

export const LINK_VALID_MS = 15 * 60 * 1000;

export class LoginLinkError extends Error {
  constructor(exit, code, message) {
    super(message);
    this.exit = exit;
    this.code = code;
  }
}

function parseArgs(argv) {
  const args = { email: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") args.json = true;
    else if (argv[i] === "--email" && argv[i + 1] !== undefined) args.email = argv[++i];
    // Not echoed: a stray argument may be an address.
    else throw new LoginLinkError(2, "LOGIN_LINK_USAGE", `unexpected argument (number ${i + 1}). Usage: node scripts/login-link.mjs [--email <admin address>] [--json]`);
  }
  return args;
}

/**
 * Write a link for `email` (or the first INSTANCE_ADMINS address) and return
 * { url, email, expiresAt }. Throws LoginLinkError.
 */
export function createLoginLink({ email = null, env = process.env, dbPath = env.DATABASE_PATH || "./data/huddlecafe.db", now = new Date() } = {}) {
  const admins = parseInstanceAdmins(env.INSTANCE_ADMINS);
  if (admins.length === 0) throw new LoginLinkError(2, "LOGIN_LINK_NO_ADMINS", "INSTANCE_ADMINS names nobody, so there is no admin to sign in.");
  const address = email === null ? admins[0] : String(email).trim().toLowerCase();
  if (!admins.includes(address)) throw new LoginLinkError(2, "LOGIN_LINK_NOT_ADMIN", "that address is not in INSTANCE_ADMINS; a sign-in link from here is only for instance admins.");
  const appUrl = String(env.APP_URL ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^/]+$/.test(appUrl)) throw new LoginLinkError(2, "LOGIN_LINK_APP_URL", "APP_URL is not set to the install's address (https:// plus APP_DOMAIN).");
  if (!fs.existsSync(dbPath)) throw new LoginLinkError(1, "LOGIN_LINK_NO_DATABASE", `there is no database at ${dbPath} yet; start the app once so it creates it.`);

  const sqlite = new Database(dbPath, { fileMustExist: true });
  try {
    const account = sqlite.prepare("SELECT status FROM users WHERE email = ?").get(address);
    if (account?.status === "deactivated") throw new LoginLinkError(1, "LOGIN_LINK_DEACTIVATED", "that admin's account is deactivated; reactivate it first (docs/OPERATIONS.md#instance-settings).");
    const token = nanoid(32);
    const expiresAt = new Date(now.getTime() + LINK_VALID_MS);
    // Drizzle's timestamp columns hold whole seconds.
    sqlite.prepare("INSERT INTO magic_links (id, email, token, redirect, invite_code, expires_at, used, created_at) VALUES (?, ?, ?, NULL, NULL, ?, 0, ?)")
      .run(nanoid(), address, token, Math.floor(expiresAt.getTime() / 1000), Math.floor(now.getTime() / 1000));
    return { url: `${appUrl}/auth/verify?token=${token}`, email: address, expiresAt };
  } finally {
    sqlite.close();
  }
}

function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const link = createLoginLink({ email: args.email });
    const until = link.expiresAt.toISOString().slice(11, 16);
    if (args.json) console.log(JSON.stringify({ url: link.url, email: link.email, expires_at: link.expiresAt.toISOString() }));
    else {
      console.log(link.url);
      console.error(`Sign-in link for ${link.email}, valid until ${until} UTC, once.`);
    }
  } catch (error) {
    if (!(error instanceof LoginLinkError)) throw error;
    console.error(`error[${error.code}]: ${error.message}`);
    process.exitCode = error.exit;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
