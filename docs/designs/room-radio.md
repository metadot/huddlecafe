# Chikaboom Radio

Use the player beneath the header in any connected call. **Play** starts the selected station for the room, including callers who join later. **Stop** turns it off for everyone.

## Problem

Teammates want music while they work together without sharing a screen or keeping a broadcaster in the call. One station gives a room a familiar sound. Everyone still needs to hear the conversation.

## The dial

The player shows the station and its current song. Open the station name for the five illustrated presets, or use the previous and next buttons. Choosing a preset while off is silent until Play. Changing stations on air retunes the room.

- **Personal office.** Only the tenant can operate the room transport. Visitors can listen even while the tenant is away.
- **Shared room.** Any current caller can play, change stations or stop the room. A new room starts off. A station survives an empty room.
- **Player window.** Use the mini-player icon in the title bar to float a compact radio over the room. **Expand radio** restores the full amp, which stands above the video until you move it. Drag either one by its title bar with a mouse or touch, or focus the grip and use the arrow keys. The button with a panel puts the full amp back above the video. **Chikaboom Radio** in the room header opens and closes the player. The broadcast and your listening settings carry on through each change. The browser remembers the view and where you left each size.
- **Personal listening.** Callers follow by default. Mute and volume affect only the local radio. Deafen silences voice and radio. **Stop listening** keeps your device disconnected when someone retunes or restarts the station in this office. **Listen** rejoins the current station. Joining a different office starts with listening enabled. You can also stop or resume listening from the mini call while a station is on air.
- **Playback meter.** The player measures the decoded station audio with Web Audio. Most skins display peak levels in 24 logarithmic frequency bands. Studio VU has separate left and right needles that read the average rectified signal after the EQ and radio volume. A sine wave peaking at −18 dBFS reads 0 VU. Mono broadcasts drive both needles equally. All meters settle during silence, buffering, mute, deafen and Stop. Reduced motion keeps the display still. The room list and home card show a static on-air sign for other rooms. Turning the station off clears it on the next room update.
- **Equalizer.** The **Preset** menu opens with **Loudness** selected on first use. The ten sliders (31 Hz to 16 kHz, ±12 dB) show the gains applied to the audio. Loudness raises the bass and treble sliders at lower radio volumes and brings them back to zero at full volume. Devices with hardware-only volume use a fixed, gentle curve. Moving a band or the preamp starts **Custom** from the settings on screen and saves your edit. You can switch back to Loudness and recall Custom later. **Bypass** temporarily restores the original mix. The meter follows the filtered signal, and the EQ applies only to your station audio, including while the panel is closed.
- **Player skin.** Silver Hi-Fi is the default, with a brushed-metal faceplate, an amber preset readout and a rotary volume dial. Turn the dial with a pointer or use the arrow keys while it is focused. The numbered keys recall the same five stations as the station menu. Under **Skin**, choose Studio VU for backlit analog meters in a walnut cabinet, Clear Shell for a teal pocket LCD, Jackie Chan for an illustrated action poster, Midnight Drive for a rain-lit Hong Kong taxi, or Minimal for the workspace colors. Each browser remembers its skin and EQ.

## Listening sources

Checked in desktop Chrome during a development call on December 14, 2026. The browser played all five MP3 feeds. No audio is stored, relayed or sent over LiveKit. The [catalog](../../src/lib/room-radio/catalog.ts) fixes the URLs and IDs. The radio never accepts a URL from a caller.

| Station | Provider guidance | Delivery observed |
| --- | --- | --- |
| Only Hits Gold and Only Hits | [Only Hits](https://api.onlyhit.us/) publishes web player instructions and stable MP3 endpoints. | 128 kbps via Only Hits and SurferNetwork redirects |
| Jazz FM | [Jazz FM](https://www.jazzfm.net/) offers an MP3 URL for listening through other players. | 128 kbps direct |
| Radio.Fish | [Radio.Fish](https://radio.fish/index.html) lists its stream for internet radio players. | 192 kbps via a MyRadio24 redirect |
| 9128.live | [9128](https://9128.live/about) documents adding its feed to a radio player. | 320 kbps via radio.co |

These streams are for individual listening. Availability, programming and redirects can change. Permission for general workplace distribution, territorial availability and required attribution remain unverified.

## Delivery

The five presets use HTTPS. Each listening browser connects directly to the broadcaster, including when muted. Broadcasters can see its IP address. Listeners may hear slightly different moments of the same live stream. A blocked browser offers a **Listen** button, and playback starts at 25% volume where supported.

The app server looks up the current song separately from playback. It caches each preset’s public metadata briefly and sends callers only the track text. A missing title appears as “Track info unavailable” and leaves the stream running.

The app process keeps each room’s station, revision and last Off revision in memory. Restarting the app clears all selections. Server actions check call access, live participation and tuning rights, then apply the command against its expected revision. Server LiveKit hints and periodic reads synchronize callers. A missed Off followed by a retune replaces the old player, even on the same preset.

One player follows the joined call across pages. Leaving ends playback. If the browser interrupts the audio output, returning to the tab tries to resume the stream. Choose **Resume listening** if it stays paused. The app releases radio audio before opening a screen-share picker and offers manual Listen after sharing ends. A stale call proof, a refused request or a playback failure can also require Listen to resume.

## Verify with two callers

Join the same shared room in two browsers. Start a station in one, check that both play it, and verify that the second browser’s mute leaves the first audible. Change the station, check both titles and then stop the room. Both meters should settle and both audio sources should disconnect. Test phone audio mixing and screen capture on physical devices.
