# Contributing to Huddle Cafe

Thanks for looking. This file says what to expect from the project, how to get a
development copy running, and what a pull request needs before it can be merged.

## What to expect

- **Huddle Cafe is maintained by Metadot.** Issues and pull requests are read and answered;
  there is no paid support or promised response time.
- **The supported setup is the Docker Compose stack in [PRODUCTION.md](PRODUCTION.md)**, on one
  server. Other setups may work. A bug that only shows up in one of them may be closed if it
  cannot be reproduced on the supported stack.
- **Bug-fix pull requests are welcome.** Open one directly, with a test that fails before the
  fix (see [Tests](#tests)).
- **A feature starts as an issue.** Describe the problem before writing code, and wait for a
  yes. A feature pull request with no agreed issue is likely to be closed, however good the
  code is: every feature is something one person maintains from then on.
- **Questions** go in the question form under Issues. **Security problems** never go in a
  public issue: follow [SECURITY.md](SECURITY.md).
- Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- **License.** The code is published under the [AGPL-3.0](LICENSE). Contributions come in under
  the [Contributor License Agreement](CLA.md): you keep the copyright to your work and grant
  Metadot a license to use it, including on terms other than the AGPL. On your first pull
  request, the CLA assistant (cla-assistant.io) asks you to sign it once, with your GitHub
  account; a pull request is merged only after that. If your employer owns what you write, the
  employer signs too (section 5 of the CLA says how). Code offered in an issue or an email is
  merged only once its author has signed as well.

## Set up

You need Node 22.18 or later (24 is recommended: `nvm install && nvm use` reads `.nvmrc`),
**exactly** pnpm 12.14.0 (`npm install -g pnpm@12.14.0`), Docker running with Compose 2.17 or later,
and Make (on macOS it comes with the Command Line Tools: `xcode-select --install`; on Ubuntu or Debian,
`sudo apt install make`; on Windows use WSL).
Then, from a clone:

```bash
make dev
```

`make dev` does, in order:

1. Stops at once if port 3000 is taken, naming the command that shows what holds it. Run it on
   another port with `make dev PORT=3001`.
2. Checks the prerequisites: the Node version, the exact pnpm version, Docker Compose, and that
   `NODE_ENV` is unset or `development`.
3. Installs the dependencies from the lockfile (`pnpm install --frozen-lockfile`).
4. Creates `.env.local` from `.env.example`, but only when there is no `.env.local`,
   `.env.development.local`, `.env.development` or `.env`. An existing env file is never
   overwritten: when it predates a setting `.env.example` now has (`INSTANCE_ADMINS`), or
   leaves it empty, the step prints the line to add and the file to put it in instead.
5. Starts LiveKit and Mailpit in Docker, repairing or reusing containers where it can, then
   waits until the LiveKit API accepts its credentials and SMTP answers.
6. Applies the committed migrations and adds the development seed data.
7. Starts Next.js on <http://localhost:3000>.

If a step fails, it stops and says what to fix. `make setup` runs steps 2 to 6 without
starting Next.js.

pnpm may offer to update itself during the install; stay on 12.14.0, because `make dev` checks
for exactly the version the lockfile was made with.

To see a knock: open <http://localhost:3000> and choose **Sign in as Admin**. In a private
window choose **Sign in as Alex**, and press **Knock to enter** on Admin’s office; back in the
first window, press **Let in**.

Everything listens on this machine only. `DEV_HOST=0.0.0.0 make dev` opens Next.js and the
LiveKit and Mailpit ports to other devices on your network; a call from another device also
needs `LIVEKIT_URL` and `node_ip` in `livekit.yaml` set to this machine's address.
Development mode has one-click sign-in, so do that only on a network you
trust.

### Local addresses

| What | Where |
| --- | --- |
| The app | <http://localhost:3000> |
| The seeded workspace | <http://localhost:3000/workspace/dev-workspace> |
| Mailpit, the development mail catcher | <http://localhost:18025> (SMTP on `localhost:11025`) |
| LiveKit | `ws://localhost:7880` |

### The seed

The seed creates the **Huddle Cafe Dev** workspace with three people:

- **Admin** (`admin@huddlecafe.local`), the owner;
- **Alex** (`alex@huddlecafe.local`), an admin;
- **Sam** (`sam@huddlecafe.local`), a user.

It has the shared rooms Common Room, Theater and Focus, and a personal office for each of the
three. On a new database, Admin's door starts at knock first, so there is a door to knock on.

Admin is also the install's instance admin (`INSTANCE_ADMINS` in `.env.example`), with a
stored grant refreshed on every seed, even after a local revocation. An empty development
install starts with open sign-up and everyone able to create workspaces. Later seeds keep
existing sign-up and workspace-creation settings. Alex and Sam receive no instance-admin grant.

The **Sign in as Admin** and **Sign in as Alex** buttons on the login page sign in without email,
and work in development only. Each button adds missing seed data before creating the session,
so a fresh database also has a usable workspace when started with `pnpm dev` alone. Existing
accounts and workspace edits are preserved. Use one in a normal window and the other in a private window to
be two people: sign in as Alex and knock on Admin's door. To sign in as Sam, ask for a magic
link and open it in Mailpit. Magic links are also printed in the Next.js terminal.

### Dev tools

The wrench at the bottom of the left navigation opens **Dev tools** (`/dev`), on the development
server only. **UI sounds** plays every sound in the app and flags one used twice. **Create 50
users** adds invented people to Huddle Cafe Dev, each with an office, plus random chat in the
shared rooms and private messages to you. Each press adds 50 more; `make db-reload-dev` starts
over. Sign in as any of them with a magic link opened in Mailpit.

### Try room radio

With `make dev` running, join Theater as Admin and join the same room as Alex in a second browser.
Press **Play** in Admin’s room radio. Both callers should hear the station, including someone
who arrives after playback starts. If a browser needs a gesture for audio, choose **Listen**.

Open the station menu or use the previous and next buttons to change presets. The player shows
the broadcaster’s current song when available. Try muting Alex’s radio. Alex’s meter settles
while Admin’s keeps moving. **Stop listening** disconnects just that caller. **Stop** under
**For the room** stops both players and clears the on-air sign from the room list. Only the
tenant can change a personal office’s station.

Each listening browser connects directly to the station, which can see its IP address, including
during mute. The room keeps its station until someone switches it off or the app restarts.

Run `pnpm exec playwright test e2e/room-radio.spec.ts` against the development app.
The tests use the seeded Admin office and Theater. They intercept broadcasts with local test audio.
Set `E2E_BASE_URL` to your development URL if using a different port.

### Running setup again

The seed only adds what is missing. It keeps existing accounts, names, room edits, invite codes
and other workspaces, so a development database seeded before a change keeps what it had: one
seeded before the rooms were renamed keeps Lobby, Focus Room and Team Room, and one seeded
before the rename to Huddle Cafe keeps its `@dropin.local` addresses, which the Admin and Alex
buttons still sign in to. `make db-reload-dev` starts over from scratch.

Seeding is refused when `NODE_ENV` is set to anything other than `development`. Migrations load
the same `.env*` files, in the same order, as Next.js does, including a custom `DATABASE_PATH`.

### Commands

| Command | What it does |
| --- | --- |
| `make dev` | Prepare everything and run Next.js in the foreground (`PORT=3001` for another port) |
| `make setup` | Prepare everything without starting Next.js |
| `make doctor` | Check Node, pnpm and Docker, repair and start LiveKit and Mailpit, and test their connections |
| `make check` | Lint, type-check, test and build, exactly as CI does; run it before a pull request |
| `make test` | Run the test suite (`pnpm test`) |
| `make migrate` | Apply the committed database migrations |
| `make seed` | Apply migrations and add any missing development seed data |
| `make db-reload-dev` | Delete the development database (and its WAL files), then migrate and seed it from scratch; stop `make dev` first |
| `make seed-screenshots` | Add the invented people the README screenshots show (development only) |
| `make themes` | Regenerate the theme CSS and manifest from `scripts/theme-palettes.mjs` |
| `make cli-docs` | Regenerate `docs/CLI.md` from the `huddlecafe` command's `--help`; a test fails when the two differ |
| `make logs` | Follow the LiveKit and Mailpit logs |
| `make down` | Stop LiveKit and Mailpit; keeps the containers and the database |
| `make maintainer-guard PRIVATE_ROOT=<sha>` | Maintainers only: install the pre-push guard for the public repository |

Run workstation commands for production from the separate `huddlecafe-devops`
repository. Its README covers SSH setup and the operator runbooks. This checkout
builds the [server CLI](docs/CLI.md) and [release assets](docs/RELEASING.md).

### Day to day

Ctrl+C stops Next.js. `make down` stops LiveKit and Mailpit separately. After `make setup`,
`pnpm dev` starts Next.js alone when the services are already running; the app also applies
pending migrations the first time it opens a development database. `pnpm lint` and
`pnpm exec tsc --noEmit` run the linter and the type-check on their own.

### Development settings

Every local default is in [`.env.example`](.env.example). Edit your env file and restart
Next.js to change the database path or a service address. Production settings are listed in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

- **LiveKit credentials.** In development, when both `LIVEKIT_API_KEY` and
  `LIVEKIT_API_SECRET` are unset, the app uses the development pair in `livekit.yaml`. Outside
  development both are required. Set both together when you point at another LiveKit server.
  The server-side API address is `LIVEKIT_HOST`, falling back to `LIVEKIT_URL`, then
  `http://localhost:7880`.
- **Mailpit ports.** Mailpit uses host ports 11025 (SMTP) and 18025 (web UI), away from the
  ports other projects tend to take. Override them with `SMTP_PORT` and `MAILPIT_UI_PORT` in
  your env file, then run `make dev` again.
- **Make loads your env before Compose.** Docker Compose does not read `.env.local` by itself,
  so every Make target that runs Compose goes through `node scripts/dev.mjs compose …`, which
  loads the same env files as Next.js first. The container ports and the app's settings
  therefore agree. Use that instead of a bare `docker compose` in development.
- **Several checkouts share one LiveKit and one Mailpit.** Their host ports are fixed, so when
  another checkout of this project (a git worktree, say) already runs them, `make setup` reuses
  those containers and says which. Their `livekit.yaml` is then the live one: `docker stop`
  them and run `make dev` again to use your own.

### Where things are

```
src/
├── app/                 Next.js App Router
│   ├── (main)/          Signed-in pages: workspaces, offices, settings, chat
│   ├── api/             Route handlers: auth, avatars, chat images, health, livekit, offices, push
│   ├── auth/verify/     Magic-link landing page
│   ├── connection-test/ Hidden probe page for the connection test on /admin
│   ├── gate/            One-release redirect for old password-page bookmarks
│   ├── join/            Invite links
│   └── login/           Sign-in page
├── actions/             Server actions: every mutation, each checking the session and membership
├── components/
│   ├── ui/              shadcn/ui primitives
│   ├── workspace/       Workspace sidebar, dialogs and settings
│   ├── office/          Rooms, the call, doors and knocks, room extras
│   ├── chat/            Room chat and direct messages
│   └── …                install/, layout/, motion/, presence/, push/
├── lib/
│   ├── db/              Schema, client, migration runner, seeds
│   ├── auth/            Sessions and sign-in link redemption
│   ├── livekit/         Server client, room access, eviction, hands and deafen
│   ├── audio/           Sounds and noise suppression
│   ├── push/            Web push
│   └── …                email/, mail/ (the outbox), room-extensions/, voice/ and single-file helpers
├── styles/              Generated theme CSS and room-extras styles
├── instrumentation.ts   Server start-up: starts mail delivery, refusal digests and the call-access sweep
└── proxy.ts             Route protection (Next.js 16's replacement for middleware)
drizzle/                 Committed SQL migrations
scripts/                 What the Make targets run
tests/                   tests/*.test.mjs
e2e/                     Playwright tests for sign-in, calls, chat, radio and the admin layout
docs/                    Feature guides
public/                  Icons, the service worker and room-extras artwork
```

[AGENTS.md](AGENTS.md) is the architecture guide: the data model, the call, doors and knocks,
chat, and the reasons behind the parts that look odd. Read the section for the area you are
changing before you change it.

## Tests

**Write the test first.** Every bug fix and every new behaviour starts with a test that fails
for the reason you are about to fix. Run it and read the failure before you touch the source.
Then make it pass with the smallest change. A test written after the fix only proves the code
does what it now does; one written before proves the bug was real and that your change is
what removed it. If you cannot write a test that fails, you do not know yet what is broken.

The tests use Node's built-in test runner with tsx. There is no Jest or Vitest. Each file is
`tests/<area>.test.mjs`. Most of them do not import app modules through the `@/` alias:
they load a TypeScript source file with `ts.transpileModule` and run it with an injected
`require`, passing mocks as a `dependencies` map (a fake `@/lib/db` or `next/headers`, for
example). `loadSource` in `tests/auth.test.mjs` is the pattern to copy for server code. Client
components get the same treatment: call the component as a function with stubbed hooks, walk
the element tree it returns, and invoke the handler under test, as
`tests/chat-components.test.mjs` does.

```bash
make test                                                                      # everything (pnpm test)
node --import tsx --test tests/livekit.test.mjs                                # one file
node --import tsx --test --test-name-pattern="magic link" tests/auth.test.mjs  # one test by name
```

`pnpm test` also runs two checks before the test files: every theme's text contrast
(`scripts/check-themes.mjs`) and the shape and palette rules from `DESIGN.md`
(`scripts/check-shape.mjs`).

The connection test on `/admin`, and that page's layout at 320 px, at 200% zoom and from the
keyboard, also have browser tests in `e2e/`, run by Playwright
(`playwright.config.ts`) against a running development app and its LiveKit. `make test` and
`make check` do not run them:

```bash
make setup                                   # LiveKit, Mailpit, migrations and seed
pnpm dev                                     # in another terminal
pnpm exec playwright install chromium        # once
pnpm exec playwright test
```

The UDP-blocked case runs only with `CONNECTION_TEST_IPTABLES=1`, `LIVEKIT_NODE_IP` and `sudo`.
The **Connection test in a real browser** CI job runs LiveKit on the host network with
production's ports first, because the development `livekit.yaml` also opens a UDP range
Docker does not publish; against it, or Docker Desktop on macOS, the UDP check can fail
on an open network (`docs/proposals/connection-test.md`).

## Changing the database

The schema is `src/lib/db/schema.ts`, and every change to it ships as a committed migration:

1. Edit `schema.ts`.
2. Run `pnpm db:generate` (drizzle-kit generate). It writes a new SQL file to `drizzle/` and
   updates the snapshot and journal in `drizzle/meta/`.
3. Read the generated SQL before you commit it. A table rebuild where you expected one added
   column is the usual surprise; SQLite rebuilds a table for many changes.
4. Run `make migrate` against your existing development database, and `make db-reload-dev`
   to check a fresh one. Add a test for the new behaviour.
5. Commit `schema.ts`, the SQL file and `drizzle/meta/` together.

Rules:

- **Committed migrations only.** The development CLI, the development auto-migration and the
  production container entrypoint all apply the same `drizzle/` folder. Never use
  `drizzle-kit push` or anything else that changes a schema around the migrations; a test
  refuses a script that does.
- **Never edit a migration that has been merged.** Add a new one.
- Migrations only run forward. In production the container applies pending migrations when
  it starts, after writing a backup copy of the database. In the pull request, say whether
  the previous release still runs against the new schema, because that decides how a
  rollback works.
- The development seed (`src/lib/db/seed.ts`) adds what is missing and keeps what people
  edited. Keep new seed data that way.

## Before you open a pull request

1. **Commit everything.** Review tools and CI see commits, not your working tree.
2. **Run `make check`.** It runs lint, the type-check, the tests and a production build
   against a throwaway database, which is exactly what CI runs on every pull request.
3. **Review your own diff** before you ask anyone else to, or run an automated reviewer over it
   if you use one. Treat each finding as a reviewer's comment: check it against the code, fix
   the valid ones test-first, and review again. Fixes made during review are where new bugs
   come from, so expect more than one round.
4. **Fill in the pull request template.** Say what changed and why, how you tested it, and
   link the issue for a feature.

Keep a pull request to one change. Write commit messages that say what changed for the person
using Huddle Cafe, not which files moved.

## Review

An automated reviewer comments on every push to a pull request, and it comes first. A person
decides: the maintainer reads the change, the reviewer's comments and your answers, and
merges or asks for changes. The reviewer's comments are suggestions. Fix the ones that are
right, and reply to the ones that are not with the reason. Its check can pass while it still
has open comments, so read them after every push: it reviews each push again, and a later
push can raise something new.

CI must pass. The **Lint, types, tests, build** job is required. The **Quick start smoke test**
job follows the quick start from a clean checkout; it can fail for reasons outside the code
(it pulls Docker images), so a red run there is read, not ignored. The **Connection test in
a real browser** job runs the Playwright tests above against a real LiveKit.

## Working in public

Commits, pull requests, issues and review comments on this repository are public, and they
stay public. In any of them, never include:

- the name of a customer, a user or whoever asked for a change;
- the text of a support or helpdesk ticket, quoted or paraphrased;
- an internal URL, a hostname, an IP address or a server path;
- a screenshot of a real workspace, or of anything showing a real person's name, face or
  messages.

Describe the behaviour instead: "the knock button stayed enabled after
the door closed", not who reported it or where. If a change comes from a support ticket, cite it as
`helpdesk-<number>`, never `#<number>`, which GitHub would turn into a link to an unrelated
issue. Use invented people and `example.com` addresses in tests, docs and screenshots. The one
exception is a test that needs a configuration the production checks accept: they refuse every
reserved domain (`example.com`, `.test`, `.invalid` and the like), since no mail reaches one, so
those tests use the invented company `acme.io`. Never a real person's or a customer's address.

## Screenshots

The README screenshots are made from development data, never from a real workspace:

1. `make seed-screenshots` adds ten invented people, with signs on their doors, status lines
   and mixed door states, to the development workspace. It runs in development only and is safe to
   run again. It prints who should sit in which room.
2. Being in a room is live, so sign those people in (their magic links land in Mailpit) and
   walk each into the room it printed.
3. Capture from a 1280 by 800 viewport at 2x, in the default theme (Tokyo Night).
4. Keep each file under 400 KB, strip its metadata, and give it alt text that says what it
   shows.

Invented people only: no real person's name or face, and no real workspace.

`docs/assets/social-preview.png` is the repository's social preview, the image GitHub shows
when someone links to the repository. Nothing in the code or the docs points at it: it is
uploaded by hand under Settings > General > Social preview, so upload it there again after
changing it. The rules above apply to it too.

## Using coding agents

Coding agents are welcome here; the maintainer uses them too. [AGENTS.md](AGENTS.md) is
written for them and for you. Whatever wrote the code, you are the one submitting it: you
should be able to explain every line, and the rules above apply the same way.


### Workspace entry and access checks

Use the development Admin and Alex logins in separate browser sessions. Create
a disposable workspace, copy its invite, join in the other session and verify
that the Common Room preview waits for **Join room**. Keep any existing call
connected while previewing and while an admission is refused. Also exercise
clipboard denial, full seats, a rotated link, closed history, suspension, role
changes, dismissals from two tabs and a lost invitation response. Use **Check
results** to reconcile a saved operation; do not blindly resend a partial batch.

The focused migration, entry, notice and mail tests use Node's test runner:

```bash
node --import tsx --test tests/onboarding-*.test.mjs tests/invite-*.test.mjs tests/access-settings.test.mjs tests/refusal-digest.test.mjs tests/auth-metadata.test.mjs
```

Migrations must preserve the workspace and user deletion triggers and clear a
new workspace's first-team flag on the first actual non-owner membership insert.
The committed trigger covers every membership writer, including magic-link
redemption and development/screenshot seeds; ignored inserts and later departures
do not reset it. Existing/seeded workspaces start without first-team help.

Before release, run `make check` and `make test-admin-api-edge` on frozen content.
Record actual browser/provider checks separately from unit tests, mobile
emulation separately from a native phone keyboard check, and observed newcomer
usability separately from an agent's scripted journey. Record missing coverage;
do not treat one as proof of another. Use only disposable local identities and
mail sinks in automated tests.

### Invitation and notice errors

The first-session controls retain `success`, `data`, `error` and stable `code`
fields. A failure also names its operation, a safe fix, this documentation anchor,
the side-effect result (`none`, `partial`, `complete` or `unknown`) and recovery
(`retry`, `read-first` or `ask-human`). Unexpected server failures add an opaque
reference shared with a protected log; no exception, address, token, message body
or configuration value is returned or logged. Local clipboard/media errors use
their own reason and device guidance, without a remote reference.

Closing and reopening an invitation dialog keeps an unresolved request in the signed-in
shell; use **Check results** rather than starting a new batch. A full browser reload clears
that in-memory recovery: check with recipients before intentionally sending again. Access
settings recheck current values after a server refresh; **Check current invite link** also
provides a manual read without replacing the link.

| Codes | Result and next action |
| --- | --- |
| `WORKSPACE_UNAVAILABLE`, `INVITE_REQUEST_REFUSED`, `ENTRY_REFUSED` | No new write. Check the input and current access; unavailable workspaces do not disclose their state. |
| `INVITE_OPERATION_INVALID`, `INVITE_OPERATION_MISMATCH` | This action queued nothing. Keep the original list/reference and check with recipients before an intentional new operation. |
| `INVITE_OUTCOME_UNKNOWN` | The original operation remains unknown. Use **Check results** or ask recipients; checking never queues mail. |
| `INVITE_STORAGE_UNAVAILABLE` | A confirmed transaction rollback queued nothing and can be retried. An `unknown` response requires **Check results** first. |
| `WORKSPACE_FULL` | No membership or invitation batch was added. Ask for room, then retry with a current link. |
| `INVITE_EXPIRED` | No membership was added. Ask whoever sent the invite for a fresh link. |
| `INVITE_LINK_REFUSED`, `NEW_MEMBER_SETTING_REFUSED`, `WORKSPACE_JOIN_REFUSED` | The command was refused. Keep the last committed value and follow its safe fix. |
| `INVITE_LINK_UNAVAILABLE`, `NEW_MEMBER_SETTING_UNAVAILABLE`, `WORKSPACE_JOIN_UNAVAILABLE` | Outcome may be unknown. Read current settings/workspaces before repeating a change; give the operator the reference if needed. |
| `INVITE_SETTINGS_UNAVAILABLE` | The read failed; retry it before another change. This is not permission to rotate a link. |
| `NOTICE_INVALID` | No dismissal was written. Recheck current notices; other notice identities are unaffected. |
| `NOTICE_DISMISS_UNAVAILABLE` | Confirmed rollback. Retry the same personal notice once; its reference identifies the protected failure. A lost response can also be resolved by that same idempotent dismissal or the next eligibility read. |
| `UNAUTHENTICATED`, `INVALID_REQUEST`, `ONBOARDING_UNAVAILABLE` | Private onboarding reads use RFC 9457 errors with operation/recovery context. Sign in, correct the request, or retry the read as its fix directs. |

Retries of a queued message are SMTP work, separate from a form's saved result.
The [owner-summary runbook](docs/OPERATIONS.md#full-workspace-owner-summaries) explains
its defer, retry, settled and unknown-outcome diagnostics and original expiry.
