import { eq } from "drizzle-orm";
import type { db as database } from "@/lib/db";
import { instanceSettings } from "@/lib/db/schema";
import { FAIL_CLOSED_SETTINGS } from "./instance.mjs";

export type SignupPolicy = "invite_only" | "domains" | "open";
export type WorkspaceCreation = "everyone" | "admins";

/** The install's one settings row, with its lists parsed. */
export type InstanceSettings = {
  signupPolicy: SignupPolicy;
  allowedDomains: string[];
  allowedEmails: string[];
  blockedDomains: string[];
  workspaceCreation: WorkspaceCreation;
  signupContact: string | null;
  waitlistUrl: string | null;
  /** Set when the row was recreated at start; the health check reports degraded until an admin saves. */
  recreatedAt: Date | null;
  /** True when there was no row at all and these are the closed defaults. */
  missing: boolean;
};

type Store = Pick<typeof database, "select">;

/**
 * A stored list: a JSON array of strings, anything else read as empty. Entries
 * are addresses and domains, compared lowercased and trimmed, so they are read
 * that way whatever wrote them.
 */
function list(stored: string): string[] {
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string").map((item) => item.trim().toLowerCase()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

const CLOSED: InstanceSettings = {
  signupPolicy: FAIL_CLOSED_SETTINGS.signupPolicy as SignupPolicy,
  allowedDomains: [],
  allowedEmails: [],
  blockedDomains: [],
  workspaceCreation: FAIL_CLOSED_SETTINGS.workspaceCreation as WorkspaceCreation,
  signupContact: null,
  waitlistUrl: null,
  recreatedAt: null,
  missing: true,
};

/**
 * The settings as stored, read now. Use this wherever the answer decides a
 * write (creating a workspace, redeeming a sign-in link), inside that write's
 * transaction. A missing row reads as closed: invite only, admins create
 * workspaces.
 */
export function readInstanceSettings(store: Store): InstanceSettings {
  const row = store.select().from(instanceSettings).where(eq(instanceSettings.id, 1)).get();
  if (!row) return { ...CLOSED };
  return {
    signupPolicy: row.signupPolicy,
    allowedDomains: list(row.allowedDomains),
    allowedEmails: list(row.allowedEmails),
    blockedDomains: list(row.blockedDomains),
    workspaceCreation: row.workspaceCreation,
    signupContact: row.signupContact,
    waitlistUrl: row.waitlistUrl,
    recreatedAt: row.recreatedAt,
    missing: false,
  };
}

const CACHE_MS = 10_000;

// On globalThis, not in this module: Next.js bundles server actions and pages
// separately, each with its own copy of this module, and the page's save
// must clear the cache the pages read.
const CACHE = Symbol.for("huddlecafe.instance-settings-cache");
type Holder = { [CACHE]?: { at: number; value: InstanceSettings } | null };
const holder = globalThis as Holder;

/**
 * The settings for showing a page or answering a request, read at most every
 * 10 seconds. Never for a decision that writes: use readInstanceSettings in
 * that write's transaction. The Instance settings page saves in the app
 * (src/actions/instance-admin.ts) and calls clearInstanceSettingsCache, so its
 * save shows at once; scripts/instance-settings.mjs saves from a separate
 * process, which shows on pages within 10 seconds.
 */
export function cachedInstanceSettings(store: Store, now = Date.now()): InstanceSettings {
  const cached = holder[CACHE];
  if (cached && now - cached.at < CACHE_MS) return cached.value;
  const value = readInstanceSettings(store);
  holder[CACHE] = { at: now, value };
  return value;
}

export function clearInstanceSettingsCache(): void {
  holder[CACHE] = null;
}
