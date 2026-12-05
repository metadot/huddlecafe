import { and, count, eq, inArray, ne, type SQL } from "drizzle-orm";
import type { db } from "./index";
import { pushSubscriptions, sessions, users, type User } from "./schema";
import { envInstanceAdmins, isEnvInstanceAdmin, isInstanceAdmin } from "../instance-admins";

type Store = Pick<typeof db, "select" | "delete">;
export function storedAdminCondition(): SQL {
  return process.env.NODE_ENV === "development" ? inArray(users.instanceAdminSource, ["granted", "bootstrap"]) : eq(users.instanceAdminSource, "granted");
}
export function wouldLeaveNoAdmin(store: Pick<Store, "select">, target: User): boolean {
  return envInstanceAdmins().size === 0 && isInstanceAdmin(target) &&
    (store.select({ n: count() }).from(users).where(and(ne(users.id, target.id), eq(users.status, "active"), storedAdminCondition())).get()?.n ?? 0) === 0;
}
/** Cookie callers may protect themselves. An asserted bearer actor is never a user ID. */
export function deactivationRefusal(store: Pick<Store, "select">, target: User, actorId?: string): "SELF_PROTECTED" | "ADMIN_PROTECTED" | "LAST_ADMIN" | null {
  if (actorId === target.id) return "SELF_PROTECTED";
  if (isEnvInstanceAdmin(target.email)) return "ADMIN_PROTECTED";
  if (wouldLeaveNoAdmin(store, target)) return "LAST_ADMIN";
  return null;
}
export function signOutEverywhere(store: Pick<Store, "delete">, userId: string): void {
  store.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, userId)).run();
  store.delete(sessions).where(eq(sessions.userId, userId)).run();
}
