import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import packageJson from "../../../../package.json";
import { DEGRADED_FIX, degradedReason } from "@/lib/health.mjs";

/**
 * Liveness for the Compose healthcheck, the huddlecafe command and the CI smoke job: 200
 * once the database answers a query, 503 otherwise. Like every API route it is
 * outside page session routing (src/proxy.ts), so it answers without signing in.
 * It names the version and the commit the image was built from.
 *
 * An install whose instance settings had to be recreated at start (or have
 * gone missing since) still answers 200, since restarting would not help, but
 * says `"status":"degraded"` until an operator saves the settings. Anyone can
 * ask, so the reason is not in the answer: it goes to the server log once per
 * change, beside the start log's error line and the instance settings script, and
 * scripts/health-detail.mjs prints it in the container.
 */
let loggedReason: string | null = null;

export async function GET() {
  const about = { version: packageJson.version, commit: process.env.APP_COMMIT || "unknown" };
  const headers = { "Cache-Control": "no-store" };
  let settings: { recreated_at: number | null } | undefined;
  try {
    // Imported here so a database that cannot even be opened is a 503, not a 500.
    const { db } = await import("@/lib/db");
    settings = db.get<{ recreated_at: number | null }>(sql`select recreated_at from instance_settings where id = 1`);
  } catch (error) {
    console.error("Health check: the database did not answer.", error);
    return NextResponse.json({ ok: false, ...about }, { status: 503, headers });
  }
  const reason = degradedReason(settings);
  if (reason !== loggedReason) {
    if (reason) console.error(`Health check: degraded (${reason}). Fix: ${DEGRADED_FIX}.`);
    loggedReason = reason;
  }
  return NextResponse.json(reason ? { ok: true, status: "degraded", ...about } : { ok: true, ...about }, { headers });
}
