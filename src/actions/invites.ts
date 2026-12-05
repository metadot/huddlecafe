"use server";

import { db } from "@/lib/db";
import { users, workspaces, inviteReceipts } from "@/lib/db/schema";
import { activeMemberCount, activeMemberships, hasAccess } from "@/lib/access";
import { createHash } from "node:crypto";
import { INVITE_OPERATION_WINDOW_MS, inviteOperationTime, newInviteOperation } from "@/lib/invite-operation";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth";
import { appUrl } from "@/lib/public-urls";
import { queueWorkspaceInviteEmail } from "@/lib/email";
import { isInstanceAdmin } from "@/lib/instance-admins";
import { readInstanceSettings } from "@/lib/instance-settings";
import { budgetedMailSince, refundInvites, reserveInvites, type InviteLimitCode } from "@/lib/limits";
import { withEntryFeedback, unexpectedEntryFailure, type FailureContext } from "@/lib/stage5-feedback";

const MAX_EMAILS_PER_REQUEST = 10;
const HOUR_MS = 60 * 60 * 1000;

/** What each limit tells the person who hit it. */
const LIMIT_MESSAGES: Record<InviteLimitCode, string> = {
  INVITE_LIMIT_NEW_ACCOUNT: "New accounts can send a few invites in their first day.",
  INVITE_LIMIT_DAILY: "You've sent as many invites as you can today.",
  INVITE_BUDGET_INSTALL: "This install has sent as much invite mail as it can this hour.",
};

const emailSchema = z.email();

/** Issue before submitting mail, so device clock skew and insecure-context crypto cannot break sending. */
export async function beginWorkspaceInviteRequest(workspaceId: string) {
  try {
    const user = await getCurrentUser();
    if (!user || !hasAccess(db, user.id, workspaceId, "read")) return withEntryFeedback("issue-invite-request", { success: false as const, data: undefined, error: "Workspace not found" }, { code: "WORKSPACE_UNAVAILABLE", recovery: "ask-human" });
    return { success: true as const, error: undefined, data: { operationId: newInviteOperation() } };
  } catch (cause) { return unexpectedEntryFailure("issue-invite-request", "INVITE_STORAGE_UNAVAILABLE", "Couldn’t start the invitation request. No invites were queued.", cause); }
}

export type InviteResult = Partial<FailureContext> & {
  success: boolean;
  code?: string;
  data?: {
    sent: string[];
    alreadyMembers: string[];
    failed: string[];
    /** Addresses a limit stopped, with that limit's code, message and seconds until it frees. */
    notSent: string[];
    limit?: { code: InviteLimitCode; message: string; retryAfter: number };
  };
  error?: string;
};

/**
 * Email the workspace invite link to one or more addresses (any member can invite)
 */
export async function sendWorkspaceInvites(
  workspaceId: string,
  emailInput: string,
  operationId: string = newInviteOperation(),
  issuedAt?: number,
): Promise<InviteResult> {
  try { return withEntryFeedback("send-invites", await runInvites(workspaceId, emailInput, operationId, false, issuedAt), { code: "INVITE_REQUEST_REFUSED", fix: "Check the recipient list and your current workspace access before trying again." }); }
  catch (cause) { return unexpectedEntryFailure("send-invites", "INVITE_STORAGE_UNAVAILABLE", "Couldn’t confirm the invitation result.", cause, undefined, { result: "unknown", recovery: "read-first", fix: "Use Check results before sending again." }); }
}

/** Reconcile a lost response without reserving or queuing anything. */
export async function checkWorkspaceInvites(workspaceId: string, emailInput: string, operationId: string): Promise<InviteResult> {
  try {
    const outcome = await runInvites(workspaceId, emailInput, operationId, true);
    return withEntryFeedback("check-invites", outcome, { code: "INVITE_REQUEST_REFUSED", result: outcome.code === "INVITE_OUTCOME_UNKNOWN" ? "unknown" : "none", recovery: "read-first", fix: "Keep the original request reference. Check with the recipients before intentionally sending again." });
  }
  catch (cause) { return unexpectedEntryFailure("check-invites", "INVITE_STORAGE_UNAVAILABLE", "Couldn’t check the invitation result.", cause, undefined, { recovery: "read-first", fix: "Retry Check results. Do not send the batch again." }); }
}

async function runInvites(workspaceId: string, emailInput: string, operationId: string, readOnly: boolean, issuedAt?: number): Promise<InviteResult> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const emails = [
    ...new Set(
      emailInput
        .split(/[\s,;]+/)
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];

  if (emails.length === 0) {
    return { success: false, error: "Enter at least one email address" };
  }
  if (emails.length > MAX_EMAILS_PER_REQUEST) {
    return {
      success: false,
      error: `You can invite up to ${MAX_EMAILS_PER_REQUEST} people at a time`,
    };
  }
  const invalid = emails.filter((e) => !emailSchema.safeParse(e).success);
  if (invalid.length > 0) {
    return { success: false, error: `Not a valid email address: ${invalid.join(", ")}` };
  }

  const now = Date.now();
  const issued = inviteOperationTime(operationId, now, issuedAt);
  if (issued === null) return { success: false, code: "INVITE_OPERATION_INVALID", error: "This invite request has expired or is invalid. Check with the recipients before intentionally sending again." };
  const payloadHash = createHash("sha256").update(JSON.stringify(emails)).digest("hex");
  let reserved = 0;
  let reservationAt = now;
  try {
    return db.transaction((tx): InviteResult => {
      const now = Date.now();
      const issued = inviteOperationTime(operationId, now, issuedAt);
      if (issued === null) return { success: false, code: "INVITE_OPERATION_INVALID", error: "This invite request has expired. Check with the recipients before intentionally sending again." };
      reservationAt = now;
      const actor = tx.select().from(users).where(eq(users.id, user.id)).get();
      const workspace = hasAccess(tx, user.id, workspaceId, "read")
        ? tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get() : undefined;
      if (!workspace || actor?.status !== "active") return { success: false, error: "Workspace not found" };
      // Authoritative lookup is under the same immediate lock as all budget/queue/receipt writes.
      const receipt = tx.select().from(inviteReceipts).where(and(eq(inviteReceipts.senderId, user.id), eq(inviteReceipts.workspaceId, workspaceId), eq(inviteReceipts.operationId, operationId))).get();
      if (receipt) {
        if (receipt.payloadHash !== payloadHash) return { success: false, code: "INVITE_OPERATION_MISMATCH", error: "This request belongs to a different list of recipients. Check its original results first." };
        return JSON.parse(receipt.resultJson) as InviteResult;
      }
      if (readOnly) return { success: false, code: "INVITE_OUTCOME_UNKNOWN", error: "No saved result is available. Check with the recipients or an administrator before intentionally sending again." };
      if (workspace.memberLimit !== null && activeMemberCount(tx, workspaceId) >= workspace.memberLimit) return { success: false, code: "WORKSPACE_FULL", error: "This workspace has no free seats. Make room before sending more invites." };
      const members = activeMemberships(tx);
      const existing = tx
        .select({ email: users.email })
        .from(members)
        .innerJoin(users, eq(members.userId, users.id))
        .where(
          and(
            eq(members.workspaceId, workspaceId),
            inArray(users.email, emails)
          )
        ).all();
      const alreadyMembers = existing.map((m) => m.email);
      const toInvite = emails.filter((e) => !alreadyMembers.includes(e));

      // Reserve before queuing: the account's windows and the install's hourly
      // budget decide how many of these go out; the rest are named, not dropped.
      const reservation = reserveInvites(
        { id: actor.id, createdAt: actor.createdAt, isInstanceAdmin: isInstanceAdmin(actor) },
        toInvite.length,
        { signupPolicy: readInstanceSettings(tx).signupPolicy, budgetTimes: budgetedMailSince(tx, new Date(now - HOUR_MS)), now },
      );
      reserved = reservation.reserved;
      const { limit } = reservation;
      const notSent = toInvite.slice(reserved);
      if (limit) console.warn(`invite_limited code=${limit.code} not_sent=${notSent.length}`);

      const inviteUrl = `${appUrl()}/join/${workspace.inviteCode}`;

      const sent: string[] = [];
      const failed: string[] = [];
      for (const email of toInvite.slice(0, reserved)) {
        try {
          tx.transaction((entry) => queueWorkspaceInviteEmail({
            email,
            inviterName: actor.name,
            inviterEmail: actor.email,
            workspaceName: workspace.name,
            inviteUrl,
          }, entry));
          sent.push(email);
        } catch {
          console.error("invite_queue_failed code=INVITE_STORAGE_UNAVAILABLE");
          failed.push(email);
        }
      }
      // A send whose mail could not be queued gives its place back.
      const result: InviteResult = {
        success: true,
        data: {
          sent,
          alreadyMembers,
          failed,
          notSent,
          ...(limit ? { limit: { ...limit, message: LIMIT_MESSAGES[limit.code] } } : {}),
        },
      };
      tx.insert(inviteReceipts).values({ senderId: user.id, workspaceId, operationId, payloadHash,
        resultJson: JSON.stringify(result), createdAt: new Date(now), expiresAt: new Date(issued + INVITE_OPERATION_WINDOW_MS + 1000) }).run();
      refundInvites(user.id, failed.length, now);
      reserved -= failed.length;
      return result;
    }, { behavior: "immediate" });
  } catch (cause) {
    refundInvites(user.id, reserved, reservationAt);
    return unexpectedEntryFailure(readOnly ? "check-invites" : "send-invites", "INVITE_STORAGE_UNAVAILABLE", "Invites could not be saved. Your list is preserved; try again.", cause);
  }
}
