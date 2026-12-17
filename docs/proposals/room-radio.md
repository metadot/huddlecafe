# Room radio implementation plan

The [five-station design](../designs/room-radio.md) is approved. This proposal covers the pilot, how the room remembers a station and what to verify before production use. The development pilot uses [live radio](../designs/room-radio.md#listening-sources).

## What a teammate sees

Open **Radio** during a call. Five covers show the station names and genres. Browsing is silent. **Tune & listen** changes the station and starts playback for you. **Tune only** leaves you silent. Joining an existing broadcast takes one click on **Listen**.

| Action | Who can use it | Result |
|---|---|---|
| Tune or turn off in a personal office | The tenant while in the call | The saved choice survives an empty office. Even a visiting admin can only listen. |
| Tune or turn off in a shared room | Anyone in the call | One station for everyone. Off ends listening for all. A later tune requires a fresh Listen. |
| Listen | Each caller | Follow the selected live broadcast and later changes. Buffering can put listeners at slightly different points in the broadcast. |
| Mute or adjust radio volume | Each listener | Local only. Muting stays connected through station changes. Deafen silences voice and radio and preserves manual mute. |
| Stop listening | Each listener, including from the mini call | Disconnect immediately. A new station stays silent until the caller presses Listen again. |

Before Listen, explain that each broadcaster the room tunes to can see the listener’s IP address, even during mute. Never preload streams or preview on hover. Guests see who controls the office. A new visit begins silent.

## 1. Prove the call experience

Use direct HTTPS broadcasts and a disposable development store. Use the same access checks and station transitions planned for the permanent store. Run `ROOM_RADIO_LIVE=true make dev` to [try the pilot](../../CONTRIBUTING.md#try-room-radio). Production rejects this setting.

1. Join Common Room from three independent sessions, including a phone on a secure origin. Two people tap Listen. The third should hear every spoken test word and no music. Try headphones and speakers. Check the actual audio heard by the third caller during screen sharing.
2. Ask one listener to mute. Have another person retune. Verify mute survives the change and the phone can follow it. Stop, retune again and verify the stopped browser makes no stream request.
3. Have a tenant tune an open personal office and leave. Visitors can still listen. Try Tune and Off from a visiting admin account and verify the server refuses both.
4. Start a second session with the radio off. Observe whether someone tunes and at least one other person listens without prompting. Compare the experience with sharing a link. Record setup time, mistakes and speech interference without collecting listening history.

Revisit the design before investing in storage if nobody repeats the experience, the controls require coaching or radio interferes with speech. Check five actual feeds in parallel. Record the broadcaster, stable ID, permission for embedding and self-hosted use, attribution, territories, format, redirects, review date and removal contact. Test direct playback and retuning during a call on real devices with permission.

## 2. Save and synchronize one station

Use `src/lib/room-radio/` for the catalog, validation and state transitions. After the pilot, replace the disposable store with an additive Drizzle migration generated from `src/lib/db/schema.ts`. Keep simulated audio inside browser tests.

- **State.** One `office_radio` row per office, deleted by cascade. Store nullable station ID, revision, last Off revision and last successful tune time. A missing row means Off at revision zero. Every actual change advances the revision once. Off also sets the Off marker to that revision. Repeating the current selection changes nothing.
- **Authority.** A private, uncached `GET /api/offices/[officeId]/radio` and a `changeRoomRadio` action check the session, `officeAccess` call capability and active LiveKit identity and participant SID in that office. Recheck after waits. Derive identity and ownership on the server. Accept only catalog IDs. Keep provider calls outside SQLite transactions.
- **Conflicts.** Use an immediate transaction to compare the revision seen when browsing began, including on the first insert. Show the winning station and require a fresh confirmation to replace it. After an uncertain write, read before offering another change. Never retry a mutation automatically.
- **Proposed limits.** Allow five seconds between successful tunes and ten change attempts per account per minute. Off skips the tune delay. In a shared room, limit each caller to one successful Off every 30 seconds so one person cannot repeatedly cancel everyone’s listening. Show the wait. Local Stop is always available.
- **Updates.** After commit, send a server-only LiveKit hint. Ignore peer messages. Refresh on a hint, join, reconnect, return to the foreground and roughly every 20 seconds. Coalesce overlapping reads for one room. Reserve capacity for calls and access enforcement in `src/lib/livekit/room-operations.ts`. Admit at most two radio jobs across the install and refuse excess work without queuing.
- **Consent.** Silence the player when sync fails. Expire consent after 45 seconds without fresh proof, measured from request start. Clear consent on a new Off marker, even if an intervening retune hid the Off state. A server restart, lost access or catalog mismatch also stops playback. Ignore stale responses and verify freshness on wake before resuming.

## 3. Keep audio local and controls reachable

Own one player in `CallRuntime` in `src/components/office/call-provider.tsx`. Bind it to the actual joined call across page navigation. Stop and detach the source on exit, a successful room switch or loss of access. Invalidate pending play attempts before either screen-share picker opens. Block Listen through capture and require a new Listen even after cancellation. Never publish a radio track to LiveKit.

Start at 25% volume where supported. Explain device volume elsewhere. Show Listening only after playback starts. Offer local retry on a transient failure. If the device cannot mix call and radio safely, keep voice working and explain why playback is unavailable.

Use the existing room header, dialog and mini call. On wide screens put five illustrated presets in a row. Use five stacked rows on narrow screens. Test keyboard focus, 44px touch targets, reduced motion, both palettes and 200% zoom. Escape closes the dialog and returns focus. Prevent call shortcuts while the dialog is active.

## 4. Verify and roll back

Write failing Node tests for access changes during a lookup, simultaneous writes, timing boundaries, a missed Off, old playback promises and denied room switches. Add browser coverage in `e2e/room-radio.spec.ts` with independent callers and controlled media. Run `pnpm test`, `pnpm lint`, `pnpm exec tsc --noEmit` and the Playwright suite. Check actual phone playback, screen capture and speaker bleed separately.

Compare calls with radio off and on under normal and overloaded conditions. Measure station change delay, busy responses and delays in removing callers who lost access. Keep radio disabled if it interferes with eviction or healthy listeners repeatedly lose playback.

Propose `ROOM_RADIO_ENABLED=false` by default. Require five reviewed feeds to enable it. Restrict media destinations to reviewed origins and test redirects. Never replace a broadcaster behind an existing ID. Report failures with safe operation codes and request IDs. Keep URLs, identities and listening history out of logs.

Document enablement, errors and rollback in the [configuration](../CONFIGURATION.md) and [operations](../OPERATIONS.md) guides. To withdraw radio, restore the disabled setting, apply the documented restart procedure and verify that old tabs stop and calls still work. Leave the additive table in place.

Browser-tab audio, music-service links, speech ducking and playback outside a joined call remain outside this pilot.
