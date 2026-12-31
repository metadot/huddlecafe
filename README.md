# Huddle Cafe

A voice and video office for remote teams that works like being together in a real office: everyone has a room with a door, you see who is in, and you knock or walk in. Self-hosted on your own server, by [Metadot](https://metadot.com).

[![CI](https://github.com/metadot/huddlecafe/actions/workflows/ci.yml/badge.svg)](https://github.com/metadot/huddlecafe/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

[![A workspace floor: each person’s office is a room with a sign and a door, some doors marked Come in anytime, some Knock first and some Shut, with people sitting in the rooms they are in](docs/assets/floor.png)](docs/assets/floor.png)

## Run it for your team

You need:

| What | Details |
| --- | --- |
| A Linux server | Ubuntu 22.04, 24.04 or 26.04, or Debian 12, with 2 GB of memory and 20 GB of free disk. A 2 vCPU, 2 GB cloud server runs it. |
| A public IPv4 address | Calls connect to it directly. |
| Two DNS names | One for the app (`office.example.com`) and one for calls (`livekit.office.example.com`), both pointing at the server. |
| A mail provider | Any SMTP service that sends mail for your domain: sign-in is by emailed link. |
| Open ports | TCP 80, 443 and 7881, UDP 443 and 7882. |

Then, on the server:

```bash
curl -fsSL https://github.com/metadot/huddlecafe/releases/latest/download/install.sh | sudo bash
```

It installs Docker if needed, asks for your two names and your mail provider, gets the
HTTPS certificates and prints a link to sign in as the first admin. From then on the
`huddlecafe` command updates it, backs it up every night and restores it.

See [PRODUCTION.md](PRODUCTION.md) for self-hosting and the [server CLI](docs/CLI.md) for day-to-day operations.

## Install it with your AI agent

Copy this into your AI coding agent (Claude Code, Cursor or similar):

```text
Install Huddle Cafe, a self-hosted voice and video office, for my team.

Read these first and follow them:
- https://github.com/metadot/huddlecafe/blob/main/README.md
- https://github.com/metadot/huddlecafe/blob/main/docs/INSTALL.md
- https://github.com/metadot/huddlecafe/blob/main/docs/UNATTENDED-INSTALL.md

Ask me, one question at a time, for what you need:
- the server: its SSH address, or that I need one (then recommend a provider and size,
  and wait for my OK before buying anything)
- the two names: one for the app (like office.example.com) and one for calls
  (like livekit.office.example.com)
- my email address, which becomes the first admin
- my mail provider, and the path to a file on the server that only root can read, holding
  its API key or SMTP password (I create that file myself; never ask me for the key)

Then:
1. Check that the server runs Ubuntu 22.04, 24.04 or 26.04, or Debian 12, and has 2 GB of
   memory, 20 GB of free disk and a public IPv4 address.
2. Tell me the DNS A records and firewall ports to add (TCP 80, 443 and 7881, UDP 443 and
   7882), or add them yourself if I give you access. Wait until both names point at the
   server.
3. Run the installer unattended on the server as UNATTENDED-INSTALL.md shows, passing that
   file with `--smtp-password-file`. The password never goes on the command line.
4. Check that `sudo huddlecafe status` shows everything running with both certificates.
   Then tell me to run `sudo huddlecafe login-link` in my own terminal on the server and
   open the link it prints. Do not run it yourself or handle the link.
5. Tell me to sign in and press Test my connection on /admin#calls.

Never ask for, read or show the mail password or any other secret. If a step fails, stop, tell me the
error code, and look it up in docs/TROUBLESHOOTING.md.
```

## Features

- **Offices with doors.** Everyone has a room with a door: Come in anytime, Knock first, or Shut.
- **Calls.** Audio, video and screen sharing in every room, through your own LiveKit server.
- **Chikaboom Radio.** Press **Play** to start a station for everyone in the call. See the current song and live spectrum, switch stations, or open **EQ** to adjust your own ten-band equalizer. Choose a player skin under **Skin**.
- **Chat.** A chat in every room, and direct messages with push notifications.
- **Private.** Your server, your data. No analytics, no telemetry ([details](docs/CONNECTIONS.md)).

## Develop

`make dev` runs it on your machine; [CONTRIBUTING.md](CONTRIBUTING.md) has the setup (Node,
pnpm 12.14.0, Docker with Compose 2.17 or later, and Make: `xcode-select --install` on macOS,
`sudo apt install make` on Ubuntu or Debian).

## Documentation

- [PRODUCTION.md](PRODUCTION.md): running it for your team; where to start, and a guide for each task
- [docs/INSTALL.md](docs/INSTALL.md): installing on a server with the installer, and checking it before you invite anyone
- [docs/UNATTENDED-INSTALL.md](docs/UNATTENDED-INSTALL.md): the same install from a provisioning script
- [docs/OPERATIONS.md](docs/OPERATIONS.md): backups, restores, updates, settings, mail and diagnostics
- [docs/RECOVERY.md](docs/RECOVERY.md): moving servers, undoing a restore, exit 11 and rolling back an update
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): every setting in `.env.production`
- [docs/MANUAL-INSTALL.md](docs/MANUAL-INSTALL.md): installing and running the stack by hand, or from a workstation
- [PRODUCT.md](PRODUCT.md): the product model, and the [keyboard shortcuts](PRODUCT.md#keyboard-shortcuts)
- [CONTRIBUTING.md](CONTRIBUTING.md): working on the code, tests, and what a pull request needs
- [SECURITY.md](SECURITY.md): how to report a vulnerability, and which releases get fixes
- [CHANGELOG.md](CHANGELOG.md): what each release changed, and how upgrades work
- [AGENTS.md](AGENTS.md): how the code is laid out and why, for people and coding agents
- [docs/ADMIN_API.md](docs/ADMIN_API.md): private operator API, recovery and the [OpenAPI contract](docs/admin-api.openapi.json)
- [docs/WORKSPACE_HISTORY.md](docs/WORKSPACE_HISTORY.md): durable lifecycle/count evidence, replay checkpoints and conditional deletion
- [docs/CONNECTIONS.md](docs/CONNECTIONS.md): every outbound connection, and how to turn each off
- [docs/CHAT.md](docs/CHAT.md): office chat and private messages
- [docs/designs/room-radio.md](docs/designs/room-radio.md) describes the five stations and who can tune them
- [docs/proposals/room-radio.md](docs/proposals/room-radio.md) covers synchronization and browser checks
- [docs/ROOM_EXTENSIONS.md](docs/ROOM_EXTENSIONS.md): room extras (pets, decorations, the stopwatch) and room visibility
- [docs/NOISE_SUPPRESSION.md](docs/NOISE_SUPPRESSION.md): noise suppression and what its status means
- [docs/THEMES.md](docs/THEMES.md): colour themes, and how to add one
- [docs/RELEASING.md](docs/RELEASING.md): how a version tag publishes the images and release assets
- [docs/CLI.md](docs/CLI.md): the `huddlecafe` server command, its commands, `--json` result and exit codes
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md): what each `HC_*` error code from the `huddlecafe` command means
- [Meeting recording pilot](docs/MEETING_RECORDINGS.md) covers audio capture, private replay and transcription.
- [docs/proposals/transcription.md](docs/proposals/transcription.md): self-hosted transcription, a proposal and not committed work
- [docs/proposals/connection-test.md](docs/proposals/connection-test.md): measurements behind the browser connection test on `/admin` (**Calls from your network**), and what the build changed

## License

Huddle Cafe is free software under the GNU Affero General Public License, version 3 only
(AGPL-3.0-only), copyright Metadot and the contributors. See [LICENSE](LICENSE).

In practice:

- Run it for your team, change it, and share it: all free.
- If you run a **modified** copy that people use over a network, the AGPL asks you to offer
  those people its source code. The app links to its source from the sign-in pages and Your
  settings; point `SOURCE_CODE_URL` at the exact version you run (a tag or commit of your
  published fork), and the environment check refuses a value that is not an http(s) address
  without credentials, a query string or a fragment.
- Contributions come in under a [CLA](CLA.md), which also lets Metadot offer the code on other
  terms, for example to run its own hosted service.

Third-party code and artwork keep their own licenses; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
