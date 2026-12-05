/**
 * The connection test's probes, run inside the probe page's own iframe (src/app/connection-test/page.tsx), so
 * the RTCPeerConnection they patch is the iframe's, never the one an office call on /admin uses.
 * docs/proposals/connection-test.md is the authority: each probe is its own Room forced to one transport by
 * dropping the server's candidates of the other protocol, publishes a synthetic canvas track (no device
 * prompt), and passes only on a non-relay local candidate, the forced remote protocol, growing bytes and a
 * receiver report. Every await is followed by a cancel check, and cleanup closes every peer connection the
 * probe created, whatever livekit-client did (a failed signal join leaks one, the spike found).
 */
import { LocalVideoTrack, Room, RoomEvent, Track } from "livekit-client";
import { DEADLINES, type MediaResult, type ProbeKind, type RunResult, type SignalResult } from "./plan";

export class ProbeCancelled extends Error {
  constructor() { super("cancelled"); }
}

type Seen = Record<ProbeKind, Set<number>>;

/** "udp" or "tcp" from an ICE candidate line (`candidate:<f> <component> <transport> <priority> <ip> <port> typ ...`). */
export function candidateParts(line: string): { protocol: ProbeKind | null; port: number | null } {
  const fields = line.replace(/^a=/, "").replace(/^candidate:/, "").trim().split(/\s+/);
  const protocol = fields[2]?.toLowerCase();
  const port = Number(fields[5]);
  return { protocol: protocol === "udp" || protocol === "tcp" ? protocol : null, port: Number.isInteger(port) && port > 0 ? port : null };
}

/** An SDP with the candidates of the other protocol dropped; the ports of both are noted in `seen`. */
export function filterSdp(sdp: string, keep: ProbeKind, seen: Seen): string {
  return sdp.split(/\r\n|\n/).filter((line) => {
    if (!line.startsWith("a=candidate:")) return true;
    const { protocol, port } = candidateParts(line);
    if (protocol && port) seen[protocol].add(port);
    return protocol === null || protocol === keep;
  }).join("\r\n");
}

type Filter = { created: RTCPeerConnection[]; restore: () => void };

/**
 * Patches this window's RTCPeerConnection so the connections created from now on drop the server's candidates of
 * the other protocol, trickled or in the SDP. Instances are patched, not the prototype; `restore` puts the
 * original constructor back.
 */
export function installFilter(win: Window & typeof globalThis, keep: ProbeKind, seen: Seen): Filter {
  const Original = win.RTCPeerConnection;
  const created: RTCPeerConnection[] = [];
  function Filtered(configuration?: RTCConfiguration): RTCPeerConnection {
    const pc = new Original(configuration);
    created.push(pc);
    const addIceCandidate = pc.addIceCandidate.bind(pc);
    pc.addIceCandidate = ((candidate?: RTCIceCandidateInit | null) => {
      const { protocol, port } = candidateParts(candidate?.candidate ?? "");
      if (protocol && port) seen[protocol].add(port);
      if (protocol && protocol !== keep) return Promise.resolve();
      return addIceCandidate(candidate ?? undefined);
    }) as RTCPeerConnection["addIceCandidate"];
    const setRemoteDescription = pc.setRemoteDescription.bind(pc);
    pc.setRemoteDescription = ((description: RTCSessionDescriptionInit) =>
      setRemoteDescription(description?.sdp ? { type: description.type, sdp: filterSdp(description.sdp, keep, seen) } : description)) as RTCPeerConnection["setRemoteDescription"];
    return pc;
  }
  Filtered.prototype = Original.prototype;
  Object.defineProperty(Filtered, "generateCertificate", { value: Original.generateCertificate?.bind(Original) });
  win.RTCPeerConnection = Filtered as unknown as typeof RTCPeerConnection;
  return { created, restore: () => { win.RTCPeerConnection = Original; } };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `promise`, or a rejection after `ms` or as soon as the run is cancelled. */
function bounded<T>(promise: Promise<T>, ms: number, signal: AbortSignal, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(new ProbeCancelled()); return; }
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); reject(new Error(`${what} took longer than ${ms / 1000} s`)); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new ProbeCancelled()); };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); reject(error); });
  });
}

/** The HTTP status livekit-client kept on a refused join (ConnectionError: `status`, or `context.status`). */
function httpStatusOf(error: unknown): { httpStatus?: number } {
  const { status, context } = (error ?? {}) as { status?: unknown; context?: { status?: unknown } };
  const value = typeof status === "number" ? status : typeof context?.status === "number" ? context.status : undefined;
  return value === undefined ? {} : { httpStatus: value };
}

function check(signal: AbortSignal) {
  if (signal.aborted) throw new ProbeCancelled();
}

type Path = { bytes: number; report: boolean; protocol: string | null; localType: string | null; port: number | null };

/**
 * What all the readings of one probe's media window prove, decided once over all of them, in order; the first is the
 * baseline. Found in review: running flags that later readings overwrote lost or misplaced evidence, so nothing here
 * depends on which reading came last except the closing reason.
 *
 * A direct proof is, on the forced protocol from a local candidate that is not a relay (an unnamed one counts as
 * direct but cannot prove), bytes past the start, the server's receipt report and a named local candidate, in any of
 * those readings. Without a relay, every reading counts. Found in review: once a TURN relay appears, its bytes and its
 * (per-sender) receipt cannot be told apart from the direct path's, so the relay case keeps to plain answers
 * (docs/proposals/connection-test.md#as-built):
 * - a named direct path, then the relay: a pass on proof from before the move, otherwise inconclusive;
 * - a window that used the relay from the start: a relay delivery on the relay's own growth (from the last reading
 *   before it) and a receipt; growth that cannot be put on either path, or a switch back to a direct path without
 *   fresh proof, is inconclusive; only a window where no media moved keeps the direct failure and its advice.
 * Bytes that grew on this protocol, not through a relay, by a path not proven are inconclusive, never a firewall
 * fault. `closed`: the last attempt found every connection closed.
 */
export function mediaVerdict(kind: ProbeKind, readings: Path[], closed: boolean): MediaResult {
  if (readings.length === 0) return { status: "inconclusive", reason: "this browser did not report how the test video was sent" };
  const onPath = readings.filter((reading) => reading.protocol === kind);
  const port = [...onPath].reverse().find((reading) => reading.port !== null)?.port ?? null;
  const isRelay = (reading: Path) => reading.localType === "relay";
  const isDirect = (reading: Path) => reading.protocol === kind && !isRelay(reading);
  const proves = (span: Path[]) => {
    const direct = span.filter(isDirect);
    return direct.some((reading) => reading.bytes > span[0].bytes) && direct.some((reading) => reading.report) && direct.some((reading) => reading.localType !== null);
  };
  const relayFrom = readings.findIndex(isRelay);
  if (relayFrom !== -1) {
    const before = readings.slice(0, relayFrom);
    // A named direct path was in use, then the browser moved to the relay: proof from before the move, or nothing.
    if (before.some((reading) => isDirect(reading) && reading.localType !== null)) {
      if (proves(before)) return { status: "pass", port };
      return { status: "inconclusive", port, reason: "the browser switched between a TURN relay and a direct path during the test" };
    }
    // Otherwise the relay is the path this window used (earlier readings had not named one).
    const lastRelay = readings.findLastIndex(isRelay);
    if (readings.slice(relayFrom).some(isDirect)) {
      if (lastRelay + 1 < readings.length && proves(readings.slice(lastRelay + 1))) return { status: "pass", port };
      return { status: "inconclusive", port, reason: "the browser switched between a TURN relay and a direct path during the test" };
    }
    // Found in review: the relay is measured from the last reading before it (the first reading is taken at once,
    // before a pair is chosen), so a relay that carried media from its first named reading is credited with it.
    const relayed = readings.slice(relayFrom).filter((reading) => isRelay(reading) && reading.protocol === kind);
    const relayBase = readings[Math.max(0, relayFrom - 1)].bytes;
    if (relayed.some((reading) => reading.bytes > relayBase) && relayed.some((reading) => reading.report)) {
      return { status: "fail", port, relay: true, reason: "only a TURN relay answered" };
    }
    // Found in review: bytes that grew before the relay was named may be either path's: not a firewall fault.
    if (before.some((reading) => reading.bytes > readings[0].bytes)) {
      return { status: "inconclusive", port, reason: "media went out, but this browser did not say which path carried it" };
    }
    return { status: "fail", port, reason: "only a TURN relay answered, and no media was confirmed through it" };
  }
  if (proves(readings)) return { status: "pass", port };
  // Bytes that grew on this protocol, or on a path the browser did not name (the probe allowed only this protocol's
  // candidates), prove the port answered (ICE and DTLS finished on it): not a firewall fault. With the receipt report
  // the media reached the server; only whether it went direct is unknown.
  const baseline = readings[0].bytes;
  const grew = readings.some((reading) => reading.bytes > baseline && (reading.protocol === kind || reading.protocol === null));
  if (grew) {
    const named = readings.some((reading) => isDirect(reading) && reading.bytes > baseline);
    const receipt = readings.some((reading) => reading.report);
    if (!receipt && named) return { status: "inconclusive", port, reason: "media went out, but the server's receipt report did not arrive in time" };
    return receipt
      ? { status: "inconclusive", port, delivered: true, reason: "media reached the server, but this browser did not say which of its addresses sent it" }
      : { status: "inconclusive", port, reason: "media went out, but this browser did not say which path carried it" };
  }
  const last = readings[readings.length - 1];
  const reason = closed ? "the connection closed before the test video was confirmed"
    : last.protocol && last.protocol !== kind ? `the connection used ${last.protocol.toUpperCase()}`
    : !last.report ? "the server did not report receiving it" : "no packets went out";
  return { status: "fail", port, reason };
}

/** Time for the media window; tests pass their own, so nothing there depends on the machine's speed (found in review). */
export type Clock = { now: () => number; sleep: (ms: number) => Promise<unknown> };
const REAL_CLOCK: Clock = { now: () => performance.now(), sleep };

/** What the connection carrying the probe's video says about its path, or null when none sends video yet. */
export async function pathOf(pcs: RTCPeerConnection[]): Promise<Path | null> {
  for (const pc of pcs) {
    if (pc.connectionState === "closed") continue;
    const stats = await pc.getStats();
    const values = [...stats.values()] as Array<Record<string, unknown>>;
    const outbound = values.find((entry) => entry.type === "outbound-rtp" && entry.kind === "video");
    if (!outbound) continue;
    const transport = values.find((entry) => entry.type === "transport");
    const pair = (transport?.selectedCandidatePairId && stats.get(transport.selectedCandidatePairId as string))
      ?? values.find((entry) => entry.type === "candidate-pair" && entry.state === "succeeded" && (entry.nominated || entry.selected));
    const local = pair ? stats.get(pair.localCandidateId as string) : undefined;
    const remote = pair ? stats.get(pair.remoteCandidateId as string) : undefined;
    return {
      bytes: Number(outbound.bytesSent ?? 0),
      report: values.some((entry) => entry.type === "remote-inbound-rtp" && entry.kind === "video"),
      protocol: (remote?.protocol as string | undefined)?.toLowerCase() ?? null,
      localType: (local?.candidateType as string | undefined) ?? null,
      port: typeof remote?.port === "number" ? remote.port : null,
    };
  }
  return null;
}

/** A canvas drawn on a timer (animation frames stop in a background tab): a low-rate video track, no device. */
function canvasTrack(doc: Document): { track: MediaStreamTrack; stop: () => void } {
  const canvas = doc.createElement("canvas");
  canvas.width = 320;
  canvas.height = 180;
  const context = canvas.getContext("2d");
  let frame = 0;
  // The frames only have to change so the encoder sends something; no one ever sees them.
  const draw = () => {
    if (!context) return;
    frame += 1;
    const shade = (frame % 2) * 128 + 32;
    // design-allow: a test pattern on a canvas that is encoded and sent, never shown on screen
    context.fillStyle = `rgb(${shade} ${shade} ${shade})`;
    context.fillRect(0, 0, canvas.width, canvas.height);
    // design-allow: the same never-shown test pattern
    context.fillStyle = `rgb(${255 - shade} ${255 - shade} ${255 - shade})`;
    context.fillText(String(frame), 10, 20);
  };
  draw();
  const timer = setInterval(draw, 200);
  const [track] = canvas.captureStream(5).getVideoTracks();
  return { track, stop: () => { clearInterval(timer); track.stop(); } };
}

export type ProbeOutcome = { signal: SignalResult; media: MediaResult };

/** One probe: join, publish, see media go out and come back on `kind`, leave. Never throws but a cancel (ProbeCancelled). */
export async function runProbe({ kind, url, token, signal, win = window, clock = REAL_CLOCK }: {
  kind: ProbeKind; url: string; token: string; signal: AbortSignal; win?: Window & typeof globalThis; clock?: Clock;
}): Promise<ProbeOutcome> {
  // Found in review: a cancel that lands between probes must not start a connection at all.
  check(signal);
  const seen: Seen = { udp: new Set(), tcp: new Set() };
  const filter = installFilter(win, kind, seen);
  const room = new Room({ adaptiveStream: false, dynacast: false });
  const started = clock.now();
  const elapsed = () => Math.round(clock.now() - started);
  let signalMs: number | undefined;
  room.on(RoomEvent.SignalConnected, () => { signalMs ??= elapsed(); });
  let canvas: ReturnType<typeof canvasTrack> | null = null;
  const port = () => [...seen[kind]][0] ?? null;
  try {
    try {
      await bounded(room.connect(url, token, { autoSubscribe: false, websocketTimeout: DEADLINES.signal, peerConnectionTimeout: DEADLINES.ice }),
        DEADLINES.signal + DEADLINES.ice, signal, "joining");
    } catch (error) {
      if (error instanceof ProbeCancelled) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      if (signalMs === undefined) return { signal: { status: "fail", reason, ...httpStatusOf(error) }, media: { status: "not-run", port: port() } };
      return { signal: { status: "pass", ms: signalMs }, media: { status: "fail", port: port(), reason: "no connection" } };
    }
    check(signal);
    signalMs ??= elapsed();
    canvas = canvasTrack(win.document);
    const local = new LocalVideoTrack(canvas.track, undefined, true);
    try {
      await bounded(room.localParticipant.publishTrack(local, { source: Track.Source.Camera, simulcast: false, videoEncoding: { maxBitrate: 150_000, maxFramerate: 5 } }),
        DEADLINES.publish, signal, "publishing");
    } catch (error) {
      if (error instanceof ProbeCancelled) throw error;
      // Found in review: a publication refused or timed out says nothing about the ports; it is not a firewall fault.
      return { signal: { status: "pass", ms: signalMs }, media: { status: "inconclusive", port: port(), reason: `the test video could not be published (${error instanceof Error ? error.message : String(error)})` } };
    }
    check(signal);
    // Readings of the video connection until the window ends; mediaVerdict decides what they prove.
    const deadline = clock.now() + DEADLINES.media;
    // Found in review: no pass of the loop runs past the deadline, so the run fits its 45 s timer.
    const left = () => Math.max(0, deadline - clock.now());
    const readings: Path[] = [];
    let closed = false;
    // Found in review: the first reading, taken at once, is the baseline, so a background tab (timers about once a
    // second) still gets readings to compare inside the window; the window ends on a reading, never on a pause.
    for (;;) {
      // A slow stats read is no reading this time, not a failure (found in review); the last read gets time too.
      const read = await bounded(pathOf(filter.created), Math.max(250, Math.min(1_000, left())), signal, "reading the connection").catch((error: unknown) => {
        if (error instanceof ProbeCancelled) throw error;
        return undefined;
      });
      check(signal);
      // Found in review: "closed" only when every connection is; an open one without video statistics is not.
      if (read === null) closed = filter.created.every((pc) => pc.connectionState === "closed" || pc.connectionState === "failed");
      else if (read) { readings.push(read); closed = false; }
      const verdict = mediaVerdict(kind, readings, closed);
      if (verdict.status === "pass") return { signal: { status: "pass", ms: signalMs }, media: { ...verdict, ms: elapsed(), port: verdict.port ?? port() } };
      if (left() <= 0) break;
      // The pause is bounded only by a cancel and the run's own timer, never by a deadline of its own.
      await bounded(clock.sleep(Math.min(250, left())), DEADLINES.run, signal, "waiting");
    }
    const verdict = mediaVerdict(kind, readings, closed);
    return { signal: { status: "pass", ms: signalMs }, media: { ...verdict, port: verdict.port ?? port() } };
  } catch (error) {
    // Found in review: after the join, anything but a cancel is a fault in this browser (a canvas that cannot
    // capture), not a network result: the row is inconclusive, the other probe still runs, the results so far stand.
    if (error instanceof ProbeCancelled) throw error;
    return { signal: { status: "pass", ms: signalMs ?? elapsed() }, media: { status: "inconclusive", port: port(), reason: error instanceof Error ? error.message : String(error) } };
  } finally {
    canvas?.stop();
    await Promise.race([room.disconnect().catch(() => {}), sleep(DEADLINES.cleanup)]);
    for (const pc of filter.created) { try { pc.close(); } catch { /* already closed */ } }
    filter.restore();
  }
}

/** Both probes, UDP first; a signal join that fails on the first leaves both media rows not run. */
export async function runAll({ url, probes, signal, onProgress, win = window, clock = REAL_CLOCK }: {
  url: string; probes: Record<ProbeKind, string>; signal: AbortSignal; onProgress: (result: RunResult) => void; win?: Window & typeof globalThis; clock?: Clock;
}): Promise<RunResult> {
  const result: RunResult = { url, signal: { status: "not-run" }, udp: { status: "not-run" }, tcp: { status: "not-run" } };
  const udp = await runProbe({ kind: "udp", url, token: probes.udp, signal, win, clock });
  result.signal = udp.signal;
  result.udp = udp.media;
  onProgress({ ...result });
  if (udp.signal.status !== "pass") return result;
  check(signal);
  const tcp = await runProbe({ kind: "tcp", url, token: probes.tcp, signal, win, clock });
  // The second probe's join failing leaves its media row not run; the first probe's result stands.
  result.tcp = tcp.signal.status === "pass" ? tcp.media : { status: "not-run", port: tcp.media.port, reason: tcp.signal.reason };
  onProgress({ ...result });
  return result;
}
