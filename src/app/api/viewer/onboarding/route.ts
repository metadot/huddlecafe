import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { readOnboarding } from "@/lib/onboarding";
import { entryFailure, unexpectedEntryFailure, type EntryFailure } from "@/lib/stage5-feedback";
import { problemResponse } from "@/lib/problem";

function failureResponse(failure: EntryFailure, status: number) {
  const response = problemResponse({ status, code: failure.code, title: failure.error, detail: failure.error, fix: failure.fix, requestId: failure.reference, entry: failure }, "/api/viewer/onboarding");
  response.headers.set("Cache-Control", "private, no-store"); return response;
}

export async function GET(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const user = await getCurrentUser();
    if (!user) return failureResponse(entryFailure("read-onboarding", "UNAUTHENTICATED", "Sign in to check current notices.", { recovery: "read-first", fix: "Sign in, then reopen this page." }), 401);
    const workspaceId = new URL(request.url).searchParams.get("workspaceId");
    if (workspaceId && workspaceId.length > 200) return failureResponse(entryFailure("read-onboarding", "INVALID_REQUEST", "These notices are unavailable."), 400);
    return Response.json(readOnboarding(db, user.id, workspaceId), { headers });
  } catch (cause) {
    return failureResponse(unexpectedEntryFailure("read-onboarding", "ONBOARDING_UNAVAILABLE", "Couldn’t check current notices.", cause), 503);
  }
}
