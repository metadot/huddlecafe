# Changelog

Every release gets an entry here. From 0.2.0 on, each entry also says which version you
can upgrade from, what configuration changed, how much downtime the upgrade takes, and
whether the previous image still runs on the new database schema.

## How upgrades work

- `sudo huddlecafe update` moves an install to the newest release, with a backup first. A
  failure before the update commits puts the previous version back; after it, fix the cause
  and run the update again, or restore the pre-update archive. Each entry below says what
  changed and whether there is anything to do.
- Database migrations run forward only. The app container applies them when it starts,
  and first writes a copy of the database beside it (`huddlecafe.db.pre-<migration>`).
  Going back means restoring that copy and starting the previous image; `PRODUCTION.md`
  has the steps.
- A release updates installs of the two minor releases before it; from an older one, update
  in steps. Read each entry on the way.
- The supported setup is the Docker Compose stack in `PRODUCTION.md`. Other setups may
  work, but releases are not tested against them.

## 0.3.7 (2026-12-31)

### Changes

- Stop GitHub's own proxy holding port 443 in the Real Docker job
- Add Marmalade, improve Romeo’s walk and soften floor photos

### Upgrading

From 0.3.x: run `sudo huddlecafe update`. No configuration change. No schema change; the previous image still runs on the same database. Only the app and CLI images change: the update restarts the app container for a few seconds.

## 0.3.6 (2026-12-27)

### Changes

- Give rooms wallpapers and a real screen for being alone in one
- Open unread chats first, mute and disconnect people, and tune moving wallpapers
- Give a room its own toolbar at the top, and its door a sound
- Give Romeo his own face on his back, shaped legs and a smoother walk
- Keep the radio playing while the floor lists rooms, and give CI's LiveKit one address
- Give a room a thin header, and let Chikaboom Radio be dragged at any size
- Give every room with a plain wall a moving wallpaper in a random colour

### Upgrading

run huddlecafe update to get the new version

## 0.3.5 (2026-12-19)

### Changes

- Fix shared room radio playback and add a skinnable mini player

### Upgrading

From 0.3.x: run `sudo huddlecafe update`. No configuration change. No schema change; the previous image still runs on the same database. Only the app and CLI images change: the update restarts the app container for a few seconds.

## 0.3.4 (2026-12-18)

### Changes

- Enable room radio, fix chat scrolling and refresh sign-in with Romeo

### Upgrading

From 0.3.x: run `sudo huddlecafe update`. No configuration change. No schema change; the previous image still runs on the same database. Only the app and CLI images change: the update restarts the app container for a few seconds.

## 0.3.3 (2026-12-18)

### Changes

- Support Ubuntu 26.04 and simplify mail and workspace setup
- 1x hands outside video tiles, steady door pill, two tiles per row on phones

### Upgrading

2 commits: Other 2

## 0.3.2 (2026-12-17)

### Changes

- Add a five-station room radio pilot with opt-in listening

### Upgrading

From 0.3.x: run `sudo huddlecafe update`. No configuration change. No schema change; the previous image still runs on the same database. Only the app and CLI images change: the update restarts the app container for a few seconds.

## 0.3.1 (2026-12-16)

### Changes

- Zoom and pan shared screens, hide thumbnails, and notify presenters when viewing starts

### Upgrading

From 0.3.x: run `sudo huddlecafe update`. No configuration change. No schema change; the previous image still runs on the same database. Only the app and CLI images change: the update restarts the app container for a few seconds.

## 0.3.0 (2026-12-11)

### Features

- **rooms:** unmuting yourself lowers your raised hand (helpdesk-1953)
- **rooms:** drop a dragged person anywhere on a room, people list included (helpdesk-1968)
- **chat:** the installed app's icon shows the unread count (helpdesk-1975)
- **rooms:** the meeting buttons fade while you are still (helpdesk-1959)
- **rooms:** switch what you share without stopping the share (helpdesk-1970)
- **rooms:** say so at once when you talk while muted (helpdesk-1960)

### Fixes

- **audio:** the first click or key press unlocks chat and knock sounds (helpdesk-1972)

### Changes

- A knock is loud enough to notice, even on laptop speakers
- On a phone, call videos stack down the screen instead of scrolling sideways
- The version number opens what changed in each release

### Upgrading

From 0.1.x or 0.2.x: run `sudo huddlecafe update`. No configuration change. No schema change; the previous image still runs on the same database. Only the app and CLI images change: the update restarts the app container for a few seconds.

## 0.2.1 (2026-12-10)

### Fixes

- **install:** send Resend mail over port 587 with STARTTLS

### Upgrading

From 0.2.x: run `sudo huddlecafe update`. No configuration change. No schema change; the previous image still runs on the same database. Only the app and CLI images change: the update restarts the app container for a few seconds.

## 0.2.0 (2026-12-08)

The first public release. Huddle Cafe was developed privately from January 2026, and
Metadot runs it in production for its own team. This release publishes that code without
its private history, with prebuilt images for `linux/amd64` and `linux/arm64` and a
one-command installer.

### What works

- **Workspaces.** A team’s building. Workspaces are invite only: people join through the
  current invite link, up to any member limit the operator sets. Roles are owner, admin
  and user; members are tenants (they have a room) or visitors (they do not), and the
  workspace sets what a new member becomes. A new owner sees a copyable invitation until
  the first teammate joins, and an invitee lands in a preview of the Common Room and
  chooses when to join the call.
- **Offices with doors.** Every tenant has a personal office with a sign on it (“Daniel’s
  Den”) and a door they set: Come in anytime, Knock first, or Shut. A knock lapses after
  ten minutes if nobody answers, and shutting the door ends earlier admissions. Owners
  and admins add shared rooms, and can move a person into any room that person could
  walk into on their own.
- **Calls.** Audio, video and screen sharing through your own LiveKit server, one room
  per office. A raised hand lowers itself after two minutes; deafen tells the room you
  cannot hear. The call stays up while you look at other pages, shown as a mini call.
- **Presence.** Online, Away, Do not disturb and Invisible, each for a set time or until
  you change it, plus a short status line. Being in a call keeps you shown as Online.
- **Chat.** Each room has its own chat beside the call. Direct messages are one-to-one
  within a workspace. Both take pictures, and senders can edit and delete their own
  messages.
- **Notifications.** Web push for direct messages when you are away from Huddle Cafe,
  sent through each browser’s own push service. On iPhone and iPad it needs the app on
  the Home Screen.
- **Noise suppression.** DeepFilterNet3 runs on your microphone in desktop browsers,
  served from your own server.
- **Room extras.** Pets, decorations and a shared stopwatch for rooms, on desktop
  browsers.
- **Profile pictures.** Upload one, or fall back to Gravatar, then initials.
  `GRAVATAR_ENABLED=false` turns the Gravatar lookup off.
- **Themes.** Each member picks a colour theme; the workspace sets the default. Every
  theme meets WCAG AA text contrast.
- **Sign-in.** Passwordless: an emailed link, or the six-digit code in the same email
  (what the installed app on an iPhone needs). Public sign-in enforces the install’s
  current sign-up policy, and a sign-in lasts until you sign out.
- **Instance admins.** `INSTANCE_ADMINS` (required in production) names the people who
  run the install, and manage sign-up rules and accounts under **Instance settings**. On a
  new install only they create workspaces; `make prod-workspace-creation` changes that. An
  account that owns `MAX_WORKSPACES_PER_ACCOUNT` workspaces cannot create another.
- **Who may open an account.** The install's sign-up policy decides: `invite_only`
  (the default on a new production install) opens an account through a workspace’s
  invite, and `open` lets anyone who can ask for a sign-in link. An empty development
  seed starts open. `make prod-signup-policy POLICY=open` selects open sign-up. A refused
  address gets an email saying why, and the sign-in page answers the same either way.
  `SIGNUP_DAILY_LIMIT` caps new accounts a day and `REFUSAL_EMAIL_HOURLY_CAP` the
  refusal emails an hour.
- **Operator API.** An optional, private bearer-token API for whoever runs the install:
  inspect accounts and workspaces, set limits, close or suspend a workspace, transfer
  ownership, deactivate accounts, and replay a durable history of workspace lifecycle and
  member counts. It is off until `ADMIN_API_TOKEN` is set, and the shipped Caddy
  configuration keeps it off the internet. See `docs/ADMIN_API.md` and
  `docs/WORKSPACE_HISTORY.md`.
- **Legal and contact links.** Optional `TERMS_URL`, `PRIVACY_URL` and `ABUSE_CONTACT`
  appear on the sign-in pages.
- **Installable.** The web app installs as an app on desktop and phone browsers.
- **Running it.** One command installs it on a Linux server, and the `huddlecafe` command
  updates, backs up every night and restores (`docs/INSTALL.md`, `docs/OPERATIONS.md`).
  **Instance settings** tests whether calls reach the server from your network, and the
  app shows its version and tells open tabs when a new one is live.

### What is missing

- It runs on one server, with SQLite: sized for a team, not spread across several servers.
- No moderation tools and no guest access.
- A room someone else creates does not appear in a window that is already open until it
  reloads or navigates.
- No native apps, no recordings and no transcripts. A design for self-hosted
  transcription is in `docs/proposals/transcription.md`; it is a proposal, not a plan.

The full list of known gaps is `TODOS.md`.

### How to run it

- **On your machine:** Node.js 22.18 or later (24 recommended), pnpm 12.14.0, Docker with
  Compose 2.17 or later, and Make. Clone the repository and run `make dev`; `CONTRIBUTING.md` walks through a first knock.
- **For your team:** one Linux server (Ubuntu 22.04 or 24.04, or Debian 12) with 2 GB of
  memory and a public IPv4 address, two DNS names (the app and LiveKit) and an SMTP
  account. The installer does the rest: `docs/INSTALL.md`.

### Changes since 0.1.0

0.1.0 was prepared but never published; only Metadot’s own install ran it. These are the
changes since, for an install like that one.

#### The huddlecafe command

- `huddlecafe backup` writes one archive with the database, the uploads, the push keys, the
  settings and the Caddy sites while the app keeps running (SQLite's online backup, with the
  uploads hard-linked before and after it, and the app holding any deletion of an uploaded file
  until the backup ends, so the archive holds every picture its database names). Archives
  are readable by root only, the newest seven are kept (`--keep`) and files you put beside them
  are left alone. `--copy-to user@host:path` (or `BACKUP_COPY_TO`) also copies it with `scp`,
  refusing a host whose key is not already known; a failed copy keeps the local archive and
  exits 12 with the command to retry. It refuses before the database copy when the data volume
  cannot hold that copy or the backup directory has less free space than about twice the data
  plus 256 MB, and writes nothing; an update checks the same floor before it stops anything.
- A nightly backup: the install, a restore and an update set up a systemd timer that runs
  `huddlecafe backup` every day at `BACKUP_AT` (`03:30` server time by default, and an
  operator's own value is kept); `huddlecafe backup --schedule` applies a changed `BACKUP_AT`,
  and `BACKUP_AT=off` stops it. `huddlecafe status` shows the last nightly run and warns when it
  failed (and when a backup made since then succeeded), its copy failed, nothing has succeeded
  or run for more than 26 hours, the server has none set up, or `BACKUP_AT` was edited but not
  applied. An install still waiting for DNS or its certificate gets it too, and a unit masked
  with `systemctl mask` is never written over. This needs version 2 of the
  `huddlecafe` command (`min_shim`), which an update installs first.
- `huddlecafe restore <archive>` puts an install back as a backup archive holds it, the release
  it ran included. Everything is checked before anything stops: the archive's names and file
  types, every checksum, the database (`integrity_check`), the archive's images, and its
  Compose, Caddy and LiveKit files against that release's own, its Caddy sites and custom
  LiveKit file shown for consent (`--trust-archive-config` under `--yes`; an override that widens what the stack can reach is always refused). It shows what it
  will do and asks (default no). What it replaces is kept as `pre-restore-<time>`, everyone is
  signed out before the app starts, and a failure puts the install back (exit 10).
  `huddlecafe restore --undo pre-restore-<time>` goes back.
- `huddlecafe update` (or `--to vX.Y.Z`) moves an installer-made install to a newer release:
  every release file checked against its `SHA256SUMS`, then a downgrade, an unsupported span,
  edited release files and image overrides refused before any change. People see the updating
  page while the data is copied (kept in the volume and as a pre-update archive) and the new
  release starts as a candidate no one else reaches; it must answer healthy through Caddy, the
  page must hold everyone else back, and LiveKit must answer. A failed check puts the old release
  and data back (exit 10, the failed database kept). A failed restart after the commit is reported
  (exit 6), never undone: the page stays up until the next update finishes it. The next update also
  puts back one that stopped part-way, or finishes it after its commit.
- `huddlecafe update` installs the release's own `huddlecafe` command when the release needs a
  newer one (`min_shim`): after every other check and a yes (`--yes`), checked against
  `SHA256SUMS`, put in place of the installed command (never a symlink, never when run through
  `bash -s`), then the update checks the same release again with it. An older command running a
  newer operation is named as the problem (`HC_SHIM_OLD`).
- `huddlecafe status --env-check`, after editing `.env.production`, asks (`--yes`), runs the
  deploy check, restarts the app and any service whose settings changed, and sends a test email
  to the first instance admin. If the app does not come up, the last good settings come back
  (exit 10, the edit kept; exit 6 with none to go back to, 11 if that fails too); the new settings
  become the last good ones only once the app host and LiveKit answer (exit 7 until then); a
  refused test email exits 5.
- While an update checks the new version, that version sends no mail; queued mail goes out once,
  from the version that is kept (before, a rolled-back update could send the same mail twice).
  Operations no longer print a Docker "No such container" error when they finish.
- A release names the GitHub repository that published it (`origin` in `release.json`, kept in the
  install's `VERSION`), and install, `update` and `restore` download from it, so a release
  rehearsed from a public scratch repository runs end to end (`docs/RELEASING.md`). An update
  refuses a release that names another origin than the one its install came from.
- An update stopped while Docker was replacing a container no longer leaves the app stopped
  after the next update rolls it back. Every start first removes the stopped, never-started
  container such a stop leaves behind (its volumes kept); one Docker will not remove stops the
  start (`HC_COMPOSE_FAILED`). One that was started is never removed automatically: an update, a
  restore, `restore --undo` and `status --env-check` stop for it before they change anything
  (`HC_COMPOSE_LEFTOVER`).
- `huddlecafe restore --install <archive>` sets up a new server from a backup archive: the
  installer's checks and Docker setup, the same archive checks, then the archive's settings,
  data and release in new volumes, this server's own CLI image and `install.conf`. A failure
  before the install answers removes everything it set up (exit 10); DNS that does not point
  here yet leaves the install waiting for it (exit 7). The installer runs it when given a
  leading `restore`: `curl … install.sh | sudo bash -s -- restore <archive>`.

- `huddlecafe install`, which the release's `install.sh` runs: it checks the server, installs
  Docker when it is missing, sets Docker's settings and LiveKit's UDP buffers, asks for the two
  names and waits until DNS points at the server, sends a test email through your mail provider
  (presets for Resend, Postmark, SendGrid, Mailgun and Amazon SES), then writes, checks and
  starts the install and, once it answers over HTTPS, prints a sign-in link (unattended: the
  `sudo huddlecafe login-link` command). It never installs over an existing install. Every answer can be a
  flag for unattended installs, and a failure before it is running undoes what it wrote
  ([docs/INSTALL.md](docs/INSTALL.md#install-with-one-command)).

- The first pieces of `huddlecafe`, the command that will install and update a server:
  `huddlecafe status` (version, containers, DNS, certificates, last backup; `--json`),
  `huddlecafe logs`, and `huddlecafe login-link`. A command that changes the install runs in
  a systemd unit holding a lock, one at a time; errors carry `HC_*` codes
  (`docs/TROUBLESHOOTING.md`), and every run writes a redacted log under `logs/`.
  `docs/CLI.md` lists the commands.
- Each release tag now also publishes the CLI image (`ghcr.io/metadot/huddlecafe-cli`, both
  platforms) and two more assets: `huddlecafe`, the host command, and `install.sh`, the
  installer bootstrap. The bootstrap downloads its own release's files from GitHub, stops
  on any file that does not match `SHA256SUMS` (naming the URL and both checksums, with
  nothing changed), installs the command, keeps the release files in `/etc/huddlecafe/release/` and runs
  `huddlecafe install`.
- The deploy check reads quoted values in `.env.production` the way Compose does:
  backslash escapes inside double quotes (an escaped quote, backslash or dollar sign, and
  the control escapes) and an escaped quote inside single quotes, so a value holding an
  escaped quote is no longer cut short.

#### Self-hosting docs

- `PRODUCTION.md` is now a short entry point: who it is for, what you need, the install
  command and a table of tasks, each linked straight to its section. The runbook's sections
  moved to task guides: `docs/INSTALL.md`, `docs/UNATTENDED-INSTALL.md`, `docs/OPERATIONS.md`
  (backups, restores, updates, settings, mail and diagnostics), `docs/RECOVERY.md` (moving
  servers, undoing a restore, exit 11, rolling back), `docs/MANUAL-INSTALL.md` and
  `docs/CONFIGURATION.md`. A link to an old `PRODUCTION.md` section still lands on a row that
  links to where it went.
- The `huddlecafe` command's messages name the exact place to read (`docs/OPERATIONS.md#mail`);
  several named a `PRODUCTION.md` section, and one a section that did not exist.
- `SECURITY.md` says which releases get security fixes (the latest minor release), where
  advisories are published, and what the operator looks after. `huddlecafe status --help`
  says what `--env-check` changes and how it exits.

#### Calls from your network

- `/admin` opens with **Calls from your network**: an instance admin presses **Test my
  connection** and the browser joins the call service twice, once forced to UDP and once to
  TCP, sends a few seconds of synthetic video and checks the server received it. Each check
  reads PASS, FAIL, INCONCLUSIVE, NOT RUN or CANCELLED with a sentence. The summary says whether calls
  will work from that network, and when a port is blocked it names it with the rule to add
  at the provider's firewall (`allow udp 7882 from anywhere`). The last result is kept in
  that browser.
- The test runs in a hidden frame and leaves nothing behind. Its participants are hidden
  from calls, and each run has its own room. Its tokens last a minute and allow video only.
  The call-access sweep closes a test room after two minutes, or once its owner is no
  longer an instance admin. A room whose owner this database does not know is left alone,
  so another install sharing the call server keeps its own.
- Tokens come from `POST /api/livekit/connection-test`. Only instance admins can use it;
  anyone else gets a 404. It accepts requests from the app's own page only and allows six
  runs a minute per admin.

#### Calls on phones

- On an iPhone or iPad the microphone is asked for once, when you join a room, and
  joins muted, so mute and unmute switch at once. iOS asks again each time the Home
  Screen app starts (it does not remember the permission for web apps) and shows its
  microphone indicator while you are in a room. Mute used to wait for that prompt and
  for the audio to be set up, about twenty seconds. Computers are unchanged.
- A room's call buttons stay on screen on phones: the Messages button stands above
  them, they stay at the bottom of a short screen, and they fit in one row at 320 px.

#### Signing in

- A sign-in lasts until you sign out or an admin deactivates the account. It runs 400 days,
  the longest a browser keeps a cookie, and starts again each day the app is opened. An
  update never signs anyone out; restoring a backup still does.
- The sign-in email also holds a six-digit code, first, so a phone's notification shows it.
  Type it on the sign-in screen, which keeps the code box for fifteen minutes, even when
  the phone restarts the app. The installed app on an iPhone needs it: the email's link
  opens in the browser, which keeps its own sign-in. After five wrong codes a link's code
  stops working (its link still does). An inbox takes at most twenty wrong codes a day,
  counted the same whether or not it was sent a link, and tries are limited to ten per
  address and twenty per device every fifteen minutes.
- Opening a sign-in link no longer uses it up: the page waits for **Sign in**, so a mail
  scanner or a second load cannot spend it first.
- The database gains two columns on `magic_links` (`code`, `code_attempts`), an index on
  its address, and a `sign_in_code_failures` table (a day's wrong codes, indexed by inbox
  and by time), added at start. Links sent before the upgrade still work, without a code.

#### Configuration

- An update can put the app host behind a maintenance page: while `maintenance/active`
  exists beside the Compose file, Caddy answers 503 with `Retry-After` (a page for
  page loads, a JSON problem with `HC_MAINTENANCE` for API calls and server actions),
  except for requests carrying that update's `hc_probe` cookie. Compose mounts the new
  `maintenance/` directory read-only into Caddy; it is created empty on first start.
  `HUDDLECAFE_CANDIDATE=1` starts the app without its background workers, for the
  copy an update checks before switching over; the deploy check refuses it if left in
  `.env.production` (`PROD_ENV_CANDIDATE`).
- The release `Caddyfile` has an empty global-options block filled from
  `HUDDLECAFE_CADDY_GLOBAL`, which only the project's CI job sets. The deploy check refuses it
  (`PROD_ENV_CADDY_GLOBAL`), and `huddlecafe` refuses every start, update and restore with it
  unless the CI test-harness file allows it (`HC_TEST_HARNESS`).
- `scripts/login-link.mjs` prints a single-use sign-in link for an instance admin,
  valid 15 minutes, for when mail does not work, and `scripts/health-detail.mjs` says
  why `/api/health` answers degraded.
- `SMTP_SECURE` takes `starttls` (STARTTLS required; nothing is sent in the clear),
  `tls` (TLS from the first byte, port 465) and `none` (no TLS, with a warning), as
  well as the older `true` and `false` (in lower case), which keep their meaning. The
  three new names may be written in any case; any other value, `TRUE` or `False`
  included, now stops the deploy with
  `PROD_ENV_SMTP_SECURE` (and an `SMTP_PORT` that is not a port with
  `PROD_ENV_SMTP_PORT`); before, it was read as unset, which meant TLS on port 465 and
  optional STARTTLS on any other port. A container started without the deploy check
  still starts, with a warning, but sends no mail until the setting is fixed. Unset
  `SMTP_SECURE` now keeps the port rule in production too (the Compose default was
  `false`, which broke port 465). The check warns when the port and mode disagree, and
  whenever STARTTLS is optional, since sign-in links could then cross in the clear. The
  example file now uses `starttls`.
- `scripts/mail-test.mjs` sends one test email through the app's own mail code and
  prints the relay's reply and status codes (`EAUTH, 535 5.7.8, at AUTH`), never its
  reply text or the address (PRODUCTION.md, "No magic link arrives").
- The app reads its public addresses at run time as `APP_URL` and `LIVEKIT_URL`.
  `docker-compose.production.yml` sets them to `https://` plus `APP_DOMAIN` and
  `wss://` plus `LIVEKIT_DOMAIN`, so there is nothing new to set, and changing a
  domain no longer needs a rebuild.
- `NEXT_PUBLIC_APP_URL` and `NEXT_PUBLIC_LIVEKIT_URL` are no longer read in
  production. Delete them from `.env.production`. The environment check prints
  `notice[PUBLIC_URL_IGNORED]` for each one left, and stops the deploy with
  `error[PROD_ENV_LEGACY_URL]` when one names another address than the app now uses
  (for `NEXT_PUBLIC_LIVEKIT_URL`, `https://` counts as `wss://` and `http://` as `ws://`).
  A `--raw-env` path that names no file stops the check with `PROD_ENV_UNREADABLE`.
- `APP_DOMAIN` and `LIVEKIT_DOMAIN` must be host names alone; a scheme, a path or a
  port is refused as `PROD_ENV_DOMAIN` (Caddy serves them on 80 and 443 only).
- Caddy and Redis are pinned by digest instead of floating major tags (`CADDY_IMAGE`
  and `REDIS_IMAGE` override them), and the recommended LiveKit is v1.13.11.
- A release's own `docker-compose.production.yml` (a release asset) has no build
  section and runs every image by the digest `release.json` names, LiveKit included:
  in that file `HUDDLECAFE_APP_IMAGE`, `HUDDLECAFE_LIVEKIT_IMAGE`,
  `HUDDLECAFE_REDIS_IMAGE` and `HUDDLECAFE_CADDY_IMAGE` override them, and
  `LIVEKIT_IMAGE`, `REDIS_IMAGE` and `CADDY_IMAGE` are ignored. `SHA256SUMS` checks the
  assets.
- The container refuses to start without `APP_URL` and `LIVEKIT_URL`
  (`PROD_ENV_PUBLIC_URL`), which only happens outside the production Compose file.
- Development reads `APP_URL` and `LIVEKIT_URL` from `.env.local`. For this release
  it still falls back to the old `NEXT_PUBLIC_*` names; 0.3.0 removes the fallback.

#### Upgrading

From 0.1.0: delete the two `NEXT_PUBLIC_*` lines from `.env.production`, then run
the environment check and the start command as before. Docker Compose 2.17 or later is
needed. No schema change; the previous image still runs on the same database. The first
start recreates the Caddy and Redis containers (their images are now pinned by digest) and
restarts LiveKit with Redis, which drops calls and connections in progress for a few
seconds, so upgrade when no calls are running.
