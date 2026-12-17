# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

An installable web app (PWA manifest, so iPhone and iPad offer notifications once it is
added to the Home Screen). There are no native apps.

## Users

**Target market: technical founders, technical leads and IT managers** of small remote teams, roughly
5–50 people: startups and distributed product and engineering teams. They pick the tool,
set up the workspace, and either deploy it themselves or sign up for the hosted version.
They are engineers first, so they check claims, read the docs and the repo, and notice when
something is padded or generated.

- **The technical founder, lead or IT manager** wants the team to feel present without watching anyone,
  and wants the conversations that happen by chance in a real office. They also want a tool
  they can run, inspect and trust: open source, a known stack, easy to self-host.
- **The team they bring in** (developers, designers) use it every day. They want light
  social contact and a way to talk to someone without scheduling a meeting. They also need
  to be able to say "not now".

They keep Huddle Cafe open all day beside their real work. They glance at it to see who is around,
walk into a room to talk, and set their door to stop interruptions while they focus.

**Secondary: classes.** The same model works for a teacher who lays out the rooms before any
student signs in, with students joining as visitors who do not get a room. The product
supports this (workspace default tenancy, room signs like "Ms. Rivera’s Classroom"), but
when the two audiences pull in different directions, teams come first.

## Product Purpose

Huddle Cafe is a virtual office where remote teams sit together in rooms with audio and video.
Tagline: "the office, minus the commute". Remote teams lose the ambient presence of a shared
office. Chat tools are noisy and built around messages, and video-call tools are formal and
built around meetings. Huddle Cafe gives a team a place to exist together, where joining a
conversation is as easy as walking into a room.

Success means a team leaves it open all day, can tell who is around and who is free at a
glance, and talks more often because starting a conversation takes no effort.

## Positioning

**Huddle Cafe models a building, not a call list.** Every tenant has a personal office with a sign
on it ("Daniel’s Den") and a door they control: open, ask first, or closed. You knock on an
ask-first door and walk in once the tenant accepts. A knock lapses after ten minutes, and
closing a door overrides an earlier accepted knock. What this does is lower the social cost
of approaching a colleague, because you can see who can be interrupted before you try.

**Huddle Cafe did not invent this mechanic, and nothing may imply that it did.** Roam (ro.am), a
well-funded commercial product, already ships per-person offices with knocking. Huddle Cafe's
honest difference is **open source (AGPL-3.0), self-hosted, and owning your own data**, set
against a hosted per-seat vendor. Against game-map offices (Gather, Hiroba) the difference
is that Huddle Cafe is not a game map. Against all-in-one suites (Huly) it does one thing and has
no vendor. The claim is "bring your own SMTP, TLS and TURN", never "zero dependencies".

It is AGPL-3.0-licensed for teams that want to run their own copy, and Metadot also plans a
hosted version; the CLA lets Metadot run that service on its own terms.

## Operating Context

- People keep it open all day in a browser tab or as an installed app. The call stays up
  across pages, and a mini call replaces the room view when you look at another page.
- **Workspace → Office (room) → participants.** A workspace is a team's building. Some rooms
  are shared (the seed workspace has Common Room, Theater and Focus), and each tenant has a
  personal office.
- Members are **tenants** (they have a room) or **visitors** (they don't). Roles are owner,
  admin and user. Admins can do everything the owner can except demote or remove an admin,
  hand over ownership, or delete the workspace. The one role change an admin may make is
  promoting a user to admin, after confirming, since only the owner can undo it.
- People sign in with an emailed magic link and join a workspace through its current
  invite link.
- Inside a room people use audio, video, screen sharing, a raised hand that lowers itself
  after two minutes, and deafen. Office chat sits beside the call, and direct messages work
  across rooms. Push notifications cover direct messages.

## Capabilities and Constraints

- **Terminology is fixed:** "workspace" (never "location"), "office"/"room", "tenant",
  "visitor", "door" (open / ask first / closed), "knock", "sign" (the word on a personal
  office's door; a missing sign reads as "Office").
- Only the tenant can set their own door. Owners and admins cannot.
- One call per tab. Trying a door that refuses you must not end the call you are in.
- Every member can choose a colour theme, and the workspace sets the default. All shipped
  themes have to meet the same contrast contract (see DESIGN.md).
- Stack: Next.js App Router, SQLite with Drizzle, self-hosted LiveKit for WebRTC.
  Self-hosters run the same stack.

## Brand Commitments

- Name: **Huddle Cafe**. Lines in use: "the office, minus the commute" and "Remote but together".
  The README also says "a room for you, a house for your team."
- Maker: Metadot. License: AGPL-3.0-only, contributions under the CLA.
- Voice: plain and specific. Name the outcome a click buys, say limits before they bite, and
  say what happened and what to do next when something fails. Never write "Welcome to". The
  full writing rules are in DESIGN.md → Writing.
- People are not shown in status colours. The colour that means "do not disturb" belongs to
  the door, not to the person.

## Evidence on Hand

- **Metadot uses Huddle Cafe daily** (alongside Slack, not instead of it). Future work may say
  so. There are no outside customers or adopters yet.
- There are no usage numbers, case studies or press. Never invent them. Every usage claim
  must be one Daniel could defend if a stranger asked for the numbers.
- Sign-in is public; account creation follows the install’s sign-up policy.

## Product Principles

1. **Presence first, communication second.** The product shows who is here and whether they
   can be interrupted. Chat and messages support that and should not take it over.
2. **The door is the protocol.** Availability is something a person sets and others can see
   before they try. Respecting it (knocks that lapse, closing that wins) matters more than
   making it easy to get in.
3. **Joining should take as little as sitting down.** No ringing, no scheduling. Walking into
   an open room is instant, and a refused knock costs you nothing.
4. **Small teams, not crowds.** Design for 5–50 people who know each other, not for
   communities or large events.

## Accessibility & Inclusion

- Every shipped theme must meet WCAG AA text contrast (4.5:1), and `pnpm test` enforces it.
  Status is never shown by colour alone.
- The call has keyboard shortcuts (M, V, H, Esc). Every control must work from the keyboard.
- The app must work at phone widths (375px) as well as on desktop.

## Keyboard shortcuts

In a room:

| Key | Action |
| --- | --- |
| `M` | Toggle microphone |
| `V` | Toggle video |
| `H` | Raise or lower your hand |
| `Esc` | Close chat first; leave room when chat is closed |

Room shortcuts ignore editable fields, IME composition, held-key repeats, and
Command/Ctrl/Alt key combinations. In chat, Enter sends and Shift+Enter adds a newline.

## Viewing a shared screen

When someone else’s shared screen or window is on the main stage, focus the picture
or its controls to use these keys. Zoom and pan affect only your view.

| Key | Action |
| --- | --- |
| `+` or `=` | Zoom in, up to 600% |
| `-` | Zoom out |
| Arrow keys | Pan while zoomed in |
| `0` | Fit the entire picture to the stage |

You can also scroll or pinch to zoom and drag to pan. **Hide thumbnails** gives the
stage more room for a shared screen or someone else’s camera. **Show thumbnails**
brings the other tiles back.

The presenter hears a chime when a shared screen starts playing on someone else’s
main stage in a visible tab. Several viewers starting together produce one chime.
