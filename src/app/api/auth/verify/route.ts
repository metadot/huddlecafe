import { nanoid } from "nanoid";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { createSession } from "@/lib/auth/session";
import { redeemMagicLink, type RedemptionCode } from "@/lib/auth/redeem";
import { readInstanceSettings } from "@/lib/instance-settings";
import { problemResponse, type Problem } from "@/lib/problem";
import { safeRedirectPath } from "@/lib/redirect";
import { inviteLanding } from "@/lib/invite-landing";

/** Seconds until the next UTC midnight, when the day's sign-ups reset. */
function untilTomorrow(now: Date = new Date()): number {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((midnight - now.getTime()) / 1000));
}

/** What each refusal answers. The verify page words them for people; these are for logs and callers. */
function refusal(code: RedemptionCode): Problem {
  switch (code) {
    case "LINK_EXPIRED":
      return { status: 400, code, title: "Link expired", detail: "This sign-in link has expired or was already used.", fix: "Ask for a new link on the sign-in page." };
    case "CODE_LOCKED":
      return { status: 429, code, title: "Too many wrong codes", detail: "This address has had too many wrong codes today.", fix: "Open the link in the sign-in email instead." };
    case "CODE_INVALID":
      return { status: 400, code, title: "Code not accepted", detail: "That code is wrong, expired or already used.", fix: "Check the newest sign-in email, or ask for a new one." };
    case "ACCOUNT_DEACTIVATED":
      return { status: 403, code, title: "Account deactivated", detail: "The account for this address is deactivated.", fix: "Ask whoever runs this install." };
    case "SIGNUP_CLOSED":
      return { status: 403, code, title: "Sign-up limited", detail: "This install does not open an account for this address.", fix: "Ask whoever runs this install, or someone who uses it, for an invite." };
    case "SIGNUP_CLOSED_INVITE":
      return { status: 403, code, title: "Invite no longer valid", detail: "The invite this link came with no longer opens an account.", fix: "Ask whoever sent the invite for a new one." };
    case "WORKSPACE_FULL":
      return { status: 403, code, title: "Workspace full", detail: "The invited workspace has no free seats.", fix: "Ask whoever sent the invite to make room." };
    case "SIGNUP_FULL_TODAY":
      return { status: 429, code, title: "Sign-up full today", detail: "This install has opened as many accounts as it takes today.", fix: "Try again tomorrow.", retryAfter: untilTomorrow() };
  }
}

export async function POST(request: NextRequest) {
  const requestId = nanoid(12);
  // Only the verify page's own JSON request: a form on another site can post
  // text/plain with a JSON-looking body (no preflight), and would otherwise
  // sign this browser in to an account whose link that site holds.
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) {
    return problemResponse({
      requestId, status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
      title: "JSON required",
      detail: "Send the sign-in token as application/json.",
      fix: "Open the link from the email; the sign-in page sends it.",
    }, "/api/auth/verify");
  }
  let token: unknown;
  try {
    ({ token } = await request.json());
  } catch {
    token = undefined;
  }
  if (typeof token !== "string" || !token) {
    return problemResponse({ ...refusal("LINK_EXPIRED"), requestId }, "/api/auth/verify");
  }

  try {
    const result = redeemMagicLink(db, token);
    if (!result.ok) {
      if (result.code !== "LINK_EXPIRED") console.warn(`signin_refused code=${result.code}`);
      // Whom to ask and where to wait: the install's own public refusal copy.
      const { signupContact, waitlistUrl } = readInstanceSettings(db);
      const extra: Record<string, string> = {};
      if (signupContact && (result.code === "SIGNUP_CLOSED" || result.code === "ACCOUNT_DEACTIVATED")) extra.contact = signupContact;
      if (waitlistUrl && result.code === "SIGNUP_FULL_TODAY") extra.waitlist_url = waitlistUrl;
      return problemResponse({ ...refusal(result.code), extra, requestId }, "/api/auth/verify");
    }

    // After the transaction committed: the session and its cookie.
    await createSession(result.userId);

    // The link carries its own destination, so an invite still lands on the
    // invite when the mail is opened in a browser that never saw the cookie.
    return NextResponse.json({
      success: true,
      redirect: result.joinedWorkspaceId
        ? inviteLanding(db, result.userId, result.joinedWorkspaceId)
        : safeRedirectPath(result.redirect) ?? undefined,
    });
  } catch {
    console.error(JSON.stringify({ service: "signin_verify", request_id: requestId, outcome: "SIGNIN_VERIFY_FAILED" }));
    return problemResponse({ requestId, status: 500, code: "SIGNIN_VERIFY_FAILED", title: "Sign-in unavailable", detail: "Couldn’t finish signing in.", fix: "Ask for a new sign-in link. Contact the operator with request_id if it persists." }, "/api/auth/verify");
  }
}
