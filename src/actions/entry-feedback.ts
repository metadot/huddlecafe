"use server";

import { regenerateInviteCode, updateDefaultTenancy, joinWorkspaceByInvite, type WorkspaceTenancy } from "./workspaces";
import { feedbackReference, withEntryFeedback, unexpectedEntryFailure } from "@/lib/stage5-feedback";
import { getCurrentUser } from "@/lib/auth";

/** Thin presentation boundaries; authority and writes remain in the existing actions. */
export async function replaceWorkspaceInviteLink(workspaceId: string, reference?: string) {
  const ref = feedbackReference(reference);
  try {
    if (!await getCurrentUser()) return withEntryFeedback("replace-invite-link", { success: false as const, error: "Not authenticated" }, { code: "INVITE_LINK_REFUSED", reference: ref, result: "none", recovery: "read-first", fix: "Sign in and check the current invite link before replacing it." });
    const outcome = await regenerateInviteCode(workspaceId, ref), unknown = outcome.error === "Failed to regenerate invite code";
    return withEntryFeedback("replace-invite-link", outcome, { code: unknown ? "INVITE_LINK_UNAVAILABLE" : "INVITE_LINK_REFUSED", reference: ref, result: unknown ? "unknown" : "none", recovery: "read-first", fix: "Check the current invite link before replacing it again." });
  }
  catch (cause) { return unexpectedEntryFailure("replace-invite-link", "INVITE_LINK_UNAVAILABLE", "Couldn’t confirm the invite link.", cause, ref, { result: "unknown", recovery: "read-first", fix: "Check the current invite link before trying again." }); }
}
export async function saveNewMemberTenancy(workspaceId: string, tenancy: WorkspaceTenancy, reference?: string) {
  const ref = feedbackReference(reference);
  try {
    if (!await getCurrentUser()) return withEntryFeedback("save-new-member-tenancy", { success: false as const, error: "Not authenticated" }, { code: "NEW_MEMBER_SETTING_REFUSED", reference: ref, result: "none", recovery: "read-first", fix: "Sign in and check the current new member setting before changing it." });
    const outcome = await updateDefaultTenancy(workspaceId, tenancy, ref), unknown = outcome.error === "Failed to update access settings" || outcome.error === "Failed to update default tenancy";
    return withEntryFeedback("save-new-member-tenancy", outcome, { code: unknown ? "NEW_MEMBER_SETTING_UNAVAILABLE" : "NEW_MEMBER_SETTING_REFUSED", reference: ref, result: unknown ? "unknown" : "none", recovery: "read-first", fix: "Check the current new member setting before changing it again." });
  }
  catch (cause) { return unexpectedEntryFailure("save-new-member-tenancy", "NEW_MEMBER_SETTING_UNAVAILABLE", "Couldn’t confirm the new member setting.", cause, ref, { result: "unknown", recovery: "read-first", fix: "Check the current setting before trying again." }); }
}
export async function joinWorkspaceWithFeedback(inviteCode: string) {
  const reference = feedbackReference();
  try {
    if (!await getCurrentUser()) return withEntryFeedback("join-workspace", { success: false as const, error: "Not authenticated" }, { code: "WORKSPACE_JOIN_REFUSED", reference, result: "none", recovery: "read-first", fix: "Sign in before joining this workspace." });
    const outcome = await joinWorkspaceByInvite(inviteCode, reference);
    return withEntryFeedback("join-workspace", outcome, { code: outcome.error === "Invalid invite code" ? "INVITE_EXPIRED" : outcome.error === "Failed to join workspace" ? "WORKSPACE_JOIN_UNAVAILABLE" : "WORKSPACE_JOIN_REFUSED", reference, result: outcome.error === "Failed to join workspace" ? "unknown" : "none",
      recovery: "read-first", fix: "Open your workspaces to check whether you joined, or ask for a fresh invite link." });
  } catch (cause) { return unexpectedEntryFailure("join-workspace", "WORKSPACE_JOIN_UNAVAILABLE", "Couldn’t confirm whether you joined.", cause, reference, { result: "unknown", recovery: "read-first", fix: "Open your workspaces before trying the invitation again." }); }
}
