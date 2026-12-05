import { NextRequest, NextResponse } from "next/server";
import { savePushSubscription } from "@/actions/push";
import { getCurrentUser } from "@/lib/auth";
import { readCapped } from "@/lib/http";

/** A subscription is a few hundred bytes; nothing bigger is read. */
const BODY_LIMIT = 8 * 1024;

const STATUS = { UNAUTHENTICATED: 401, INVALID_INPUT: 400, UNAVAILABLE: 503 } as const;

/**
 * For the service worker only. When a push service rotates a subscription
 * (`pushsubscriptionchange`), the worker has no page to run a server action
 * from, so it posts the new subscription here with the session cookie.
 */
export async function POST(request: NextRequest) {
  // A JSON body cannot be sent cross-site without a preflight, and the
  // session cookie is SameSite=Lax, so only this origin's worker gets through.
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return NextResponse.json({ error: "Expected JSON" }, { status: 415 });
  }

  // Who is asking, before reading a byte of what they sent.
  if (!await getCurrentUser()) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const raw = await readCapped(request, BODY_LIMIT).catch(() => undefined);
  if (raw === null) return NextResponse.json({ error: "Too large" }, { status: 413 });

  let body: { subscription?: unknown; replaces?: unknown };
  try {
    if (!raw) throw new Error("unreadable");
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return NextResponse.json({ error: "Expected JSON" }, { status: 400 });
  }
  // Valid JSON is not necessarily an object (null, a number, a list).
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Expected a subscription object" }, { status: 400 });
  }

  const result = await savePushSubscription(
    body.subscription as Parameters<typeof savePushSubscription>[0],
    typeof body.replaces === "string" ? body.replaces : undefined
  );
  if (result.success) return new NextResponse(null, { status: 204 });
  const status = STATUS[result.code as keyof typeof STATUS] ?? 400;
  return NextResponse.json({ error: result.error }, { status });
}
