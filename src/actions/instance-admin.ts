"use server";

import { randomBytes } from "node:crypto";
import { and, count, desc, eq, inArray, max, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { instanceSettings, sessions, userPresence, users, type User } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { memberWorkspaces, workspaceNamesByMember, workspaceNamesByOwner } from "@/lib/access";
import { envInstanceAdmins, isInstanceAdmin } from "@/lib/instance-admins";
import { deactivationRefusal, signOutEverywhere, storedAdminCondition, wouldLeaveNoAdmin } from "@/lib/db/account-state";
import { clearInstanceSettingsCache, readInstanceSettings, type WorkspaceCreation } from "@/lib/instance-settings";
import { parseSignupAccess, type FieldErrors, type SignupAccess } from "@/lib/instance-settings-input";
import { logInstanceAdminAction, type InstanceAdminAction } from "@/lib/instance-admin-log";
import { escapeLike } from "@/lib/signup";
import { disconnectFromWorkspaceRooms, scheduleFollowUpDisconnects } from "@/lib/livekit/eviction";

/**
 * The Instance settings page's actions (/admin): the install's sign-up rules
 * and workspace creation, and its accounts. Every one answers only a signed-in,
 * active instance admin (`isInstanceAdmin`), checked again inside the writing
 * transaction, and every change, refused or not, writes one JSON log line
 * (src/lib/instance-admin-log.ts).
 */

export type InstanceAdminCode =
  /** The caller is not a signed-in, active instance admin. */
  | "NOT_INSTANCE_ADMIN"
  /** The input did not pass validation; `fieldErrors` says where. */
  | "INVALID_INPUT"
  | "ACCOUNT_NOT_FOUND"
  /** Nobody deactivates their own account. */
  | "SELF_PROTECTED"
  /** An INSTANCE_ADMINS address: not deactivated, and its admin status is the variable's alone. */
  | "ADMIN_PROTECTED"
  /** With INSTANCE_ADMINS empty (development), the last active stored admin stays one. */
  | "LAST_ADMIN"
  /** The settings this form loaded have changed since: saving would silently undo someone else's change. */
  | "STALE_SETTINGS";

export type InstanceAdminResult<T = void> = {
  success: boolean;
  data?: T;
  error?: string;
  code?: InstanceAdminCode;
  fieldErrors?: FieldErrors;
};

/** Why an account is an instance admin: INSTANCE_ADMINS, a stored grant, or the development bootstrap. */
export type AdminSource = "env" | "granted" | "bootstrap";

export type InstanceAccount = {
  id: string;
  email: string;
  name: string;
  status: "active" | "deactivated";
  /** Why it is (or, deactivated, would be) an instance admin; null when it is not. */
  admin: AdminSource | null;
  /** How many workspaces it belongs to, and the first few by name. */
  workspaces: { count: number; names: string[] };
  /** How many workspaces it owns, and the first few by name: deactivated, nobody can hand them over. */
  owns: { count: number; names: string[] };
  createdAt: string;
  /** The later of its last presence heartbeat and its newest sign-in; null when neither exists. */
  lastActiveAt: string | null;
  deactivatedAt: string | null;
  /** Why the page offers no action on this row: it is the caller, or an INSTANCE_ADMINS address. */
  locked: "self" | "env" | null;
};

export type AccountFilter = "all" | "deactivated" | "admins";

export type AccountPage = {
  accounts: InstanceAccount[];
  total: number;
  page: number;
  pageSize: number;
};

const ACCOUNTS_PER_PAGE = 50;
const NAMES_SHOWN = 3;

const NOT_ADMIN = {
  success: false,
  code: "NOT_INSTANCE_ADMIN",
  error: "Only this install's administrators can do this.",
} as const satisfies InstanceAdminResult;

const MESSAGES: Record<Exclude<InstanceAdminCode, "NOT_INSTANCE_ADMIN" | "INVALID_INPUT">, string> = {
  ACCOUNT_NOT_FOUND: "That account no longer exists. Reload the list.",
  SELF_PROTECTED: "You can't deactivate your own account.",
  ADMIN_PROTECTED: "This address is in INSTANCE_ADMINS, so only that setting changes it.",
  LAST_ADMIN: "This is the last instance admin. Make someone else an admin first.",
  STALE_SETTINGS: "Someone changed these settings after you opened this page. Reload to see them, then make your change again.",
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Store = Pick<typeof db, "select">;

/** The signed-in instance admin, or null. getCurrentUser already turns away a deactivated account. */
async function signedInAdmin(): Promise<{ user: User | null; admin: User | null }> {
  const user = await getCurrentUser();
  return { user, admin: user && isInstanceAdmin(user) ? user : null };
}

/** The caller is still an active instance admin, read inside the writing transaction. */
function stillAdmin(tx: Store, actorId: string): boolean {
  const row = tx.select().from(users).where(eq(users.id, actorId)).get();
  return Boolean(row && isInstanceAdmin(row));
}

function refusal<T>(code: Exclude<InstanceAdminCode, "NOT_INSTANCE_ADMIN" | "INVALID_INPUT">): InstanceAdminResult<T> {
  return { success: false, code, error: MESSAGES[code] };
}

/** Why `user` is an instance admin, ignoring whether the account is active. */
function adminSource(user: Pick<User, "email" | "instanceAdminSource">, env: ReadonlySet<string>): AdminSource | null {
  if (env.has(user.email.trim().toLowerCase())) return "env";
  if (user.instanceAdminSource === "granted") return "granted";
  if (user.instanceAdminSource === "bootstrap" && process.env.NODE_ENV === "development") return "bootstrap";
  return null;
}

/** The accounts page's rows for these accounts, in the order given. */
function accountRows(store: Store, rows: User[], actorId: string): InstanceAccount[] {
  const ids = rows.map((row) => row.id);
  const env = envInstanceAdmins();
  const names = workspaceNamesByMember(store, ids);
  const owned = workspaceNamesByOwner(store, ids);
  // "Last active" is the best signal kept: the presence heartbeat an open tab
  // writes every 30 seconds (user_presence.last_seen_at; signing out deletes
  // it) or, when that is gone, the newest sign-in (sessions.created_at).
  const seen = new Map<string, number>();
  const later = (id: string, at: Date | null) => {
    if (at && at.getTime() > (seen.get(id) ?? 0)) seen.set(id, at.getTime());
  };
  if (ids.length > 0) {
    for (const row of store.select({ id: userPresence.userId, at: userPresence.lastSeenAt }).from(userPresence)
      .where(inArray(userPresence.userId, ids)).all()) later(row.id, row.at);
    for (const row of store.select({ id: sessions.userId, at: max(sessions.createdAt) }).from(sessions)
      .where(inArray(sessions.userId, ids)).groupBy(sessions.userId).all()) later(row.id, row.at);
  }
  return rows.map((row) => {
    const admin = adminSource(row, env);
    const memberOf = names.get(row.id) ?? [];
    const owns = owned.get(row.id) ?? [];
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      status: row.status,
      admin,
      workspaces: { count: memberOf.length, names: memberOf.slice(0, NAMES_SHOWN) },
      owns: { count: owns.length, names: owns.slice(0, NAMES_SHOWN) },
      createdAt: row.createdAt.toISOString(),
      lastActiveAt: seen.has(row.id) ? new Date(seen.get(row.id)!).toISOString() : null,
      deactivatedAt: row.deactivatedAt ? row.deactivatedAt.toISOString() : null,
      locked: row.id === actorId ? "self" : admin === "env" ? "env" : null,
    };
  });
}

/** The settings row as it is saved, created closed when it has gone missing. */
function saveSettings(tx: Transaction, set: Partial<typeof instanceSettings.$inferInsert>): void {
  const now = new Date();
  tx.insert(instanceSettings)
    .values({ id: 1, installId: randomBytes(16).toString("hex"), ...set, recreatedAt: null, updatedAt: now })
    .onConflictDoUpdate({ target: instanceSettings.id, set: { ...set, recreatedAt: null, updatedAt: now } })
    .run();
}

/** After a save: pages read it at once, and a refresh is best-effort. */
function afterSettingsSave(): void {
  clearInstanceSettingsCache();
  try {
    revalidatePath("/");
  } catch (error) {
    console.error("Failed to refresh after saving instance settings:", error);
  }
}

const SETTINGS_TARGET = "instance_settings";

function pickAccess(settings: SignupAccess): SignupAccess {
  const { signupPolicy, allowedDomains, allowedEmails, blockedDomains, signupContact, waitlistUrl } = settings;
  return { signupPolicy, allowedDomains, allowedEmails, blockedDomains, signupContact, waitlistUrl };
}

/** Sign-up access compared as stored: lists in any order, cleaned as the settings read them. */
function sameAccess(a: SignupAccess, b: SignupAccess): boolean {
  const list = (values: unknown) => (Array.isArray(values) ? values.map((v) => String(v).trim().toLowerCase()).sort() : []);
  const canonical = (access: SignupAccess) => JSON.stringify([
    access.signupPolicy, list(access.allowedDomains), list(access.allowedEmails), list(access.blockedDomains),
    access.signupContact || null, access.waitlistUrl || null,
  ]);
  return canonical(a) === canonical(b);
}

/** Characters of each domain list a log line names; the counts are always whole. */
const LOGGED_DOMAIN_CHARS = 3000;

/** The first domains of a list, up to LOGGED_DOMAIN_CHARS, so four of them keep a line under Docker's 16 KB. */
function someDomains(domains: string[]): string[] {
  const shown: string[] = [];
  let size = 0;
  for (const domain of domains) {
    size += domain.length + 3;
    if (size > LOGGED_DOMAIN_CHARS) break;
    shown.push(domain);
  }
  return shown;
}

/**
 * Sign-up access as its log line records it: the policy, the domain lists
 * (domains are not personal data), how long each list is, and whether a
 * contact and a waiting list are set. Never an address.
 */
function accessForLog(access: SignupAccess) {
  return {
    signupPolicy: access.signupPolicy,
    allowedDomains: someDomains(access.allowedDomains),
    allowedDomainCount: access.allowedDomains.length,
    blockedDomains: someDomains(access.blockedDomains),
    blockedDomainCount: access.blockedDomains.length,
    allowedEmailCount: access.allowedEmails.length,
    hasSignupContact: Boolean(access.signupContact),
    hasWaitlistUrl: Boolean(access.waitlistUrl),
  };
}

/**
 * Save who may open an account: the policy, the allowed and blocked lists, and
 * the contact and waiting list refusal mail names. Refuses `domains` with no
 * domain, a `*.` entry, and a domain both allowed and blocked. Saving clears
 * a recreated row's mark, so /api/health stops reporting degraded.
 *
 * `loaded` is what the form showed when it was opened (or last saved): when
 * the stored values differ, someone changed them since, and the save is
 * refused with STALE_SETTINGS rather than silently undoing that change. When
 * they already are what is being saved, there is nothing to undo: that is a
 * retry of a save that landed but whose answer was lost, and it succeeds. The
 * page always sends it.
 */
export async function saveSignupAccess(input: unknown, loaded?: SignupAccess): Promise<InstanceAdminResult<SignupAccess>> {
  const action: InstanceAdminAction = "save_signup_access";
  const { user, admin } = await signedInAdmin();
  if (!admin) {
    logInstanceAdminAction({ actorId: user?.id ?? null, action, target: SETTINGS_TARGET, from: null, to: null, outcome: "refused:NOT_INSTANCE_ADMIN" });
    return NOT_ADMIN;
  }
  const parsed = parseSignupAccess(input);
  if (!parsed.ok) {
    logInstanceAdminAction({ actorId: admin.id, action, target: SETTINGS_TARGET, from: null, to: null, outcome: "invalid" });
    return { success: false, code: "INVALID_INPUT", error: "Check the fields marked below.", fieldErrors: parsed.fieldErrors };
  }
  const value = parsed.value;
  try {
    const before = db.transaction((tx): SignupAccess | "NOT_ADMIN" | "STALE" => {
      if (!stillAdmin(tx, admin.id)) return "NOT_ADMIN";
      const current = pickAccess(readInstanceSettings(tx));
      if (loaded && !sameAccess(current, loaded) && !sameAccess(current, value)) return "STALE";
      saveSettings(tx, {
        signupPolicy: value.signupPolicy,
        allowedDomains: JSON.stringify(value.allowedDomains),
        allowedEmails: JSON.stringify(value.allowedEmails),
        blockedDomains: JSON.stringify(value.blockedDomains),
        signupContact: value.signupContact,
        waitlistUrl: value.waitlistUrl,
      });
      return current;
    });
    if (before === "NOT_ADMIN") {
      logInstanceAdminAction({ actorId: admin.id, action, target: SETTINGS_TARGET, from: null, to: null, outcome: "refused:NOT_INSTANCE_ADMIN" });
      return NOT_ADMIN;
    }
    if (before === "STALE") {
      logInstanceAdminAction({ actorId: admin.id, action, target: SETTINGS_TARGET, from: null, to: null, outcome: "refused:STALE_SETTINGS" });
      return refusal("STALE_SETTINGS");
    }
    logInstanceAdminAction({ actorId: admin.id, action, target: SETTINGS_TARGET, from: accessForLog(before), to: accessForLog(value), outcome: "ok" });
    afterSettingsSave();
    return { success: true, data: value };
  } catch (error) {
    console.error("Failed to save sign-up access:", error);
    logInstanceAdminAction({ actorId: admin.id, action, target: SETTINGS_TARGET, from: null, to: accessForLog(value), outcome: "error" });
    return { success: false, error: "Couldn't save. Try again." };
  }
}

const creationSchema = z.enum(["everyone", "admins"]);

/**
 * Save who may create workspaces: everyone, or instance admins only. `loaded`
 * is the choice the form showed; when the stored one differs from it and from
 * the choice being saved, the save is refused with STALE_SETTINGS (see
 * saveSignupAccess).
 */
export async function saveWorkspaceCreation(input: unknown, loaded?: WorkspaceCreation): Promise<InstanceAdminResult<{ workspaceCreation: WorkspaceCreation }>> {
  const action: InstanceAdminAction = "save_workspace_creation";
  const { user, admin } = await signedInAdmin();
  if (!admin) {
    logInstanceAdminAction({ actorId: user?.id ?? null, action, target: SETTINGS_TARGET, from: null, to: null, outcome: "refused:NOT_INSTANCE_ADMIN" });
    return NOT_ADMIN;
  }
  const parsed = creationSchema.safeParse(input);
  if (!parsed.success) {
    logInstanceAdminAction({ actorId: admin.id, action, target: SETTINGS_TARGET, from: null, to: null, outcome: "invalid" });
    return { success: false, code: "INVALID_INPUT", error: "Choose everyone or admins only." };
  }
  try {
    const before = db.transaction((tx): { workspaceCreation: WorkspaceCreation } | "NOT_ADMIN" | "STALE" => {
      if (!stillAdmin(tx, admin.id)) return "NOT_ADMIN";
      const current = readInstanceSettings(tx).workspaceCreation;
      if (loaded && current !== loaded && current !== parsed.data) return "STALE";
      saveSettings(tx, { workspaceCreation: parsed.data });
      return { workspaceCreation: current };
    });
    if (before === "NOT_ADMIN") {
      logInstanceAdminAction({ actorId: admin.id, action, target: SETTINGS_TARGET, from: null, to: null, outcome: "refused:NOT_INSTANCE_ADMIN" });
      return NOT_ADMIN;
    }
    if (before === "STALE") {
      logInstanceAdminAction({ actorId: admin.id, action, target: SETTINGS_TARGET, from: null, to: null, outcome: "refused:STALE_SETTINGS" });
      return refusal("STALE_SETTINGS");
    }
    logInstanceAdminAction({ actorId: admin.id, action, target: SETTINGS_TARGET, from: before, to: { workspaceCreation: parsed.data }, outcome: "ok" });
    afterSettingsSave();
    return { success: true, data: { workspaceCreation: parsed.data } };
  } catch (error) {
    console.error("Failed to save workspace creation:", error);
    logInstanceAdminAction({ actorId: admin.id, action, target: SETTINGS_TARGET, from: null, to: { workspaceCreation: parsed.data }, outcome: "error" });
    return { success: false, error: "Couldn't save. Try again." };
  }
}

const listSchema = z.object({
  query: z.string().max(320).default(""),
  filter: z.enum(["all", "deactivated", "admins"]).default("all"),
  page: z.number().int().min(1).max(1_000_000).default(1),
});

/**
 * One page (50) of the install's accounts, newest first: search by part of an
 * address (`%` and `_` match themselves), and All, Deactivated or Admins
 * (active accounts that are instance admins now).
 */
export async function listAccounts(input: unknown): Promise<InstanceAdminResult<AccountPage>> {
  const { admin } = await signedInAdmin();
  if (!admin) return NOT_ADMIN;
  const parsed = listSchema.safeParse(input ?? {});
  if (!parsed.success) return { success: false, code: "INVALID_INPUT", error: "That search can't be run." };
  const { query, filter, page } = parsed.data;

  const conditions: SQL[] = [];
  const text = query.trim().toLowerCase();
  if (text) conditions.push(sql`lower(${users.email}) LIKE ${`%${escapeLike(text)}%`} ESCAPE '\\'`);
  if (filter === "deactivated") conditions.push(eq(users.status, "deactivated"));
  if (filter === "admins") {
    const env = [...envInstanceAdmins()];
    const listed = env.length > 0 ? inArray(sql`lower(trim(${users.email}))`, env) : undefined;
    conditions.push(and(eq(users.status, "active"), or(storedAdminCondition(), listed))!);
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  try {
    const total = db.select({ n: count() }).from(users).where(where).get()?.n ?? 0;
    const rows = db.select().from(users).where(where)
      .orderBy(desc(users.createdAt), users.id)
      .limit(ACCOUNTS_PER_PAGE)
      .offset((page - 1) * ACCOUNTS_PER_PAGE)
      .all();
    return { success: true, data: { accounts: accountRows(db, rows, admin.id), total, page, pageSize: ACCOUNTS_PER_PAGE } };
  } catch (error) {
    console.error("Failed to list accounts:", error);
    return { success: false, error: "Couldn't load accounts." };
  }
}

const accountId = z.string().min(1).max(100);

type Protection = Exclude<InstanceAdminCode, "NOT_INSTANCE_ADMIN" | "INVALID_INPUT">;
type AccountResult = InstanceAdminResult<{ account: InstanceAccount }>;

type AccountChange = {
  action: InstanceAdminAction;
  /** Refuse, or make the change and say what it was, inside the transaction. */
  apply: (tx: Transaction, actor: User, target: User) =>
    | { refused: Protection }
    | { from: unknown; to: unknown; workspaceIds?: string[] };
};

/**
 * Check, change, log and answer for one account, the same way for every
 * account action. Also hands back the workspaces a deactivation has to end
 * calls in, which is work for after the commit.
 */
async function changeAccount(input: unknown, change: AccountChange): Promise<{ result: AccountResult; workspaceIds: string[] }> {
  const { user, admin } = await signedInAdmin();
  const parsed = accountId.safeParse(input);
  const target = parsed.success ? parsed.data : "invalid";
  const log = (from: unknown, to: unknown, outcome: string, actorId = admin?.id ?? user?.id ?? null) =>
    logInstanceAdminAction({ actorId, action: change.action, target, from, to, outcome });
  if (!admin) {
    log(null, null, "refused:NOT_INSTANCE_ADMIN");
    return { result: NOT_ADMIN, workspaceIds: [] };
  }
  if (!parsed.success) {
    log(null, null, "invalid");
    return { result: { success: false, code: "INVALID_INPUT", error: "That account can't be changed." }, workspaceIds: [] };
  }
  try {
    type Outcome =
      | { refused: Protection | "NOT_INSTANCE_ADMIN" }
      | { from: unknown; to: unknown; workspaceIds?: string[]; account: InstanceAccount };
    const outcome = db.transaction((tx): Outcome => {
      if (!stillAdmin(tx, admin.id)) return { refused: "NOT_INSTANCE_ADMIN" };
      const row = tx.select().from(users).where(eq(users.id, target)).get();
      if (!row) return { refused: "ACCOUNT_NOT_FOUND" };
      const changed = change.apply(tx, admin, row);
      if ("refused" in changed) return changed;
      const updated = tx.select().from(users).where(eq(users.id, target)).get()!;
      return { ...changed, account: accountRows(tx, [updated], admin.id)[0] };
    });
    if ("refused" in outcome) {
      log(null, null, `refused:${outcome.refused}`);
      return { result: outcome.refused === "NOT_INSTANCE_ADMIN" ? NOT_ADMIN : refusal(outcome.refused), workspaceIds: [] };
    }
    log(outcome.from, outcome.to, "ok");
    return { result: { success: true, data: { account: outcome.account } }, workspaceIds: outcome.workspaceIds ?? [] };
  } catch (error) {
    console.error(`Failed to change an account (${change.action}):`, error);
    log(null, null, "error");
    return { result: { success: false, error: "Couldn't change this account. Try again." }, workspaceIds: [] };
  }
}

/**
 * Deactivate an account: it can no longer sign in or use anything, its data
 * stays. Its sign-ins and push subscriptions are deleted and its calls end,
 * at once and again 10 seconds and a minute later (as removing a member does),
 * one workspace after another. Never yourself, an INSTANCE_ADMINS address, or
 * the last stored admin of an install with INSTANCE_ADMINS empty.
 */
export async function deactivateAccount(userId: unknown): Promise<InstanceAdminResult<{ account: InstanceAccount }>> {
  const { result, workspaceIds } = await changeAccount(userId, {
    action: "deactivate_account",
    apply: (tx, actor, target) => {
      const protectedCode = deactivationRefusal(tx, target, actor.id);
      if (protectedCode) return { refused: protectedCode };
      const workspaceIds = memberWorkspaces(tx, target.id).map(({ workspace }) => workspace.id);
      // Every time, a repeat included: creating a session does not check the
      // account's status, so a sign-in redeemed while the first deactivation
      // committed can have written one after it deleted them.
      signOutEverywhere(tx, target.id);
      // Deactivating again keeps the first time but ends the calls again: a
      // restart between the first commit and its disconnects would otherwise
      // leave a live call nothing retries.
      if (target.status === "deactivated") return { from: "deactivated", to: "deactivated", workspaceIds };
      tx.update(users).set({ status: "deactivated", deactivatedAt: new Date() }).where(eq(users.id, target.id)).run();
      return { from: "active", to: "deactivated", workspaceIds };
    },
  });
  // Calls end once the account is deactivated: the token route already refuses
  // it, and this disconnects a session that is live now, in every workspace it
  // belongs to. Best-effort: the deactivation stands whatever LiveKit says.
  // One workspace after another, since each asks LiveKit about every room it
  // has: an account in many workspaces would otherwise fire them all at once.
  if (result.success && workspaceIds.length > 0) {
    const target = result.data!.account.id;
    for (const workspaceId of workspaceIds) {
      await disconnectFromWorkspaceRooms(target, workspaceId).catch((error) => {
        console.error("Failed to disconnect a deactivated account:", error);
        return false;
      });
    }
    for (const workspaceId of workspaceIds) scheduleFollowUpDisconnects(target, workspaceId);
  }
  return result;
}

/**
 * Reactivate a deactivated account: it can sign in again, and must. Any
 * session it has is deleted with its push subscriptions: one written by a
 * sign-in redeemed while the deactivation committed would otherwise sign it
 * back in without a new sign-in.
 */
export async function reactivateAccount(userId: unknown): Promise<InstanceAdminResult<{ account: InstanceAccount }>> {
  const { result } = await changeAccount(userId, {
    action: "reactivate_account",
    apply: (tx, _actor, target) => {
      if (target.status === "active") return { from: "active", to: "active" };
      signOutEverywhere(tx, target.id);
      tx.update(users).set({ status: "active", deactivatedAt: null }).where(eq(users.id, target.id)).run();
      return { from: "deactivated", to: "active" };
    },
  });
  return result;
}

/** Make an account an instance admin (a stored grant). INSTANCE_ADMINS addresses are the variable's alone. */
export async function grantInstanceAdmin(userId: unknown): Promise<InstanceAdminResult<{ account: InstanceAccount }>> {
  const { result } = await changeAccount(userId, {
    action: "grant_admin",
    apply: (tx, _actor, target) => {
      if (adminSource(target, envInstanceAdmins()) === "env") return { refused: "ADMIN_PROTECTED" };
      tx.update(users).set({ instanceAdminSource: "granted" }).where(eq(users.id, target.id)).run();
      return { from: target.instanceAdminSource, to: "granted" };
    },
  });
  return result;
}

/**
 * Take an account's stored admin rights away. INSTANCE_ADMINS addresses are
 * the variable's alone, and with that variable empty the last active stored
 * admin keeps theirs, so the install always has someone to run it.
 */
export async function revokeInstanceAdmin(userId: unknown): Promise<InstanceAdminResult<{ account: InstanceAccount }>> {
  const { result } = await changeAccount(userId, {
    action: "revoke_admin",
    apply: (tx, _actor, target) => {
      if (adminSource(target, envInstanceAdmins()) === "env") return { refused: "ADMIN_PROTECTED" };
      if (wouldLeaveNoAdmin(tx, target)) return { refused: "LAST_ADMIN" };
      tx.update(users).set({ instanceAdminSource: null }).where(eq(users.id, target.id)).run();
      return { from: target.instanceAdminSource, to: null };
    },
  });
  return result;
}
