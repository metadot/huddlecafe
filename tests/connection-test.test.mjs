import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NextRequest } from "next/server";
import * as livekit from "livekit-server-sdk";
import { loader } from "./support/source-loader.mjs";

const plan = () => loader({})("src/lib/connection-test/plan.ts");
// The development key pair livekit.yaml defines, as tests/livekit.test.mjs reads it.
const [, apiKey, apiSecret] = readFileSync("livekit.yaml", "utf8").match(/keys:\s*\n\s+(\w+):\s*(\S+)/);
const admin = { id: "admin-1", name: "Ops", email: "ops@example.com", status: "active", instanceAdminSource: "granted" };
const member = { ...admin, id: "member-1", email: "member@example.com", instanceAdminSource: null };

const result = (signal, udp, tcp, ports = { udp: 7882, tcp: 7881 }) => ({
  url: "wss://livekit.example.org",
  signal: typeof signal === "string" ? { status: signal, ms: 140 } : signal,
  udp: { status: udp, ms: 230, port: ports.udp },
  tcp: { status: tcp, ms: 320, port: ports.tcp },
});

// Value: protects=every combination of the three checks reads as the right outcome (UDP and TCP pass; UDP alone
// is a pass with a note; TCP alone works but slower, with the firewall rule to copy; neither fails, naming both
// causes; a failed signal leaves media not run; a timeout or cancel never reads as a pass or a fail); fails_when=a
// combination is mislabelled, colour carries the result alone, or a port is hard-coded; why_new=connection test
// (9b); seam=pure functions; no_claim=the probes themselves (below)
test("the outcome table covers every result, in words, with the server's own ports", () => {
  const { rows, summary } = plan();
  const expect = (input, tone, sentence, rule = null) => {
    const outcome = summary(input);
    assert.equal(outcome.tone, tone, JSON.stringify(input));
    assert.match(outcome.sentence, sentence);
    assert.equal(outcome.rule, rule);
    assert.match(outcome.note, /Colleagues on other networks may differ/);
  };
  expect(result("pass", "pass", "pass"), "pass", /^Calls will work from here\.$/);
  expect(result("pass", "pass", "fail"), "pass", /TCP 7881 did not get through.*networks that block UDP/);
  expect(result("pass", "fail", "pass"), "warn", /but slower\. UDP 7882 did not get through: either this network blocks outgoing UDP, or the server's firewall/, "allow udp 7882 from anywhere");
  expect(result("pass", "fail", "fail"), "fail", /no media got through on UDP 7882 or TCP 7881, and no TURN relay is set up in the default configuration/, "allow udp 7882 and tcp 7881 from anywhere");
  expect(result("fail", "not-run", "not-run"), "fail", /could not reach the call service at wss:\/\/livekit\.example\.org/);
  expect(result("pass", "pass", "not-run"), "pass", /TCP check did not finish/);
  expect(result("pass", "inconclusive", "not-run"), "neutral", /did not finish/);
  expect(result("inconclusive", "inconclusive", "inconclusive"), "neutral", /did not finish/);
  expect(result("pass", "pass", "cancelled"), "neutral", /cancelled/);

  // Ports come from the server's own candidates; none known, none shown.
  assert.match(summary(result("pass", "fail", "pass", { udp: 50000, tcp: 50001 })).rule, /^allow udp 50000 from anywhere$/);
  // Found in review: no rule to copy without the exact port ("allow udp from anywhere" would open every port).
  assert.equal(summary(result("pass", "fail", "pass", { udp: null, tcp: null })).rule, null);
  assert.equal(summary(result("pass", "fail", "fail", { udp: 7882, tcp: null })).rule, null);

  // Found in review: media through a TURN relay is a working call, named as such, not an outage.
  const relayed = result("pass", "fail", "fail");
  relayed.udp.relay = true;
  const viaRelay = summary(relayed);
  assert.equal(viaRelay.tone, "warn");
  assert.match(viaRelay.sentence, /^Calls will work from here, through your TURN relay only/);
  assert.match(rows(relayed)[1].sentence, /went through a TURN relay instead/);

  // Found in review: a relay path that worked stays visible when the other check did not finish.
  const relayUnfinished = result("pass", "fail", "not-run");
  relayUnfinished.udp.relay = true;
  assert.match(summary(relayUnfinished).sentence, /^Calls will work from here, through your TURN relay\./);

  // Found in review: a refused key is named as such, not as an unreachable server, and only by the server's HTTP
  // status (its words are not a contract): a clock that is off reads the same way, so both are named.
  const refused = summary({ ...result("fail", "not-run", "not-run"), signal: { status: "fail", reason: "token is expired", httpStatus: 401 } });
  assert.match(refused.sentence, /refused this server's access token \(HTTP 401\)\. Most often LIVEKIT_API_KEY.*clocks on this server and the call server agree/);
  assert.match(rows({ ...result("fail", "not-run", "not-run"), signal: { status: "fail", httpStatus: 401 } })[0].sentence, /refused the join \(HTTP 401\)/, "the row says the server answered, as the summary does");
  // Found in review: with no HTTP status (livekit-client keeps none when the websocket fails), the proxy is named too.
  assert.match(summary({ ...result("fail", "not-run", "not-run"), signal: { status: "fail", reason: "websocket error" } }).sentence, /or the proxy in front of it did not pass the connection on/);
  // Found in review: a 5xx may be the proxy in front of the call server, so the proxy is named.
  assert.match(summary({ ...result("fail", "not-run", "not-run"), signal: { status: "fail", httpStatus: 502 } }).sentence, /answered HTTP 502\. Check that the call server is running and that the proxy/);
  // Found in review: any other refusal is an answer too, never DNS or port advice.
  assert.match(summary({ ...result("fail", "not-run", "not-run"), signal: { status: "fail", httpStatus: 404 } }).sentence, /answered, but refused the join \(HTTP 404\)/);
  for (const reason of ["could not establish signal connection: 401 unauthorized", "invalid token"]) {
    assert.match(summary({ ...result("fail", "not-run", "not-run"), signal: { status: "fail", reason } }).sentence, /^Calls will not work from here: this browser could not reach/, reason);
  }
  // Found in review: TCP media that got through stands when UDP is not known.
  assert.match(summary(result("pass", "inconclusive", "pass")).sentence, /^Calls will work from here over TCP\./);
  // Found in review: no advice to open a whole protocol.
  const noPort = summary(result("pass", "fail", "pass", { udp: null, tcp: 7881 }));
  assert.doesNotMatch(noPort.sentence, /Open UDP at/);
  assert.match(noPort.sentence, /Open the call server's UDP port \(livekit\.production\.yaml\)/);

  // Found in review: a UDP failure is named even when the TCP check did not finish.
  const unfinished = summary(result("pass", "fail", "not-run"));
  assert.equal(unfinished.tone, "warn");
  assert.match(unfinished.sentence, /^UDP 7882 did not get through.*The TCP check did not finish/);
  assert.equal(unfinished.rule, "allow udp 7882 from anywhere");

  // Found in review: a TCP failure is named even when the UDP check did not finish.
  // Found in review: media the server received is a working call even when its path is not known.
  const deliveredUdp = result("pass", "inconclusive", "fail");
  deliveredUdp.udp.delivered = true;
  assert.match(summary(deliveredUdp).sentence, /^Calls will work from here\. TCP 7881 did not get through.*Media over UDP 7882 reached the server, but whether it went direct is not known\.$/);
  assert.match(summary(deliveredUdp).sentence, /Open TCP 7881 at your provider.s firewall\./);
  assert.match(rows(deliveredUdp)[1].sentence, /reached the server; whether it went direct is not known/);
  // Found in review: each transport keeps its own result next to a delivered one.
  const deliveredWithTcp = result("pass", "inconclusive", "pass");
  deliveredWithTcp.udp.delivered = true;
  assert.equal(summary(deliveredWithTcp).tone, "pass");
  assert.match(summary(deliveredWithTcp).sentence, /^Calls will work from here\. Media over UDP 7882 reached the server/);
  // Found in review: a relay that carried UDP is named as such next to delivered TCP, with the rule for direct UDP.
  const relayedUdp = result("pass", "fail", "inconclusive");
  relayedUdp.udp.relay = true;
  relayedUdp.tcp.delivered = true;
  assert.match(summary(relayedUdp).sentence, /^Calls will work from here\. Direct UDP 7882 did not get through, but your TURN relay carried it/);
  assert.equal(summary(relayedUdp).rule, "allow udp 7882 from anywhere");
  // Found in review: a cancelled run says only that it was cancelled.
  const cancelledAfterUdp = result("pass", "inconclusive", "cancelled");
  cancelledAfterUdp.udp.delivered = true;
  assert.equal(summary(cancelledAfterUdp).sentence, "Test cancelled. Nothing from it is still running.");
  const udpBlockedTcpDelivered = result("pass", "fail", "inconclusive");
  udpBlockedTcpDelivered.tcp.delivered = true;
  assert.equal(summary(udpBlockedTcpDelivered).tone, "warn");
  assert.equal(summary(udpBlockedTcpDelivered).rule, "allow udp 7882 from anywhere");
  assert.match(summary(udpBlockedTcpDelivered).sentence, /^Calls will work from here, but slower\. UDP 7882 did not get through/);
  const tcpBlocked = summary(result("pass", "inconclusive", "fail"));
  assert.equal(tcpBlocked.tone, "warn");
  assert.match(tcpBlocked.sentence, /^TCP 7881 did not get through.*The UDP check did not finish/);
  assert.equal(tcpBlocked.rule, "allow tcp 7881 from anywhere");

  const table = rows(result("pass", "fail", "pass"));
  assert.deepEqual(table.map((row) => [row.key, row.word, row.tone]), [["signal", "PASS", "pass"], ["udp", "FAIL", "fail"], ["tcp", "PASS", "pass"]]);
  assert.match(table[0].sentence, /^Signal: connected to wss:\/\/livekit\.example\.org in 140 ms$/);
  assert.match(table[1].sentence, /^Media over UDP 7882: no packets came back/);
  assert.match(table[2].sentence, /^Media over TCP 7881: connected \(slower, but calls work\)$/);
  assert.deepEqual(rows(result("fail", "not-run", "not-run")).map((row) => row.word), ["FAIL", "NOT RUN", "NOT RUN"]);
  assert.deepEqual(rows(result("pass", "pass", "inconclusive")).map((row) => row.word), ["PASS", "PASS", "INCONCLUSIVE"]);
});

// Value: protects=the test's rooms and identities can never be read as an office or a user (occupancy, doors,
// capacity and the sweep all key on OFFICE_ROOM_PREFIX), and its deadlines add up to the one 45 s timer;
// fails_when=a probe room could be taken for an office or the budget overruns; why_new=connection test (9b);
// seam=the shared constants; no_claim=LiveKit's own room handling
test("the test's rooms are never offices, and its deadlines fit one 45 s timer", () => {
  const { connectionTestRoom, connectionTestIdentity, DEADLINES } = plan();
  const { OFFICE_ROOM_PREFIX, userIdFromIdentity } = loader({})("src/lib/livekit/index.ts");
  const { connectionTestOwner } = plan();
  assert.ok(!connectionTestRoom("u1", "abcde12345").startsWith(OFFICE_ROOM_PREFIX));
  assert.equal(connectionTestOwner(connectionTestRoom("u-1-x", "abcde12345")), "u-1-x", "a user id with dashes reads back whole");
  for (const other of ["connection-test-u1", "connection-test-ABCDE12345-u1", "connection-test-abcde12345", "office-x"]) assert.equal(connectionTestOwner(other), null, other);
  const identity = connectionTestIdentity("u1", "abc", "udp");
  assert.equal(identity, "conntest-u1-abc-udp");
  assert.notEqual(userIdFromIdentity(identity), "u1", "never a user's own identity");
  // Found in review: the bounds the probe code applies (the join is bounded at signal + ICE, no loop pass runs past
  // the media deadline, cleanup), the token, and a second for the probe page to load.
  const probe = DEADLINES.signal + DEADLINES.ice + DEADLINES.publish + DEADLINES.media + DEADLINES.cleanup;
  assert.ok(DEADLINES.token + 1_000 + 2 * probe <= DEADLINES.run, `${DEADLINES.token + 1_000 + 2 * probe} ms`);
  const source = readFileSync("src/lib/connection-test/probe.ts", "utf8");
  assert.match(source, /DEADLINES\.signal \+ DEADLINES\.ice, signal, "joining"/, "the join is bounded at exactly signal + ICE");
  // Found in review: a background tab runs timers about once a second, so the pause between readings has no
  // deadline of its own, only the run's timer (the tests run the window on a virtual clock, so this is read here).
  assert.match(source, /clock\.sleep\(Math\.min\(250, left\(\)\)\), DEADLINES\.run, signal, "waiting"/);
});

function route({ user = admin, configured = true } = {}) {
  return loader({
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/livekit/server": { getLiveKitServerConfig: () => (configured ? { apiKey, apiSecret, host: "http://localhost:7880" } : null) },
    "@/lib/public-urls": { liveKitUrl: () => "wss://livekit.example.org", appUrl: () => "https://office.example.org" },
  })("src/app/api/livekit/connection-test/route.ts");
}
const ask = (headers = { "sec-fetch-site": "same-origin" }) => new NextRequest("http://localhost:3000/api/livekit/connection-test", { method: "POST", headers });

// Value: protects=only an instance admin gets tokens (everyone else a 404, as the page), one hidden identity per
// probe in the admin's own test room, video only, no data, five minutes, and six runs a minute; fails_when=a member
// gets a token, probes share an identity, the token shows in calls or publishes data, or the limit is missing;
// why_new=connection test endpoint (9b); seam=getCurrentUser and the LiveKit config; no_claim=LiveKit's enforcement
test("the endpoint gives instance admins one hidden token per probe, and nobody else anything", async (t) => {
  globalThis[Symbol.for("huddlecafe.connection-test-limiter")] = undefined;
  t.after(() => { globalThis[Symbol.for("huddlecafe.connection-test-limiter")] = undefined; });
  for (const user of [null, member, { ...admin, status: "deactivated" }]) {
    const response = await route({ user }).POST(ask());
    assert.equal(response.status, 404, JSON.stringify(user));
    assert.equal((await response.json()).code, "NOT_FOUND");
  }
  assert.equal((await route({ configured: false }).POST(ask())).status, 503);

  // Found in review: only this app's own page may start a run (a POST, same origin), so no other site can spend
  // an admin's runs; refused before any run is counted.
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }, {}]) {
    const refused = await route().POST(ask(headers));
    assert.equal(refused.status, 403, JSON.stringify(headers));
    assert.equal((await refused.json()).code, "CROSS_SITE");
  }
  assert.equal((await route().POST(ask({ origin: "http://localhost:3000" }))).status, 200, "an Origin of this server");
  // Found in review: behind the proxy the request's own origin is not the public one; APP_URL's counts.
  assert.equal((await route().POST(ask({ origin: "https://office.example.org" }))).status, 200, "the public origin (APP_URL)");
  const response = await route().POST(ask());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const body = await response.json();
  assert.equal(body.url, "wss://livekit.example.org");
  // Found in review: each run its own room, the owner readable from its name.
  assert.match(body.room, /^connection-test-[a-z0-9]{10}-admin-1$/);
  const { connectionTestOwner } = plan();
  assert.equal(connectionTestOwner(body.room), "admin-1");
  assert.notEqual(body.room, (await (await route().POST(ask())).json()).room, "a new room for every run");
  assert.deepEqual(Object.keys(body.probes), ["udp", "tcp"]);
  const verifier = new livekit.TokenVerifier(apiKey, apiSecret);
  const claims = await Promise.all(["udp", "tcp"].map((probe) => verifier.verify(body.probes[probe])));
  assert.notEqual(claims[0].sub, claims[1].sub, "never the same identity twice");
  for (const [index, probe] of ["udp", "tcp"].entries()) {
    const { sub, video, exp, nbf } = claims[index];
    assert.match(sub, new RegExp(`^conntest-admin-1-[A-Za-z0-9_-]{10}-${probe}$`));
    assert.equal(video.room, body.room);
    assert.equal(video.roomJoin, true);
    assert.equal(video.hidden, true);
    assert.equal(video.canPublish, true);
    assert.equal(video.canPublishData, false);
    assert.deepEqual(video.canPublishSources, ["camera"]);
    assert.equal(exp - nbf, 60, "found in review: one minute, enough to join within a run");
  }

  // Six runs a minute per admin, counted once per run; the seventh is refused before any token is made.
  for (let run = 5; run <= 6; run++) assert.equal((await route().POST(ask())).status, 200, `run ${run}`);
  const limited = await route().POST(ask());
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).code, "CONNECTION_TEST_RATE_LIMITED");
  assert.equal(limited.headers.get("Retry-After"), "60");
  const other = await route({ user: { ...admin, id: "admin-2" } }).POST(ask());
  assert.equal(other.status, 200, "another admin's runs are their own");
});

const probeModule = (livekitStub) => loader({ "livekit-client": livekitStub })("src/lib/connection-test/probe.ts");
const SDP = [
  "v=0",
  "a=candidate:1 1 udp 2130706431 203.0.113.10 7882 typ host",
  "a=candidate:2 1 tcp 1671430143 203.0.113.10 7881 typ host tcptype passive",
  "a=end-of-candidates",
].join("\r\n");

// Value: protects=a probe keeps only the server's candidates of its own protocol, trickled or in the SDP, notes
// both ports, patches only the connections it creates and restores the window's constructor; fails_when=the other
// protocol slips through, the global prototype is changed, or the constructor is left patched; why_new=the chosen
// way to force a transport (docs/proposals/connection-test.md); seam=a fake RTCPeerConnection; no_claim=a browser's ICE
test("a probe keeps only its own protocol's candidates, on its own connections", async () => {
  const { candidateParts, filterSdp, installFilter } = probeModule({});
  assert.deepEqual(candidateParts("candidate:1 1 UDP 2130706431 203.0.113.10 7882 typ host"), { protocol: "udp", port: 7882 });
  assert.deepEqual(candidateParts("a=candidate:2 1 tcp 1 203.0.113.10 7881 typ host tcptype passive"), { protocol: "tcp", port: 7881 });
  const seen = { udp: new Set(), tcp: new Set() };
  assert.doesNotMatch(filterSdp(SDP, "udp", seen), /tcptype/);
  assert.match(filterSdp(SDP, "tcp", seen), /tcptype passive/);
  assert.deepEqual([...seen.udp, ...seen.tcp], [7882, 7881]);

  const added = [];
  let remote = null;
  class FakePc {
    addIceCandidate(candidate) { added.push(candidate.candidate); return Promise.resolve(); }
    setRemoteDescription(description) { remote = description.sdp; return Promise.resolve(); }
  }
  const win = { RTCPeerConnection: FakePc };
  const before = FakePc.prototype.addIceCandidate;
  const ports = { udp: new Set(), tcp: new Set() };
  const filter = installFilter(win, "tcp", ports);
  const pc = new win.RTCPeerConnection();
  await pc.addIceCandidate({ candidate: "candidate:1 1 udp 2130706431 203.0.113.10 7882 typ host" });
  await pc.addIceCandidate({ candidate: "candidate:2 1 tcp 1671430143 203.0.113.10 7881 typ host tcptype passive" });
  await pc.setRemoteDescription({ type: "offer", sdp: SDP });
  assert.deepEqual(added, ["candidate:2 1 tcp 1671430143 203.0.113.10 7881 typ host tcptype passive"]);
  assert.doesNotMatch(remote, / udp /);
  assert.equal(filter.created.length, 1);
  assert.equal(FakePc.prototype.addIceCandidate, before, "the prototype is untouched");
  filter.restore();
  assert.equal(win.RTCPeerConnection, FakePc);
});

/** A LiveKit room and a browser, faked to the edges the probe touches. */
function fakeWorld({ signal = true, connect = "ok", kept = (protocol) => protocol, relay = false, report = true, hold = null, statsFail = false, onConnect = () => {}, localKnown = true, publishFails = false, signalStatus, vanishAfter = Infinity, losePairAfter = Infinity, localAfter = 0, videoGoneAfter = Infinity } = {}) {
  const events = { closed: 0, disconnected: 0 };
  class FakePc {
    constructor() { this.connectionState = "connected"; this.protocol = null; this.bytes = 0; }
    addIceCandidate() { return Promise.resolve(); }
    setRemoteDescription(description) {
      // The candidate that survives the filter is the path the connection takes.
      this.protocol = /a=candidate:\S+ 1 (udp|tcp)/.exec(description.sdp)?.[1] ?? null;
      return Promise.resolve();
    }
    getStats() {
      if (statsFail) return Promise.reject(new Error("stats unavailable"));
      this.reads = (this.reads ?? 0) + 1;
      if (this.reads > vanishAfter) { this.connectionState = "closed"; return Promise.resolve(new Map()); }
      if (this.reads > videoGoneAfter) return Promise.resolve(new Map());
      this.bytes += 1000;
      if (this.reads > losePairAfter) return Promise.resolve(new Map([["out", { type: "outbound-rtp", kind: "video", bytesSent: this.bytes }]]));
      const entries = [
        ["out", { type: "outbound-rtp", kind: "video", bytesSent: this.bytes }],
        ["t", { type: "transport", selectedCandidatePairId: "pair" }],
        ["pair", { type: "candidate-pair", state: "succeeded", localCandidateId: "local", remoteCandidateId: "remote" }],
        ...(localKnown && this.reads > localAfter ? [["local", { type: "local-candidate", candidateType: relay ? "relay" : "host" }]] : []),
        ["remote", { type: "remote-candidate", protocol: kept(this.protocol), port: this.protocol === "tcp" ? 7881 : 7882 }],
      ];
      if (typeof report === "function" ? report(this.reads) : report) entries.push(["in", { type: "remote-inbound-rtp", kind: "video" }]);
      return Promise.resolve(new Map(entries));
    }
    close() { this.connectionState = "closed"; events.closed += 1; }
  }
  const win = {
    RTCPeerConnection: FakePc,
    document: { createElement: () => ({ getContext: () => ({ fillRect() {}, fillText() {} }), captureStream: () => ({ getVideoTracks: () => [{ stop() {} }] }) }) },
  };
  class Room {
    constructor() { this.handlers = {}; this.localParticipant = { publishTrack: () => (publishFails ? Promise.reject(new Error("publication refused")) : Promise.resolve()) }; }
    on(event, handler) { this.handlers[event] = handler; return this; }
    async connect() {
      events.connects = (events.connects ?? 0) + 1;
      onConnect(events.connects);
      if (hold) await hold;
      if (!signal) throw Object.assign(new Error("could not establish signal connection"), signalStatus ? { status: signalStatus } : {});
      this.handlers.signalConnected?.();
      const pc = new win.RTCPeerConnection();
      await pc.setRemoteDescription({ type: "offer", sdp: SDP });
      if (connect !== "ok") throw new Error("could not establish pc connection");
    }
    async disconnect() { events.disconnected += 1; }
  }
  const stub = { Room, RoomEvent: { SignalConnected: "signalConnected" }, Track: { Source: { Camera: "camera" } }, LocalVideoTrack: class {} };
  return { win, stub, events };
}

// Value: protects=the run passes only on media over the forced protocol from a non-relay candidate with a
// receiver report; a failed signal leaves both media rows not run; a failed connection fails that row only; a
// cancel stops it; every connection the probe made is closed and the room left, whatever happened; fails_when=a
// TCP pair passes the UDP row, a relay or a missing report passes, a failure leaks a connection, or a cancel runs
// on; why_new=connection test probes (9b); seam=a fake Room and RTCPeerConnection; no_claim=a real browser and
// LiveKit (the real-browser test)
test("a run passes only on real media over each forced transport, and leaves nothing open", async () => {
  // Found in review: the media window runs on a virtual clock, so no case depends on the machine's speed.
  const virtualClock = (stretch = (ms) => ms) => { let now = 0; return { now: () => now, sleep: (ms) => { now += stretch(ms); return Promise.resolve(); } }; };
  const run = async (options, signal = new AbortController().signal, clock = virtualClock()) => {
    const world = fakeWorld(options);
    const { runAll } = probeModule(world.stub);
    const progress = [];
    const result = await runAll({ url: "wss://livekit.example.org", probes: { udp: "u", tcp: "t" }, signal, win: world.win, onProgress: (step) => progress.push(step), clock });
    return { result, world, progress };
  };
  const open = await run();
  assert.deepEqual([open.result.signal.status, open.result.udp.status, open.result.tcp.status], ["pass", "pass", "pass"]);
  assert.equal(open.result.udp.port, 7882);
  assert.equal(open.result.tcp.port, 7881);
  assert.equal(open.progress.length, 2, "each probe reports as it ends");
  assert.equal(open.world.events.closed, 2, "every connection closed");
  assert.equal(open.world.events.disconnected, 2, "both rooms left");
  assert.equal(open.world.win.RTCPeerConnection.name, "FakePc", "the constructor is restored");

  const noSignal = await run({ signal: false });
  assert.deepEqual([noSignal.result.signal.status, noSignal.result.udp.status, noSignal.result.tcp.status], ["fail", "not-run", "not-run"]);
  assert.equal(noSignal.world.events.disconnected, 1, "the second probe never ran");

  const noIce = await run({ connect: "fail" });
  assert.deepEqual([noIce.result.signal.status, noIce.result.udp.status, noIce.result.tcp.status], ["pass", "fail", "fail"]);
  assert.equal(noIce.world.events.closed, 2, "a failed connection is still closed");

  const wrongPath = await run({ kept: () => "tcp" });
  assert.equal(wrongPath.result.udp.status, "fail", "a TCP path never passes the UDP row");
  assert.match(wrongPath.result.udp.reason, /used TCP/);
  assert.equal(wrongPath.result.tcp.status, "pass");

  const viaRelay = await run({ relay: true });
  assert.match(viaRelay.result.udp.reason, /TURN relay/);
  assert.equal(viaRelay.result.udp.relay, true, "media got through, only by the relay");

  // Found in review: a probe's own failure after the join is that probe's row, never the end of the run.
  // Found in review: statistics that never read say nothing about the network: inconclusive, never a firewall fault.
  const noStats = await run({ statsFail: true });
  assert.deepEqual([noStats.result.signal.status, noStats.result.udp.status, noStats.result.tcp.status], ["pass", "inconclusive", "inconclusive"]);
  assert.equal(noStats.world.events.closed, 2, "still closed");
  // Found in review: bytes that grew on the forced protocol prove the port answered; a late receipt report is
  // inconclusive, never a firewall fault.
  const noReport = await run({ report: false });
  assert.equal(noReport.result.udp.status, "inconclusive");
  assert.match(noReport.result.udp.reason, /receipt report did not arrive/);
  // Found in review: a direct pass needs a known local candidate; media that went out without one is not known,
  // never a firewall fault.
  const unnamed = await run({ localKnown: false });
  assert.equal(unnamed.result.udp.status, "inconclusive");
  assert.match(unnamed.result.udp.reason, /did not say which of its addresses/);
  assert.equal(unnamed.result.udp.delivered, true, "the server reported receiving it");
  // Found in review: a later read that lost the connection does not erase media already seen going out.
  const vanished = await run({ localKnown: false, vanishAfter: 3 });
  assert.equal(vanished.result.udp.status, "inconclusive");
  const lostPair = await run({ localKnown: false, losePairAfter: 3 });
  assert.equal(lostPair.result.udp.status, "inconclusive", "a read that lost the pair keeps what earlier reads proved");
  // Found in review: a receipt report seen once stays seen.
  assert.equal((await run({ localKnown: false, report: (read) => read === 2 })).result.udp.delivered, true);
  // Found in review: a background tab runs timers about once a second; the pause between reads stretching past a
  // second is not a failure of the run.
  const throttled = await run({}, undefined, virtualClock((ms) => (ms === 250 ? 1_100 : ms)));
  assert.equal(throttled.result.udp.status, "pass", throttled.result.udp.reason);
  // Found in review: a relay confirmed by a later read wins over earlier reads that had not named the local address.
  const lateRelay = await run({ relay: true, localAfter: 2 });
  assert.equal(lateRelay.result.udp.status, "fail");
  assert.equal(lateRelay.result.udp.relay, true);
  // Found in review: a connection that went away is said so, not described by its last reading.
  assert.match((await run({ kept: () => "tcp", vanishAfter: 2 })).result.udp.reason, /connection closed before the test video was confirmed/);
  // Found in review: an open connection whose video statistics went missing is not a closed one.
  assert.match((await run({ kept: () => "tcp", videoGoneAfter: 2 })).result.udp.reason, /the connection used TCP/);
  // Found in review: a refused join keeps the server's HTTP status, so the summary can name the key.
  assert.equal((await run({ signal: false, signalStatus: 401 })).result.signal.httpStatus, 401);
  // Found in review: a publication refused is inconclusive, never a firewall fault.
  const unpublished = await run({ publishFails: true });
  assert.equal(unpublished.result.udp.status, "inconclusive");
  assert.match(unpublished.result.udp.reason, /could not be published \(publication refused\)/);

  // A cancel while the first probe joins stops the run there, and still leaves nothing open.
  const controller = new AbortController();
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const world = fakeWorld({ hold });
  const { runAll, ProbeCancelled } = probeModule(world.stub);
  const pending = runAll({ url: "wss://x", probes: { udp: "u", tcp: "t" }, signal: controller.signal, win: world.win, onProgress: () => {} });
  controller.abort();
  release();
  await assert.rejects(pending, (error) => error instanceof ProbeCancelled);
  assert.equal(world.events.disconnected, 1);
  assert.equal(world.win.RTCPeerConnection.name, "FakePc");

  // Found in review: a cancel that lands as the first probe ends starts no second connection.
  const between = new AbortController();
  const second = fakeWorld({ onConnect: () => {} });
  const probes = probeModule(second.stub);
  const run2 = probes.runAll({ url: "wss://x", probes: { udp: "u", tcp: "t" }, signal: between.signal, win: second.win, onProgress: () => between.abort() });
  await assert.rejects(run2, (error) => error instanceof probes.ProbeCancelled);
  assert.equal(second.events.connects, 1, "the TCP probe never connected");
});

// Value: protects=a run that ends early (the 45 s timer, a cancel) marks only its unfinished steps, and after a
// failed signal the media rows stay "not run"; fails_when=a finished result is overwritten or a never-run step
// reads as timed out; why_new=connection test component (9b); seam=the component's pure helper; no_claim=the UI
test("a run that ends early marks only its unfinished steps", () => {
  const { settle } = loader({
    "@/components/office/call-provider": { useCall: () => ({}) },
    "@/components/ui/button": { Button: () => null },
  })("src/components/admin/connection-test.tsx");
  const partial = { url: "wss://x", signal: { status: "pass", ms: 1 }, udp: { status: "pass", ms: 2, port: 7882 }, tcp: { status: "not-run" } };
  assert.deepEqual(settle(partial, "inconclusive").tcp, { status: "inconclusive" });
  assert.equal(settle(partial, "inconclusive").udp.status, "pass");
  const failed = { url: "wss://x", signal: { status: "fail" }, udp: { status: "not-run" }, tcp: { status: "not-run" } };
  assert.deepEqual(settle(failed, "cancelled"), failed);
  assert.deepEqual(settle({ url: "wss://x", signal: { status: "not-run" }, udp: { status: "not-run" }, tcp: { status: "not-run" } }, "cancelled").signal, { status: "cancelled" });
});

// Value: protects=the media verdict is decided once over every reading, so their order cannot erase or misplace
// evidence: a receipt in the first reading counts, a relay is credited only with bytes it carried, a relay confirmed
// earlier survives a later incomplete reading, and readings naming the address and carrying the receipt combine;
// fails_when=a later reading overwrites what an earlier one proved; why_new=found in review (9b, pass 7);
// seam=mediaVerdict; no_claim=a real browser's statistics
test("the media verdict reads every reading, in any order", () => {
  const { mediaVerdict } = probeModule({});
  const r = (bytes, fields = {}) => ({ bytes, report: false, protocol: "udp", localType: "host", port: 7882, ...fields });
  // A receipt report in the first reading, growth later on the same direct path: a pass.
  assert.equal(mediaVerdict("udp", [r(0, { report: true }), r(1000)], false).status, "pass");
  // The address named in one reading, the receipt in another: a pass.
  assert.equal(mediaVerdict("udp", [r(0), r(1000, { localType: null, report: true }), r(2000)], false).status, "pass");
  // Growth before the pair switched to a relay, then no growth on the relay: the relay carried nothing.
  const switched = mediaVerdict("udp", [r(0, { localType: null }), r(1000, { localType: null }), r(1000, { localType: "relay", report: true }), r(1000, { localType: "relay", report: true })], false);
  assert.notEqual(switched.relay, true, JSON.stringify(switched));
  // A relay that carried media with its own receipt, then a reading that lost the pair: still a relay.
  const kept = mediaVerdict("udp", [r(0, { localType: "relay" }), r(1000, { localType: "relay", report: true }), r(2000, { protocol: null, localType: null, port: null })], false);
  assert.deepEqual([kept.status, kept.relay], ["fail", true]);
  // A relay confirmed after readings that had not named the address wins over them.
  const late = mediaVerdict("udp", [r(0, { localType: null }), r(1000, { localType: null }), r(1000, { localType: "relay" }), r(2000, { localType: "relay", report: true })], false);
  assert.deepEqual([late.status, late.relay], ["fail", true]);
  // A relay that answered is named before a connection that closed.
  assert.equal(mediaVerdict("udp", [r(0, { localType: "relay" })], true).reason, "only a TURN relay answered, and no media was confirmed through it");
  assert.equal(mediaVerdict("udp", [r(0)], true).reason, "the connection closed before the test video was confirmed");
  assert.equal(mediaVerdict("udp", [], false).status, "inconclusive");
  // Bytes a relay carried before a switch to a direct pair are not credited to the direct path.
  assert.notEqual(mediaVerdict("udp", [r(0, { localType: "relay" }), r(1000, { localType: "relay", report: true }), r(1000, { report: true })], false).status, "pass");
  // Found in review: direct, then relay, then direct: the relay's bytes and receipt are not the direct path's.
  for (const readings of [[r(0), r(1100, { localType: "relay", report: true }), r(1100, { report: true })], [r(0), r(500, { localType: "relay", report: true }), r(600, { report: true })]]) {
    assert.notEqual(mediaVerdict("udp", readings, false).status, "pass", JSON.stringify(readings.map((x) => [x.localType, x.bytes])));
  }
  // Found in review: one direct reading after a relay that carried nothing is not a firewall fault.
  assert.notEqual(mediaVerdict("udp", [r(0, { localType: "relay" }), r(0, { localType: "relay" }), r(900, { report: true })], false).status, "fail");
  assert.notEqual(mediaVerdict("udp", [r(0, { protocol: null, localType: null }), r(400, { localType: "relay" }), r(900, { report: true })], false).status, "fail");
  // Found in review: relay growth without a relay receipt keeps the direct failure (and its advice), never "path unknown".
  const relayNoReceipt = mediaVerdict("udp", [r(0, { localType: "relay" }), r(1100, { localType: "relay" }), r(2000, { localType: "relay" })], false);
  assert.equal(relayNoReceipt.status, "fail");
  assert.notEqual(relayNoReceipt.relay, true);
  // Found in review: a relay's growth and receipt never make a later single direct reading delivered.
  assert.notEqual(mediaVerdict("udp", [r(0, { localType: "relay" }), r(1100, { localType: "relay" }), r(1100, { report: true })], false).delivered, true);
  // Found in review: unproven growth before a switch to the relay is never a firewall fault.
  assert.equal(mediaVerdict("udp", [r(0), r(900), r(900, { localType: "relay" })], false).status, "inconclusive");
  assert.equal(mediaVerdict("udp", [r(0, { protocol: null, localType: null }), r(900, { protocol: null, localType: null, report: true }), r(900, { localType: "relay", report: true })], false).status, "inconclusive");
  // Found in review: a relay that carried media from its first named reading is a relay delivery, not "no media".
  for (const readings of [[r(0, { protocol: null, localType: null }), r(900, { localType: "relay", report: true })], [r(0, { protocol: null, localType: null }), r(900, { localType: "relay", report: true }), r(900, { localType: "relay", report: true })]]) {
    const verdict = mediaVerdict("udp", readings, false);
    assert.deepEqual([verdict.status, verdict.relay], ["fail", true]);
  }
  // Found in review: a direct path proven before a switch to a relay is a pass.
  assert.equal(mediaVerdict("udp", [r(0), r(900, { report: true }), r(900, { localType: "relay" }), r(2000, { localType: "relay", report: true })], false).status, "pass");
  // Growth seen before the browser named the pair counts for the direct path once it does (found in review).
  assert.equal(mediaVerdict("udp", [r(0, { protocol: null, localType: null }), r(0, { protocol: null, localType: null }), r(9000, { report: true })], false).status, "pass");
  // A reading that names the local candidate but not the remote one is a path the browser did not name.
  const halfNamed = mediaVerdict("udp", [r(0, { protocol: null }), r(4000, { protocol: null, report: true }), r(9000, { protocol: null, report: true })], false);
  assert.deepEqual([halfNamed.status, halfNamed.delivered], ["inconclusive", true]);
  // A browser that leaves out the candidate pair: media that grew, with the receipt, is not a firewall fault.
  const noPair = mediaVerdict("udp", [r(0), r(1000, { protocol: null, localType: null, port: null, report: true })], false);
  assert.deepEqual([noPair.status, noPair.delivered], ["inconclusive", true]);
});

// Value: protects=a damaged or foreign "last run" kept in the browser is dropped, never rendered (rendering one
// threw on every load of /admin); fails_when=a malformed entry reaches the page; why_new=found in review (9b);
// seam=the component's parser; no_claim=the UI
test("a damaged last result kept in the browser is dropped, not shown", () => {
  const { parseSaved, outcomeNote } = loader({
    "@/components/office/call-provider": { useCall: () => ({}) },
    "@/components/ui/button": { Button: () => null },
  })("src/components/admin/connection-test.tsx");
  const good = { at: 1, result: { url: "wss://x", signal: { status: "pass", ms: 40 }, udp: { status: "fail", port: 7882, reason: "blocked", relay: true }, tcp: { status: "pass", port: null } } };
  assert.deepEqual(parseSaved(JSON.stringify(good)), good);
  // Found in review: a result kept from an earlier visit never says it was tested just now.
  assert.doesNotMatch(outcomeNote("Tested just now from this browser.", true), /just now/);
  assert.equal(outcomeNote("Tested just now from this browser.", false), "Tested just now from this browser.");
  for (const bad of ['{"at":1,"result":{}}', '{"at":1}', "[]", "not json", null, JSON.stringify({ ...good, result: { ...good.result, udp: { status: "maybe" } } }), JSON.stringify({ ...good, at: "x" }),
    // Found in review: the optional fields the rows print are checked too.
    ...[{ port: "7882" }, { ms: "40" }, { reason: 5 }, { relay: "yes" }, { delivered: "yes" }, { httpStatus: "401" }].map((field) => JSON.stringify({ ...good, result: { ...good.result, udp: { status: "fail", ...field } } }))]) {
    assert.equal(parseSaved(bad), null, String(bad));
  }
});

// Value: protects=a connection-test room cannot outlive its run: the call-access sweep closes one older than two
// minutes, or whose owner is no longer an active instance admin, and leaves offices and young rooms of active admins
// (or of owners this database does not know) alone; fails_when=a deactivated admin's probe keeps publishing, or a
// running test is cut; why_new=found in review (9b); seam=a fake room service and database; no_claim=LiveKit's own
// room cleanup
test("the call-access sweep closes a connection-test room that outlives its run or its admin", async () => {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const owners = [
    { id: "admin", email: "a@example.com", status: "active", instanceAdminSource: "granted" },
    { id: "gone", email: "g@example.com", status: "deactivated", instanceAdminSource: "granted" },
    { id: "plain", email: "p@example.com", status: "active", instanceAdminSource: null },
  ];
  const rooms = [
    { name: "connection-test-aaaaaaaaaa-admin", creationTime: now - 10n },
    { name: "connection-test-bbbbbbbbbb-gone", creationTime: now - 10n },
    { name: "connection-test-cccccccccc-plain", creationTime: now - 10n },
    // Another install's on a shared LiveKit (an owner this database does not know), even old: left alone.
    { name: "connection-test-dddddddddd-elsewhere", creationTime: now - 600n },
    // Not a name this app makes: left alone.
    { name: "connection-test-admin", creationTime: now - 600n },
    { name: "connection-test-eeeeeeeeee-admin", creationTime: now - 600n },
  ];
  const deleted = [];
  // The owner as read again right before a deletion runs (the recheck's shape has no id); none: not found.
  let current = null;
  const chain = (rows) => ({ from: () => ({ where: () => ({ all: () => rows, get: () => rows[0] }), limit: () => ({ get: () => rows[0] }) }) });
  const { sweepCallAccess } = loader({
    "@/lib/db": { db: { select: (shape) => chain(shape?.instanceAdminSource ? (shape.id ? owners : (current ? [current] : [])) : [{ id: "admin" }]) } },
    "@/lib/livekit/server": { getLiveKitServerConfig: () => ({ apiKey: "k", apiSecret: "s", host: "http://lk" }) },
    "livekit-server-sdk": {
      RoomServiceClient: class {
        listRooms() { return Promise.resolve(rooms); }
        listParticipants() { return Promise.resolve([]); }
        deleteRoom(name) { deleted.push(name); return Promise.resolve(); }
      },
      DataPacket_Kind: {},
    },
  })("src/lib/livekit/eviction.ts");
  assert.equal(await sweepCallAccess(), true);
  assert.deepEqual(deleted.sort(), ["connection-test-bbbbbbbbbb-gone", "connection-test-cccccccccc-plain", "connection-test-eeeeeeeeee-admin"]);
  // Found in review: an owner who is an admin again by the time the deletion runs keeps a young room; an old room
  // is closed whatever its owner's rights.
  deleted.length = 0;
  current = { email: "p@example.com", status: "active", instanceAdminSource: "granted" };
  assert.equal(await sweepCallAccess(), true);
  assert.deepEqual(deleted.sort(), ["connection-test-eeeeeeeeee-admin"]);
});
