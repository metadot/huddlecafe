/** What people see it called. In the code it stays the room radio. */
export const RADIO_NAME = "Chikaboom Radio";

// Fixed personal-listening presets. Never take a URL from
// a room update. A different broadcaster needs a new ID and a fresh review.
export const stations = [
  {
    id: "gold", name: "Only Hits Gold", genre: "70s & 80s", cover: "50% 100%",
    stream: "https://cdn.onlyhitsradio.net/gold",
  },
  {
    id: "jazz-fm", name: "Jazz FM", genre: "Jazz & soul", cover: "50% 0%",
    stream: "https://live.jazzfm.net/stream",
  },
  {
    id: "radio-fish", name: "Radio.Fish", genre: "Indie & world", cover: "100% 0%",
    stream: "https://myradio24.org/8317",
  },
  {
    id: "9128", name: "9128.live", genre: "Ambient", cover: "0% 100%",
    stream: "https://streams.radio.co/s0aa1e6f4a/listen",
  },
  {
    id: "only-hits", name: "Only Hits", genre: "Pop hits", cover: "100% 100%",
    stream: "https://cdn.onlyhitsradio.net/onlyhits",
  },
] as const;

export type StationId = (typeof stations)[number]["id"];
export const isStation = (id: unknown): id is StationId => stations.some((s) => s.id === id);
export const RADIO_TOPIC = "huddlecafe.room-radio";
export type Caller = { officeId: string; participantSid: string };
export type Change = { generation: string; expectedRevision: number } &
  ({ type: "tune"; stationId: StationId } | { type: "off" });
export type Snapshot = {
  success: true;
  generation: string;
  revision: number;
  lastOffRevision: number;
  stationId: StationId | null;
  canTune: boolean;
  tenant: string | null;
  warning?: "RADIO_HINT_FAILED";
};
export type Refusal = {
  success: false;
  code: `RADIO_${"INVALID_COMMAND" | "SIGNED_OUT" | "FORBIDDEN" | "NOT_JOINED" | "TENANT_ONLY" |
    "CONFLICT" | "GENERATION_CHANGED" | "COOLDOWN" | "RATE_LIMIT" | "BUSY" | "PROOF_TIMEOUT"}`;
  retryAfterMs?: number;
};
