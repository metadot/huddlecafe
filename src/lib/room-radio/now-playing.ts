import { readCapped } from "@/lib/http";
import type { StationId } from "./catalog";

// Public track feeds, selected solely by catalog ID. Only their title text
// reaches callers. Never follow a URL supplied in station metadata.
const feeds: Record<StationId, { url: string; field: string[] }> = {
  gold: { url: "https://onlyhitsradio.net/artwork/nowplaying/gold.json", field: ["text"] },
  "only-hits": { url: "https://onlyhitsradio.net/artwork/nowplaying/onlyhits.json", field: ["text"] },
  "jazz-fm": { url: "https://www.jazzfm.net/api/live.php", field: ["now", "title"] },
  "radio-fish": { url: "https://myradio24.com/users/8317/status.json", field: ["song"] },
  "9128": { url: "https://public.radio.co/stations/s0aa1e6f4a/status", field: ["current_track", "title"] },
};

async function readTrack(stationId: StationId): Promise<string | null> {
  const { url, field } = feeds[stationId];
  try {
    const response = await fetch(url, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3500),
      headers: { Accept: "application/json" },
    });
    const bytes = response.ok && await readCapped(response, 64 * 1024);
    if (!bytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    let value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    for (const key of field) {
      if (!value || typeof value !== "object") return null;
      value = (value as Record<string, unknown>)[key];
    }
    return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, 256) || null : null;
  } catch {
    return null;
  }
}

// At most one request per preset per interval, including failures. A slow
// provider never holds up the room's playback or call-access checks.
const cache = new Map<StationId, { until: number; result: Promise<string | null> }>();
export function nowPlaying(stationId: StationId) {
  const entry = cache.get(stationId);
  const now = Date.now();
  if (entry && entry.until > now) return entry.result;
  const result = readTrack(stationId);
  cache.set(stationId, { until: now + 15_000, result });
  return result;
}
