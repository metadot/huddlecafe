# Noise suppression

Huddle Cafe removes keyboard clatter, barking and other background noise from your
microphone before anyone in the call hears it. It runs inside your browser tab
(the open-source DeepFilterNet3 model), and the model is served from your own
Huddle Cafe server, so your audio goes nowhere it was not already going.

## Who gets it

It is on by default in desktop Chrome, Edge, Safari and Firefox. Phones and
tablets keep their normal microphone: the model costs too much battery there.
On those devices the user bar shows no noise-suppression button.

## Turning it off or on

In a call, click the **sound-wave button** in the user bar at the bottom left,
between the microphone and the headphones. A wave with a sparkle means it is
working; a wave with a slash through it means it is off. Hover it to see what
it is doing right now.

The choice is remembered in this browser (see [The saved setting](#the-saved-setting)).
Turning it off gives your microphone back to the call straight away, as your
browser captures it. Outside a call, the button is greyed out and shows your
saved choice: a sparkle for on, a slash for off. Join an office to change it.

## What the status means

The button's tooltip says what is happening now. A green wave is working; amber
means paused and red means it couldn't start, both drawn with the slash because
the call is hearing your plain microphone:

| You see | What it means | What to do |
|---|---|---|
| **Getting ready… 11 MB, first call only.** | The model is downloading. Only the first call in a browser downloads it, and later calls load it from the cache. | Nothing. You are heard normally until it is ready. |
| **Click anywhere to start noise suppression.** | Your browser will not start audio processing until you interact with the page. This can happen when a call rejoins by itself. | Click or press a key anywhere on the page, or click the sound-wave button itself (screen readers announce it as **Start noise suppression**; from this state a click there starts it and never turns it off). |
| **On.** | Background noise is being removed. | Nothing. |
| **Paused: this computer couldn't keep up.** | The model could not keep up in real time, or it produced no sound. The call has gone back to your browser's own basic filter. | Close heavy apps or tabs, then click the button twice (off, then on) to try again. |
| **Couldn't start noise suppression.** | The model failed to load or crashed. A tab left open across a Huddle Cafe update shows this too. Your browser's basic filter is in use. | Reload the page. |
| **Off.** | You switched it off. Others hear your microphone as your browser captures it. | Turn it on to filter noise again. |

You are never left silent. Whenever the model is not running, the call uses
your microphone as your browser captures it, with the browser's own noise
filter.

## Things to know

- **Your voice, not theirs.** It cleans your microphone only. If someone else
  is noisy, they need it on at their end.
- **Muting costs nothing.** While you are muted, the model does no work.
- **Battery.** The model uses some CPU while you are unmuted. On a laptop
  running on battery, turn it off if you don't need it.
- **Room switches** keep it running. For about a sixth of a second as you
  enter the new room, the others may hear your microphone unfiltered. The
  model is clearing out the last room's audio during that time.

## The saved setting

The choice is stored in your browser's `localStorage` under the key
`huddlecafe.noise-suppression`. The value `"0"` means off, and `"1"` or no value
means on. The setting belongs to this browser on this computer and does not
follow your account. Clearing site data turns it back on.

## For administrators

There is nothing to configure. The build bundles the model's three files
(about 23 MB on disk, about 12 MB over the network) and serves them from the
app's own `/_next/static/media/` path with long-lived caching. No third-party
service is involved. See the post-deploy check in
[Verify before inviting users](INSTALL.md#verify-before-inviting-users).

## Licenses

The model and the code that runs it are open source, made by others:

- **DeepFilterNet3** (the model weights, and libDF compiled to WebAssembly) is by Hendrik
  Schröter, from [Rikorose/DeepFilterNet](https://github.com/Rikorose/DeepFilterNet), and is
  dual-licensed under the MIT license or the Apache License 2.0, at your option.
- **[@workadventure/noise-suppression](https://github.com/workadventure/noise-suppression)**
  0.2.0, which packages DeepFilterNet3 for the browser and supplies the AudioWorklet that runs
  it, is under the MIT license, Copyright (c) 2026 WorkAdvetu.re.

[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md#noise-suppression) lists the three files the
build serves and where each license text lives.
