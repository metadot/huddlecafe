import { getCurrentSession } from "@/lib/auth";
import { problemResponse } from "@/lib/problem";
import { roomRadio } from "@/lib/room-radio/server";

export async function GET(request: Request, { params }: { params: Promise<{ officeId: string }> }) {
  const { officeId } = await params;
  const result = await roomRadio(await getCurrentSession(), { officeId, participantSid: request.headers.get("X-Participant-Sid") ?? "" })
    .catch(() => ({ success: false, code: "RADIO_BUSY", retryAfterMs: undefined } as const));
  if (result.success) return Response.json(result, { headers: { "Cache-Control": "private, no-store" } });
  const status = { RADIO_DISABLED: 404, RADIO_SIGNED_OUT: 401, RADIO_FORBIDDEN: 403, RADIO_NOT_JOINED: 403,
    RADIO_RATE_LIMIT: 429, RADIO_INVALID_COMMAND: 400, RADIO_PROOF_TIMEOUT: 503, RADIO_BUSY: 503 } as Record<string, number>;
  const response = problemResponse({
    status: status[result.code] ?? 503, code: result.code, title: "Radio unavailable",
    detail: "Couldn’t verify the room radio. Check the call and try again.",
    retryAfter: result.retryAfterMs ? Math.ceil(result.retryAfterMs / 1000) : undefined,
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
