import { and, eq } from "drizzle-orm";
import type { db as database } from "@/lib/db";
import { users, userNotices, workspaces } from "@/lib/db/schema";
import { workspaceAccess } from "@/lib/access";
import { isInstanceAdmin } from "@/lib/instance-admins";
import { readInstanceSettings } from "@/lib/instance-settings";
import { readAuthMetadata } from "@/lib/auth-metadata.mjs";
import { workspacePath } from "@/lib/slug";

export type OnboardingNotice = { key: string; kind: "instance-setup" | "public-conversion"; text: string; href: string; label: string; workspaceId: string | null };
export type OnboardingView = {
  observedAt: number;
  readerId: string;
  workspaceId: string | null;
  notices: OnboardingNotice[];
  workspace: { firstTeamPending: boolean; invitePath: string | null; ownerDeactivated: boolean; contact: string | null } | null;
};
type Store = Pick<typeof database, "select" | "transaction">;

/** A small self/current-workspace presentation boundary. It never returns a roster or a handoff. */
export function readOnboarding(store: Store, userId: string, workspaceId: string | null = null, includeDismissed = false): OnboardingView {
  return store.transaction((tx) => readSnapshot(tx, userId, workspaceId, includeDismissed));
}

function readSnapshot(store: Store, userId: string, workspaceId: string | null, includeDismissed: boolean): OnboardingView {
  const view: OnboardingView = { observedAt: Date.now(), readerId: userId, workspaceId, notices: [], workspace: null };
  const actor = store.select().from(users).where(eq(users.id, userId)).get();
  if (actor?.status !== "active") return view;
  const add = (notice: OnboardingNotice) => {
    const dismissed = store.select({ notice: userNotices.notice }).from(userNotices).where(and(eq(userNotices.userId, userId), eq(userNotices.notice, notice.key))).get();
    if (includeDismissed || !dismissed) view.notices.push(notice);
  };
  if (isInstanceAdmin(actor)) add({ key: "instance-setup:1", kind: "instance-setup", workspaceId: null,
    text: "You run this Huddle Cafe install. Review who can sign up.", href: "/admin", label: "Instance settings" });
  if (!workspaceId) return view;
  const access = workspaceAccess(store, userId, workspaceId);
  if (!access.ok) return view;
  const workspace = store.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get();
  if (!workspace) return view;
  if (access.role === "owner" && workspace.publicConversionVersion === 1) add({ key: `public-conversion:1:${workspace.id}`, kind: "public-conversion", workspaceId,
    text: "Joining this workspace now needs your invite link. Existing members and invite links still work.",
    href: workspacePath(workspace.slug, "settings", "access"), label: "Copy or replace your invite link" });
  const owner = access.role === "admin" ? store.select({ status: users.status }).from(users).where(eq(users.id, workspace.ownerId)).get() : null;
  const ownerDeactivated = owner?.status === "deactivated";
  const firstTeamPending = access.role === "owner" && workspace.firstTeamPending;
  view.workspace = { firstTeamPending, invitePath: firstTeamPending ? `/join/${encodeURIComponent(workspace.inviteCode)}` : null,
    ownerDeactivated, contact: ownerDeactivated ? readAuthMetadata().contact ?? readInstanceSettings(store).signupContact : null };
  return view;
}
