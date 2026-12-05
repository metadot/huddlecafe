import { and, count, eq, isNull } from "drizzle-orm";
import type { db as database } from "@/lib/db";
import { workspaces, type User } from "@/lib/db/schema";
import { isInstanceAdmin } from "./instance-admins";
import { parseLimit } from "./instance.mjs";
import { cachedInstanceSettings, type InstanceSettings } from "./instance-settings";

type Store = Pick<typeof database, "select">;
type Env = Record<string, string | undefined>;

export type CreationRefusal = { code: "WORKSPACE_CREATION_ADMINS_ONLY" | "WORKSPACE_LIMIT_REACHED"; error: string };

/**
 * MAX_WORKSPACES_PER_ACCOUNT as a cap, or null for none: unset or empty means
 * no cap. Anything that is not a whole number above zero is refused at start
 * (scripts/check-production-env.mjs), and reads as no cap here.
 */
export function workspaceCap(env: Env = process.env): number | null {
  const cap = parseLimit(env.MAX_WORKSPACES_PER_ACCOUNT);
  return cap === null || Number.isNaN(cap) ? null : cap;
}

/**
 * Whether `user` may create a workspace now, or why not. Instance admins always
 * may. Otherwise the install may keep creation to its admins
 * (`workspace_creation = admins`), and MAX_WORKSPACES_PER_ACCOUNT caps how many
 * workspaces one account owns. Run it in the creating transaction with settings
 * read there, so the answer and the insert see the same state.
 */
export function workspaceCreationRefusal(
  store: Store,
  user: Pick<User, "id" | "email" | "status" | "instanceAdminSource">,
  settings: Pick<InstanceSettings, "workspaceCreation">,
  env: Env = process.env,
): CreationRefusal | null {
  if (isInstanceAdmin(user, env)) return null;
  if (settings.workspaceCreation === "admins") {
    return {
      code: "WORKSPACE_CREATION_ADMINS_ONLY",
      error: "Only this install's administrators create workspaces. Ask one to add you to a workspace, or open an invite link.",
    };
  }
  const cap = workspaceCap(env);
  if (cap === null) return null;
  // A suspended workspace does not count (the owner's decision); one whose
  // rooms are closed still does, so letting workspaces lapse frees nothing.
  const owned = store.select({ n: count() }).from(workspaces)
    .where(and(eq(workspaces.ownerId, user.id), isNull(workspaces.suspendedAt))).get()?.n ?? 0;
  if (owned < cap) return null;
  return {
    code: "WORKSPACE_LIMIT_REACHED",
    error: `You already own ${owned} ${owned === 1 ? "workspace" : "workspaces"}, the most this install allows each account.`,
  };
}

/**
 * Whether to offer `user` a create button. Only the admins-only rule hides it:
 * an account at its cap still sees the button and is told why on submit.
 */
export function offersWorkspaceCreation(
  store: Store,
  user: Pick<User, "id" | "email" | "status" | "instanceAdminSource">,
  env: Env = process.env,
): boolean {
  return isInstanceAdmin(user, env) || cachedInstanceSettings(store).workspaceCreation !== "admins";
}
