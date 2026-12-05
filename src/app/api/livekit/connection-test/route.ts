import { NextRequest, NextResponse } from "next/server";
import { AccessToken, TrackSource } from "livekit-server-sdk";
import { customAlphabet, nanoid } from "nanoid";
import { getCurrentUser } from "@/lib/auth";
import { isInstanceAdmin } from "@/lib/instance-admins";
import { getLiveKitServerConfig } from "@/lib/livekit/server";
import { appUrl, liveKitUrl } from "@/lib/public-urls";
import { problemResponse } from "@/lib/problem";
import { createRateLimiter } from "@/lib/rate-limit";
import {
  CONNECTION_TEST_RUNS_PER_MINUTE, CONNECTION_TEST_TOKEN_SECONDS, PROBES, connectionTestIdentity, connectionTestRoom,
} from "@/lib/connection-test/plan";

// One per process, like every limiter here (src/lib/rate-limit.ts).
const LIMITER = Symbol.for("huddlecafe.connection-test-limiter");
type Holder = { [LIMITER]?: ReturnType<typeof createRateLimiter> };
const runNonce = customAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 10);
const limiter = () => (globalThis as Holder)[LIMITER] ??= createRateLimiter({ limit: CONNECTION_TEST_RUNS_PER_MINUTE, windowMs: 60_000 });

/**
 * Found in review: a run is charged against the admin's six a minute, so only this app's own page may start one: a
 * POST (never a navigation or an image another site can make) whose Sec-Fetch-Site, or else Origin, says same
 * origin. Behind the proxy the request's own origin can differ from the public one, so APP_URL's origin counts too.
 */
function sameOrigin(request: NextRequest): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  if (origin === request.nextUrl.origin) return true;
  try { return origin === new URL(appUrl()).origin; } catch { return false; }
}

/**
 * Tokens for the connection test on /admin#calls (POST, from the page itself): one per probe (UDP, TCP), so the probes, which run one
 * after the other, never share an identity. Outside /api/admin, which Caddy closes (Caddyfile), but for
 * instance admins only: anyone else gets a 404, as the page does. One request is one run.
 */
export async function POST(request: NextRequest) {
  const requestId = nanoid(12);
  const fail = (status: number, code: string, detail: string, fix: string, retryAfter?: number) => {
    console.info(JSON.stringify({ service: "connection_test", request_id: requestId, outcome: code }));
    return problemResponse({ status, code, title: detail, detail, fix, retryAfter, requestId }, request.nextUrl.pathname);
  };
  try {
    const user = await getCurrentUser();
    if (!user || !isInstanceAdmin(user)) return fail(404, "NOT_FOUND", "Not found.", "Check the address.");
    if (!sameOrigin(request)) return fail(403, "CROSS_SITE", "The connection test starts only from this server's own page.", "Open /admin#calls on this server and run it there.");
    if (!limiter().hasRoom(user.id)) {
      return fail(429, "CONNECTION_TEST_RATE_LIMITED", "The connection test ran too often.", "Wait a minute, then run it again.", 60);
    }
    const config = getLiveKitServerConfig();
    if (!config) return fail(503, "LIVEKIT_NOT_CONFIGURED", "The call service is not configured.", "Check the LiveKit settings in .env.production.");
    limiter().hit(user.id);
    const nonce = runNonce();
    const room = connectionTestRoom(user.id, nonce);
    const probes: Record<string, string> = {};
    for (const probe of PROBES) {
      const token = new AccessToken(config.apiKey, config.apiSecret, { identity: connectionTestIdentity(user.id, nonce, probe), ttl: CONNECTION_TEST_TOKEN_SECONDS });
      // Hidden, so nobody in a call sees it; a synthetic video track only, and no data.
      token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: false, hidden: true,
        canPublishSources: [TrackSource.CAMERA] });
      probes[probe] = await token.toJwt();
    }
    console.info(JSON.stringify({ service: "connection_test", request_id: requestId, outcome: "issued" }));
    return NextResponse.json({ url: liveKitUrl(), room, probes, request_id: requestId }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    // Found in review: the log line the request_id points at carries the cause.
    console.error(JSON.stringify({ service: "connection_test", request_id: requestId, outcome: "CONNECTION_TEST_FAILED", error: error instanceof Error ? error.message : String(error) }));
    return fail(500, "CONNECTION_TEST_FAILED", "Could not start the connection test.", "Try once more, then contact the operator with request_id.");
  }
}
