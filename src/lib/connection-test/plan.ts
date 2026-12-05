/**
 * The browser connection test on /admin ("Calls from your network"): its names, its deadlines and how
 * probe results become the rows and the summary people read. docs/proposals/connection-test.md is the
 * authority for what a probe checks and why; this file only turns its results into words.
 *
 * Shared by the endpoint (names, limits), the probe page (deadlines) and the component (outcome), so it
 * imports nothing.
 */

/** LiveKit rooms the test joins: never an office (every scan of rooms keys on OFFICE_ROOM_PREFIX). */
export const CONNECTION_TEST_ROOM_PREFIX = "connection-test-";
/** Every probe's identity starts with this, so it can never be read as a user's id. */
export const CONNECTION_TEST_IDENTITY_PREFIX = "conntest-";
/** Runs allowed per instance admin per minute; one run is one request for tokens. */
export const CONNECTION_TEST_RUNS_PER_MINUTE = 6;
/** How long a probe token stays valid: enough to join within one run (found in review: five minutes was not). */
export const CONNECTION_TEST_TOKEN_SECONDS = 60;
/** The call-access sweep closes a connection-test room older than this (a run lasts under 45 s). */
export const CONNECTION_TEST_ROOM_SECONDS = 120;

/** The two media probes, run one after the other, each forced to one transport. */
export const PROBES = ["udp", "tcp"] as const;
export type ProbeKind = (typeof PROBES)[number];

/** A run's own room nonce: ten lowercase letters and digits, so the owner after it can be read back. */
export const RUN_NONCE = /^[a-z0-9]{10}$/;

/**
 * Each run's own room (found in review: one room per admin outlived back-to-back runs, so the sweep's age rule
 * could cut a run in progress): connection-test-<nonce>-<user id>.
 */
export function connectionTestRoom(userId: string, nonce: string): string {
  return `${CONNECTION_TEST_ROOM_PREFIX}${nonce}-${userId}`;
}

/** The user a connection-test room belongs to, or null when the name is not one this app makes. */
export function connectionTestOwner(room: string): string | null {
  if (!room.startsWith(CONNECTION_TEST_ROOM_PREFIX)) return null;
  const rest = room.slice(CONNECTION_TEST_ROOM_PREFIX.length);
  return RUN_NONCE.test(rest.slice(0, 10)) && rest[10] === "-" && rest.length > 11 ? rest.slice(11) : null;
}

export function connectionTestIdentity(userId: string, nonce: string, probe: ProbeKind): string {
  return `${CONNECTION_TEST_IDENTITY_PREFIX}${userId}-${nonce}-${probe}`;
}

/** Per-step deadlines in milliseconds (docs/proposals/connection-test.md#deadlines). */
export const DEADLINES = {
  // Found in review: 2 s for the token was tight on a slow network; ICE's 8 s became 7 s to keep the run in 45 s
  // (measured: under 200 ms).
  token: 3_000,
  signal: 5_000,
  ice: 7_000,
  publish: 4_000,
  media: 3_000,
  cleanup: 1_000,
  /** One timer over the whole run, started when the button is pressed. */
  run: 45_000,
} as const;

/** What a probe page reports for each step it ran. */
export type StepStatus = "pass" | "fail" | "not-run" | "inconclusive" | "cancelled";

export type SignalResult = {
  status: StepStatus;
  ms?: number;
  reason?: string;
  /** The call server's HTTP status when it refused the join (found in review: judge a refusal by it, not by its words). */
  httpStatus?: number;
};
export type MediaResult = {
  status: StepStatus;
  ms?: number;
  /** The server's port for this protocol, as its own candidates named it (null when none arrived). */
  port?: number | null;
  reason?: string;
  /** Media did get through, but only through a TURN relay (a fail of the direct check, not an outage). */
  relay?: boolean;
  /** Inconclusive, but the server reported receiving the media: calls work, only the path is not known. */
  delivered?: boolean;
};

export type RunResult = {
  /** The call service's address the probes connected to. */
  url: string;
  signal: SignalResult;
  udp: MediaResult;
  tcp: MediaResult;
};

export type Tone = "pass" | "warn" | "fail" | "neutral";
export type Row = { key: "signal" | ProbeKind; tone: Tone; word: string; sentence: string };
export type Summary = { tone: Tone; sentence: string; rule: string | null; note: string };

const WORDS: Record<StepStatus, string> = { pass: "PASS", fail: "FAIL", "not-run": "NOT RUN", inconclusive: "INCONCLUSIVE", cancelled: "CANCELLED" };
const TONES: Record<StepStatus, Tone> = { pass: "pass", fail: "fail", "not-run": "neutral", inconclusive: "neutral", cancelled: "neutral" };

/** "UDP 7882", or "UDP" alone when the server's port is not known. */
function transport(kind: ProbeKind, port: number | null | undefined): string {
  return `${kind.toUpperCase()}${port ? ` ${port}` : ""}`;
}

/** One row per check, in the order they ran. */
export function rows(result: RunResult): Row[] {
  const { signal, udp, tcp } = result;
  const signalSentence = signal.status === "pass"
    ? `Signal: connected to ${result.url}${signal.ms !== undefined ? ` in ${signal.ms} ms` : ""}`
    // Found in review: a server that answered with a refusal was reached; the row says so, as the summary does.
    : signal.status === "fail" && signal.httpStatus ? `Signal: ${result.url} refused the join (HTTP ${signal.httpStatus})`
    : signal.status === "fail" ? `Signal: could not reach ${result.url}${signal.reason ? ` (${signal.reason})` : ""}`
    : signal.status === "inconclusive" ? "Signal: no answer before the test timed out"
    : signal.status === "cancelled" ? "Signal: cancelled" : "Signal: not run";
  const media = (kind: ProbeKind, step: MediaResult): Row => {
    const name = `Media over ${transport(kind, step.port)}`;
    const sentence = step.status === "pass"
      ? kind === "udp" ? `${name}: connected${step.ms !== undefined ? ` in ${step.ms} ms` : ""}`
        : `${name}: connected (slower, but calls work)`
      : step.status === "fail" && step.relay ? `${name}: no direct path; media went through a TURN relay instead`
      : step.status === "fail" ? `${name}: no packets came back${step.reason ? ` (${step.reason})` : ""}`
      // Found in review: the row says what the summary relies on.
      : step.status === "inconclusive" && step.delivered ? `${name}: reached the server; whether it went direct is not known${step.reason ? ` (${step.reason})` : ""}`
      : step.status === "inconclusive" ? `${name}: ${step.reason ? `not known (${step.reason})` : "no answer before the test timed out"}`
      : step.status === "cancelled" ? `${name}: cancelled`
      : `${name}: not run`;
    return { key: kind, tone: TONES[step.status], word: WORDS[step.status], sentence };
  };
  return [
    { key: "signal", tone: TONES[signal.status], word: WORDS[signal.status], sentence: signalSentence },
    media("udp", udp),
    media("tcp", tcp),
  ];
}

const NOTE = "Tested just now from this browser. Colleagues on other networks may differ.";

/**
 * The overall sentence. Found in review: media the server reported receiving (an inconclusive row marked delivered)
 * counts as media through for every rule below, so each transport keeps its own result; only whether it went direct
 * is unknown, and the sentence says so.
 */
export function summary(result: RunResult): Summary {
  const unknown = PROBES.filter((kind) => result[kind].status === "inconclusive" && result[kind].delivered);
  // Found in review: a cancelled run, or one whose join failed, says only that.
  const settled = [result.signal, result.udp, result.tcp].some((step) => step.status === "cancelled") || result.signal.status !== "pass";
  if (unknown.length === 0 || settled) return outcome(result);
  const lifted: RunResult = { ...result };
  for (const kind of unknown) lifted[kind] = { ...result[kind], status: "pass" };
  const base = outcome(lifted);
  const notes = unknown.map((kind) => `Media over ${transport(kind, result[kind].port)} reached the server, but whether it went direct is not known.`);
  return { ...base, sentence: `${base.sentence} ${notes.join(" ")}` };
}

/**
 * The overall sentence for results where every finished step is known. UDP passing with TCP failing is a pass with a note; TCP alone is calls that work
 * but slower. A blocked path has two causes (this network, or the server's firewall), so both are named.
 */
function outcome(result: RunResult): Summary {
  const { signal, udp, tcp } = result;
  const udpName = transport("udp", udp.port);
  const tcpName = transport("tcp", tcp.port);
  // Found in review: a rule to copy names the exact port, or there is none ("allow udp from anywhere" opens all).
  const allow = (...steps: Array<[ProbeKind, MediaResult]>) =>
    steps.every(([, step]) => step.port) ? `allow ${steps.map(([kind, step]) => `${kind} ${step.port}`).join(" and ")} from anywhere` : null;
  const statuses = [signal.status, udp.status, tcp.status];
  if (statuses.includes("cancelled")) {
    return { tone: "neutral", sentence: "Test cancelled. Nothing from it is still running.", rule: null, note: NOTE };
  }
  if (signal.status === "fail") {
    // Found in review: a refused token is the app's LiveKit key (or a clock), not the network; told by the server's
    // HTTP status, never by guessing from its message.
    if (signal.httpStatus === 401 || signal.httpStatus === 403) {
      return { tone: "fail", rule: null, note: NOTE,
        sentence: `The call service at ${result.url} refused this server's access token (HTTP ${signal.httpStatus}). Most often LIVEKIT_API_KEY and LIVEKIT_API_SECRET in .env.production do not match the call server's keys; otherwise check that the clocks on this server and the call server agree.` };
    }
    // Found in review: a 5xx can come from the proxy in front of the call server, before LiveKit sees the join.
    if (signal.httpStatus && signal.httpStatus >= 500) {
      return { tone: "fail", rule: null, note: NOTE,
        sentence: `Calls will not work from here: the address of the call service at ${result.url} answered HTTP ${signal.httpStatus}. Check that the call server is running and that the proxy in front of it (Caddy) reaches it.` };
    }
    if (signal.httpStatus) {
      return { tone: "fail", rule: null, note: NOTE,
        sentence: `Calls will not work from here: the call service at ${result.url} answered, but refused the join (HTTP ${signal.httpStatus}). The call server's log says why.` };
    }
    return { tone: "fail", rule: null, note: NOTE,
      // Found in review: livekit-client keeps no HTTP status when the websocket fails, so a proxy that answered 502
      // reads like no answer at all; both causes are named.
      sentence: `Calls will not work from here: this browser could not reach the call service at ${result.url}, or the proxy in front of it did not pass the connection on. Check that the call server's name points at this server, that port 443 is open, and that the call server is running behind Caddy.` };
  }
  if (signal.status !== "pass" || statuses.some((status) => status === "inconclusive" || status === "not-run")) {
    // Found in review: media through a TURN relay is a known, working path even when the other check did not finish.
    if (udp.relay || tcp.relay) {
      return { tone: "warn", rule: null, note: NOTE, sentence: "Calls will work from here, through your TURN relay. The direct checks did not all finish, so whether calls can skip the relay is not known; run the test again." };
    }
    if (udp.status === "pass") {
      return { tone: "pass", rule: null, note: NOTE, sentence: "Calls will work from here. The TCP check did not finish, so whether calls work on networks that block UDP is not known." };
    }
    // Found in review: TCP media got through, so calls work; only UDP is not known.
    if (tcp.status === "pass") {
      return { tone: "pass", rule: null, note: NOTE, sentence: "Calls will work from here over TCP. The UDP check did not finish, so whether calls can use the faster UDP path is not known; run the test again." };
    }
    // Found in review: a UDP failure is known even when the TCP check did not finish.
    if (udp.status === "fail" && !udp.relay) {
      return { tone: "warn", note: NOTE, rule: allow(["udp", udp]),
        sentence: `${udpName} did not get through: either this network blocks outgoing UDP, or the server's firewall does not let ${udpName} in. The TCP check did not finish, so whether calls work from here is not known; run the test again.` };
    }
    // Found in review: a TCP failure is known too when the UDP check did not finish.
    if (tcp.status === "fail" && !tcp.relay) {
      return { tone: "warn", note: NOTE, rule: allow(["tcp", tcp]),
        sentence: `${tcpName} did not get through, so people on networks that block UDP may not be able to join. The UDP check did not finish, so whether calls work from here is not known; run the test again.` };
    }
    return { tone: "neutral", rule: null, note: NOTE, sentence: "The test did not finish, so the result is not known. Run it again; if it keeps timing out, the network or the server is slow to answer." };
  }
  if (udp.status === "pass" && tcp.status === "pass") {
    return { tone: "pass", rule: null, note: NOTE, sentence: "Calls will work from here." };
  }
  // Found in review: the advice to open a port names the port, or says how to find it; never a whole protocol.
  const openIt = (name: string, step: MediaResult) => (step.port ? `Open ${name} at your provider's firewall.` : `Open the call server's ${name} port (livekit.production.yaml) at your provider's firewall.`);
  // Found in review: a transport whose media a TURN relay carried did get through, only not directly; say so.
  if (udp.status === "pass" && tcp.relay) {
    return { tone: "pass", rule: null, note: NOTE,
      sentence: `Calls will work from here. Direct ${tcpName} did not get through, but your TURN relay carried it, so people on networks that block UDP rely on the relay. ${openIt(tcpName, tcp)}` };
  }
  if (udp.status === "pass") {
    return { tone: "pass", rule: null, note: NOTE,
      sentence: `Calls will work from here. ${tcpName} did not get through, so people on networks that block UDP may not be able to join. ${openIt(tcpName, tcp)}` };
  }
  if (tcp.status === "pass" && udp.relay) {
    return { tone: "warn", note: NOTE, rule: allow(["udp", udp]),
      sentence: `Calls will work from here. Direct ${udpName} did not get through, but your TURN relay carried it: either this network blocks outgoing UDP, or the server's firewall does not let ${udpName} in. ${openIt(udpName, udp)}` };
  }
  if (tcp.status === "pass") {
    return { tone: "warn", note: NOTE, rule: allow(["udp", udp]),
      sentence: `Calls will work from here, but slower. ${udpName} did not get through: either this network blocks outgoing UDP, or the server's firewall does not let ${udpName} in. ${openIt(udpName, udp)}` };
  }
  // Found in review: media that got through a TURN relay is a working call, not an outage.
  if (udp.relay || tcp.relay) {
    return { tone: "warn", note: NOTE, rule: allow(["udp", udp], ["tcp", tcp]),
      sentence: `Calls will work from here, through your TURN relay only: no direct media got through on ${udpName} or ${tcpName}. Relayed calls are slower and use the relay's bandwidth; open them at your provider's firewall for direct calls.` };
  }
  return { tone: "fail", note: NOTE, rule: allow(["udp", udp], ["tcp", tcp]),
    sentence: `Calls will not work from here: no media got through on ${udpName} or ${tcpName}, and no TURN relay is set up in the default configuration. Either this network blocks them, or the server's firewall does not let them in.` };
}
