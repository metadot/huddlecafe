import { parseInstanceAdmins } from "./instance.mjs";

/**
 * Instance admins run the install. An account is one when its address is in
 * INSTANCE_ADMINS (read on every call, so a changed variable counts after a
 * restart without a stored copy going stale), or when it holds a stored grant
 * (`users.instance_admin_source`): `granted` by another admin, or `bootstrap`,
 * claimed by the first account on an empty development install and honoured
 * only in development, so a database copied from one confers nothing in
 * production. Instance admins grant and revoke `granted` on the Instance
 * settings page (src/actions/instance-admin.ts); redemption writes
 * `bootstrap` (src/lib/auth/redeem.ts). A deactivated account is never one.
 */
export function envInstanceAdmins(env: Record<string, string | undefined> = process.env): ReadonlySet<string> {
  return new Set(parseInstanceAdmins(env.INSTANCE_ADMINS));
}

/** Whether `email` is listed in INSTANCE_ADMINS, compared as the list is: trimmed and lowercased. */
export function isEnvInstanceAdmin(email: string, env: Record<string, string | undefined> = process.env): boolean {
  return envInstanceAdmins(env).has(email.trim().toLowerCase());
}

type AdminFacts = { email: string; status: "active" | "deactivated"; instanceAdminSource: string | null };

export function isInstanceAdmin(user: AdminFacts, env: Record<string, string | undefined> = process.env): boolean {
  if (user.status !== "active") return false;
  if (user.instanceAdminSource === "granted") return true;
  if (user.instanceAdminSource === "bootstrap" && env.NODE_ENV === "development") return true;
  return isEnvInstanceAdmin(user.email, env);
}
