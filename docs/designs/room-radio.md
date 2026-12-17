# Room radio

The [development pilot](../../CONTRIBUTING.md#try-room-radio) uses live broadcasts for individual listening. Production remains disabled.

## Problem

Teammates want music while they work together without sharing a screen or keeping a broadcaster in the call. One station gives a room a familiar sound. Everyone still needs to hear the conversation.

## The dial

Five illustrated presets show the station name and genre. The header shows the station on air, even when a caller selects another cover. The cover art was generated for this pilot and is independent of the broadcasters.

The room list, home card and Radio button show a five-bar equalizer whenever a room has a station. Muting and stopping locally leave the indicator on. Turning the radio off for everyone clears it. The bars use a CSS animation that stays still with reduced motion. They never sample audio. The existing door refresh shares only an on-air flag with workspace members who can join calls. The station selection and personal listening state stay private to the call.

- **Personal office.** Only its tenant can tune, even when an admin visits. Guests can listen while the tenant is away.
- **Shared room.** Any current caller can tune. Both room types start off on creation. A station survives an empty room. Explicit Off erases the selection and persists until another tune. The same people who can tune can turn it off for everyone.
- **Browse silently.** Open Radio in the joined room header. Select a station by touch or keyboard to browse without connecting. Offer Stop listening in the mini call on other pages. “Tune only” changes the room while you stay silent. “Tune & listen” changes the room and opts you in. Existing listeners follow the new station. If another caller tuned first, show the new station and ask before replacing it.
- **Listen locally.** Each new visit starts silent. “Listen to Jazz FM” follows the live room station, including later changes. Local mute and volume affect only radio. Deafen silences voice and radio. Both mutes keep following. Stop listening disconnects and cancels following until Listen. Turning the room radio off clears listening consent.

## Listening sources

Checked in desktop Chrome during a development call on December 14, 2026. The browser played all five MP3 feeds. No audio is stored, relayed or sent over LiveKit. The [catalog](../../src/lib/room-radio/catalog.ts) fixes the URLs and IDs. The radio never accepts a URL from a caller.

| Station | Provider guidance | Delivery observed |
| --- | --- | --- |
| Only Hits Gold and Only Hits | [Only Hits](https://api.onlyhit.us/) publishes web player instructions and stable MP3 endpoints. | 128 kbps via Only Hits and SurferNetwork redirects |
| Jazz FM | [Jazz FM](https://www.jazzfm.net/) offers an MP3 URL for listening through other players. | 128 kbps direct |
| Radio.Fish | [Radio.Fish](https://radio.fish/index.html) lists its stream for internet radio players. | 192 kbps via a MyRadio24 redirect |
| 9128.live | [9128](https://9128.live/about) documents adding its feed to a radio player. | 320 kbps via radio.co |

These are personal listening options for a local pilot. Availability, programming and redirects can change. Permission for general workplace distribution, territorial availability and required attribution remain open before any production rollout.

## Delivery

Use five reviewed HTTPS feeds. Each listener connects directly after seeing “Listening connects you to each station people tune to. Each broadcaster sees your IP address.” No preload, user URLs, recording, proxy or directory dependency. Test each feed and document permission, attribution and region limits before enabling it. Listeners may hear slightly different moments of the live broadcast.

Save the station ID, revision and last Off revision in SQLite. Switching from a station to Off advances both counters to the new revision. Repeating Off leaves the state unchanged. Later tunes retain the Off marker. Verify current call access, live participation and tuning rights on the server. Apply only a matching revision. Ignore peer packets. Server LiveKit hints trigger authorized reads, as do joining, reconnecting and periodic recovery. Only accept current-call, non-stale snapshots with approved station IDs or Off. Suspend on lost sync. Before resuming, cancel consent if the Off marker advanced, even across missed changes. One player follows the joined call across pages. Leaving ends playback. Never publish music to the mic or play it outside the call.

Suspend radio before opening a screen-share picker, including switching. Block Listen while picking or sharing. Discard pending playback, then offer manual Listen after cancellation or stop. If a stream stalls, is blocked or fails, stop that player, keep the room choice and call intact and offer Retry locally. Confirm playback before showing Listening. On devices that cannot mix voice and radio, disable radio playback and explain that calls take priority.

## Scope

The dial shows all five stations while keeping the current one visible as callers browse. Hosting a broadcast adds programming work. Defer tab audio, service links, speech ducking and hallway sound.

## First test

Try three callers including one phone. Tune once. Two tap Listen including the phone. Verify both hear music and the third hears voices alone. Mute one and verify only the other still hears music during speech. Check silence on rejoin. Then have a tenant tune an open office and leave. Three visitors enter, opt in and verify playback. Try retuning and switching off as a visitor. Both must fail.

**Success** means all three see the same station, silent participants stay silent, voices remain clear, and a visitor cannot retune the personal office. Test voice mixing and screen capture on physical phones before rollout.
