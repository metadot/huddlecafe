import { getCurrentUser } from "@/lib/auth";
import { isStation } from "@/lib/room-radio/catalog";
import { nowPlaying } from "@/lib/room-radio/now-playing";

/** Public station information only. This endpoint has no access to room selections. */
export async function GET(_request: Request, { params }: { params: Promise<{ stationId: string }> }) {
  const headers = { "Cache-Control": "private, no-store" };
  if (!await getCurrentUser()) return new Response(null, { status: 401, headers });
  const { stationId } = await params;
  if (!isStation(stationId)) return new Response(null, { status: 404, headers });
  return Response.json({ track: await nowPlaying(stationId) }, { headers });
}
