# Browser connection test: measurements and chosen probe

> **This records the measurements behind the test.** It picks how the "Calls from
> your network" test on `/admin` checks UDP and TCP, and sets its deadlines. The
> test is built: [As built](#as-built) lists what the build added or changed.

## Goal

An instance admin opens `/admin#calls`, presses one button, and learns whether a
browser on their network can reach this server's call service: the signal
connection, media over UDP 7882, and media over TCP 7881. The test must tell
"UDP blocked, TCP works" apart from "everything works", finish within 45 s,
never ask for the microphone or camera, and leave nothing running when it is
cancelled or the admin navigates away.

## Decision: our own probes, not LiveKit's `ConnectionCheck`

`ConnectionCheck` in livekit-client 2.23.0 does not fit. Read in
`node_modules/livekit-client/dist/livekit-client.esm.mjs`:

| Behaviour | Where | Problem |
|---|---|---|
| `ConnectionProtocolCheck.perform` awaits the UDP check, then the TCP check, with no catch | around line 37361 | A UDP failure throws before TCP is tried: exactly the case we must report |
| Its canvas loop calls `requestAnimationFrame` forever; cleanup only removes the canvas | around lines 37400-37416 | The loop keeps running after the check |
| `PublishAudioCheck` calls `createLocalAudioTrack` | in the same file | Prompts for the microphone |
| `simulateScenario("force-udp")` has no case in the switch | around line 36054 | The "UDP" step forces nothing |

So the test runs two probes of its own, one after the other, each a separate
`Room` with its own token, each forced to one transport.

## Decision: force the transport by filtering the server's candidates

Three ways to force a transport were measured:

1. **`simulateScenario("force-tcp")` after publishing.** The room reconnects in
   about 2 s and the new peer connection reaches `connected`, but no media is
   sent on it for at least 11 s afterwards (Linux and macOS, every run). Not
   usable.
2. **Reading which candidate pair ICE picked.** With LiveKit in Docker Desktop on
   macOS, the browser sometimes nominated the TCP pair first on an open network
   and never showed a UDP pair, so a TCP pair does not prove UDP failed. Not
   usable.
3. **Filtering the server's ICE candidates on the probe's own peer
   connections.** Chosen. While a probe runs, each `RTCPeerConnection` the probe
   creates drops remote candidates of the other protocol, both trickled ones
   (`addIceCandidate`) and those inside the remote SDP (`setRemoteDescription`).
   The wrapper patches instances, not the prototype. Results were exact in
   every run below.

## Decision: the probe owns its peer connections

`CallProvider` stays mounted on `/admin`, and livekit-client creates peer
connections through the page's global `RTCPeerConnection`. A wrapper on the
page's global could catch an office call that reconnects during the test, filter
its candidates and close it during cleanup. So the probe runs in its own
same-origin iframe with its own copy of livekit-client: the wrapper patches only
the iframe's `RTCPeerConnection`, and removing the iframe on cancel or
navigation ends everything it created. The page keeps the "leave your call to
run the test" guard as well: the button is off while this tab is in a call. The
build does not test cancellation while an office call reconnects.

## What a pass means

A probe passes only when all of these hold on its peer connection:

- ICE reached `connected` on a selected pair whose remote candidate has the
  forced protocol and this server's port for it (7882 for UDP, 7881 for TCP);
- the selected local candidate is not `relay`, so a TURN server the browser uses
  cannot stand in for a direct path (custom TURN is supported, PRODUCTION.md);
- `outbound-rtp` `bytesSent` grows;
- a `remote-inbound-rtp` report arrives for the track: LiveKit's receiver
  report, which proves the server received the media and that packets come
  back over the same path.

A synthetic, low-bitrate canvas video track (320x180, at most 150 kbps) carries
the media; there is no audio and no device prompt. Measured rate: about 13 kbps.
The canvas is drawn on a timer, not with animation frames, which stop in a
background tab.

## Measurements

Setup, repeatable with Docker on Linux (the harness was a throwaway; the build's
Playwright tests are its repeatable form):

- LiveKit `livekit/livekit-server:v1.13.11` at the digest pinned in
  `release.base.json`, with one UDP port and one TCP port like
  `livekit.production.yaml`, but `use_external_ip: false` and `node_ip` set to
  its address on a private Docker network (production uses `use_external_ip:
  true`).
- Chromium from `mcr.microsoft.com/playwright:v1.57.0-noble` on the same
  network, with `NET_ADMIN` so `iptables -A OUTPUT -d <livekit> -p udp --dport
  <udp port> -j DROP` (and the TCP equivalents) block one transport in the
  browser's container.
- livekit-client 2.23.0's UMD build in a plain page; tokens signed with the
  server's key, `hidden` as in the spec; `peerConnectionTimeout` set to 10 s
  (the default is 15 s); the signal timeout left at its 15 s default.
- Each probe: connect, publish the canvas track, wait for bytes, then for the
  receiver report, then disconnect. Peer connections and animation callbacks are
  counted through wrappers after `disconnect()` and the probe's cleanup.

Results (times from `connect()` start, LAN between browser and server):

| Case | Runs | Result | Time |
|---|---|---|---|
| Open network, no filter | 5 | UDP chosen every time | media at 215-250 ms |
| Open network, UDP-only probe | 10 | pass | media at 210-244 ms; receiver report 1.01-1.02 s later (measured in 5 runs) |
| Open network, TCP-only probe | 10 | pass | media at 317-329 ms; receiver report 1.01-1.02 s later (measured in 5 runs) |
| UDP blocked (iptables), UDP-only probe | 3 | fail: `could not establish pc connection` | at the 10 s peer-connection timeout |
| UDP blocked (iptables), TCP-only probe | 6 | pass | media at 318-334 ms; receiver report 1.01-1.02 s later (measured in 3 runs) |
| TCP 7881 blocked, TCP-only probe | 2 | fail | at the 10 s timeout |
| TCP 7881 blocked, UDP-only probe | 2 | pass | media at 214-216 ms |
| UDP and TCP blocked, no filter | 2 | fail | at the 10 s timeout |
| Signal port blocked | 2 | fail: `room connection has timed out (signal)` | 15 s (the default) |
| Hidden participant publishes | 1 | pass; an observer in the room sees no one | media at 226 ms |
| Cancel 150 ms after start | 3 | clean | 0 open peer connections |
| Cancel during blocked ICE (3 s) | 2 | clean | 0 open peer connections |

Every receiver report showed 0 packets lost. After every probe except the two
signal failures (below): 0 open peer connections, 0 pending animation callbacks,
and the track `ended`. After each probe ended, `ListParticipants` showed the room
empty within 12 ms; in a separate check of a hidden probe, `GetParticipant` found
it while connected and answered 404 right after `disconnect()`.

## Findings the implementation must handle

- **A failed signal connection leaks a peer connection.** After the signal
  timeout and `disconnect()`, one `RTCPeerConnection` stayed open (both runs; the
  harness did not close it). The probe's cleanup closes every peer connection it
  created, whatever livekit-client did; removing the iframe does the same.
- **Hidden participants are listed but not counted.** `ListParticipants` and
  `GetParticipant` include the hidden probe; `ListRooms` reports
  `num_participants: 0`. A leak check lists the run's room (`ListParticipants`,
  as the browser test does) or uses `GetParticipant` per probe identity, never
  the room's count.
- **Cancel must be checked after every await.** A cancel that lands between
  `connect()` and `publishTrack()` must stop the probe there; the spike harness
  did not, and failed on its next step (harmlessly, but the real probe must not).
- **Chromium's `--webrtc-ip-handling-policy=disable_non_proxied_udp` is not a UDP
  block.** On macOS it pushed every connection to TCP; on Linux the UDP-only
  probe still passed with it. Automated tests block UDP with iptables (GitHub's
  Ubuntu runners have `sudo`), not with this flag.
- **UDP through Docker Desktop on macOS is unreliable.** With LiveKit in Docker
  Desktop, 2 of 3 UDP-only probes failed on an open network, and unfiltered runs
  often picked TCP. A developer running the test against a local Docker Desktop
  LiveKit can see a false "UDP failed". The measurements above are from Linux.
- **A blocked path has two possible causes.** The tests blocked UDP on the
  browser's side; a real failure can be the admin's network (outbound UDP
  blocked) or the server's firewall (inbound UDP 7882 closed). The result names
  both and describes the provider rule ("allow UDP 7882 from anywhere") rather
  than presenting it as a command.

## Deadlines

The numbers above are on a LAN; the internet adds round trips, so the deadlines
keep wide margins. The release rehearsal (a real VM) re-measures them.

| Step | Deadline | Measured |
|---|---|---|
| Token request | 3 s | not measured (same-origin request) |
| Signal join, each probe | 5 s (`websocketTimeout`) | under 200 ms |
| ICE connected, each probe | 7 s (`peerConnectionTimeout`) | 75-190 ms |
| Publish acknowledged, each probe | 4 s (our own timer; livekit-client waits up to 10 s) | about 40 ms |
| Bytes and receiver report, each probe | 3 s after publishing | about 1.0 s |
| Cleanup, each probe | 1 s | under 20 ms |

Per probe at most 5 + 7 + 4 + 3 + 1 = 20 s; with the token, 3 + 20 + 20 = 43 s (the
build gave the token request 3 s and took the second from ICE; the last statistics
read of the media window may run up to 250 ms past it).
One 45 s timer, started when the button is pressed, also bounds the whole run: a
step still running when it fires ends as "inconclusive (timed out)".

How a failed step affects the other rows:

- The first probe's signal join fails: Signal fails, and both media rows are
  "not run".
- The second probe's signal join fails: the first probe's media result stands,
  and only the second media row is "not run" (an inconclusive state, neither
  PASS nor FAIL).

## The approved layout, in words

The approved mockup (variant C) is a section titled "Calls from your network"
with one line of explanation ("Checks that a browser on this network can reach
this server's call service.") and a primary button, "Test my connection". Below
it, one row per check, each with a 2 px coloured rule on the left, a monospace
status word (PASS, FAIL) and a plain sentence: "Signal: connected to
wss://livekit.example.org in 140 ms", "Media over UDP 7882: no packets came
back", "Media over TCP 7881: connected (slower, but calls work)". Then a summary
row with its own rule: the overall sentence ("Calls will work from here, but
slower. Open UDP 7882 at your provider's firewall."), a rule block with a Copy
button ("allow udp 7882 from anywhere"), and a muted note ("Tested just now from
this browser. Colleagues on other networks may differ."). Hairlines separate
sections; no cards, no tinted fills. The build adds a status for "not run", and
the summary names both possible causes of a blocked path (above).

## As built

What the build added or changed on review, beyond the measurements above:

- **INCONCLUSIVE is never a firewall fault.** A row is inconclusive when the browser,
  not the network, stopped the check. That happens in three cases. The browser never
  reported its statistics. The test video could not be published. Or media went out on
  the forced protocol, but the server's receipt report did not arrive in time or the
  browser did not name the local address that sent it. An inconclusive row carries no
  firewall rule.
- **A pass needs proof on the forced path.** Bytes that grow, the server's receipt
  report, the forced protocol, and a known local candidate that is not a relay.
  Media that got through only by a TURN relay is a FAIL of the direct check, and the
  summary says calls work through the relay.
- **A refused join is judged by the server's HTTP status.** A 401 or 403 names
  `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`, or clocks on the two servers that
  disagree. A 5xx names the proxy in front of the call server, which may have
  answered for it. Any other status says the call service answered but refused the
  join. A failure with no status is reported as the call service, or the proxy in
  front of it, not passing the connection on. livekit-client keeps no HTTP status
  when the websocket fails, so a 502 from Caddy reads the same as no answer.
- **Received media is a working call.** When the server's receipt report came but
  the browser did not name its local address, the row is inconclusive and the
  summary still says calls work. Only whether the media went direct is unknown, and
  each transport keeps its own result next to it.
- **One verdict over every reading.** The probe keeps each statistics reading of its
  media window, the first taken at once as the baseline, and decides once over all
  of them (`mediaVerdict` in `src/lib/connection-test/probe.ts`), so the order the
  browser reports things in changes nothing. The receipt, the growth and the named
  address may come from different readings of the direct path. Bytes that grew on
  this protocol, not through a relay, by a path not proven, or on a path the
  browser did not name, are inconclusive, never a firewall fault.
- **A TURN relay gets plain answers.** Once a relay appears, its bytes and its
  receipt report cannot be told apart from the direct path's. A named direct path
  that proved itself before the browser moved to the relay is a pass; one that had
  not is inconclusive. In a window that used the relay from the start, the relay's
  own growth and receipt are a relay delivery, and a window where no media moved at
  all means direct did not get through, which keeps the advice to open the port.
  Growth that cannot be put on either path, or a switch back to a direct path
  without fresh proof, is inconclusive, with no advice either way.
- **One room per run** (`connection-test-<nonce>-<user id>`). The call-access sweep
  closes a test room older than two minutes, or one whose owner is a known user who
  is no longer an instance admin. A room whose owner this database does not know is
  left alone, so another install that shares the call server keeps its own rooms.
- **The endpoint** is `POST /api/livekit/connection-test`. Only instance admins can
  use it; anyone else gets a 404. It checks that the request comes from the app's own
  page: `Sec-Fetch-Site`, or else an `Origin` that matches the request or `APP_URL`.
  Each admin gets six runs a minute. Each run gets one hidden, video-only token per
  probe, valid for 60 seconds.

