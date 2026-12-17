# TODOS

## Doors and knocks

### Client tests for the knock hook, token cache and door feed

**What:** Hook tests for `useKnock` (withdraw after accept, a knock that is gone, a completion after unmount), the token cache's remount grace in `office-room.tsx`, and the shared door feed in `use-office-doors.ts`.

**Why:** The token cache grace is what keeps a closed door closed when you come back to an office; if `leftAt` stopped being set, the bypass would return and no test would notice. The door feed's ref count could leak an interval or stop doors on screen.

**Context:** `tests/chat-state.test.mjs` has a hand-rolled hooks harness (with `useSyncExternalStore`) that can load these with a fake `Date.now` and fake timers. Server rules are already covered in `tests/knocks.test.mjs` and `tests/workspace-roles.test.mjs`.

**Effort:** M
**Priority:** P2
**Depends on:** None

### Keep the current call when trying a door that refuses you

**What:** Clicking a closed or ask-first office in the sidebar leaves your current call before the token route says no. Keep the current room mounted until the target admits you.

**Why:** The token route already avoids evicting you on a refusal, but the page swap unmounts the call first, so just trying a door ends your conversation.

**Context:** Found in review. `OfficeRoom` resets its token on room change (`office-room.tsx`); the floor card already knocks in place without navigating.

**Effort:** M
**Priority:** P2
**Depends on:** None

### First in-call check-in after the connection is up

**What:** Start the first admission check-in from `handleConnected` (or retry until the server sees you), not 5 seconds after mount.

**Why:** A visitor who joins in the last seconds of their admission and immediately hides the tab can lapse before LiveKit lists them, and a later reload sends them back to knock.

**Context:** Narrow edge found in review. Renewal is in `src/app/api/livekit/participants/route.ts`; the heartbeat is `IN_CALL_FIRST_CHECK_IN_MS` in `office-room.tsx`.

**Effort:** S
**Priority:** P3
**Depends on:** None

### Check in only where an admission can renew

**What:** Run the in-call heartbeat only for an ask-first office that is not your own.

**Why:** Today it runs in every call, costing one LiveKit `listParticipants` call per minute per person where renewal never applies.

**Context:** The live door is already known in `RoomContent` (`liveDoor`, `liveOwnDoor`).

**Effort:** S
**Priority:** P3
**Depends on:** None

### Log LiveKit failures in the participants poll

**What:** Log non-404 errors from `listParticipants` instead of treating them as an empty room.

**Why:** A LiveKit outage silently stops admission renewal; it fails closed (a re-knock), but nothing says why.

**Context:** `src/app/api/livekit/participants/route.ts`, the `catch` after `listParticipants`.

**Effort:** S
**Priority:** P3
**Depends on:** None

### Quieter knock inbox polling

**What:** Skip the 5-second inbox poll for people with no ask-first doors, or elect one tab per browser.

**Why:** Every open tab polls forever, hidden ones included (deliberately, so a knock reaches someone in their editor), which adds load on the single SQLite instance.

**Context:** `src/components/office/knock-inbox.tsx`.

**Effort:** S
**Priority:** P3
**Depends on:** None

### Who edits a personal office's description

**What:** Decide whether a tenant can edit their own office's description (today only the owner and admins can, for anyone's office).

**Why:** The door is the tenant's; the description of their own office arguably is too.

**Context:** `updateOffice` in `src/actions/offices.ts` uses `canManageWorkspace`.

**Effort:** S
**Priority:** P3
**Depends on:** A product decision

### Simplify the knock inbox query

**What:** Drop the pre-query of asking offices in `getKnocksAtMyDoor`; the main query already joins offices.

**Why:** About ten fewer lines and one fewer query per poll.

**Context:** Advisory from a simplification review.

**Effort:** S
**Priority:** P4
**Depends on:** None

## Presence and calls

### More sources for room radio

**What:** After the five-station pilot, evaluate sharing audio from a browser tab and opening supported music-service links as separate options.

**Why:** Some rooms will want a particular program. Tab audio needs a clear boundary with screen sharing. Service links need a playback and permission model for each provider.

**Context:** Keep the personal office and shared room rules in [Room radio](docs/designs/room-radio.md). Check whether listeners can still opt out and whether playback ends when the source leaves.

**Effort:** L
**Priority:** P3
**Depends on:** Room radio pilot

### Presence polling that scales with offices

**What:** One aggregated, server-cached occupancy query instead of every visible tab asking LiveKit about every office every 5 seconds.

**Why:** Personal offices multiply rooms; with many tenants and tabs the `listParticipants` calls grow roughly quadratically on a single server.

**Context:** The polling rework the launch waits on. `useRoomParticipants` in `src/components/office/use-room-participants.ts`.

**Effort:** L
**Priority:** P2
**Depends on:** None

### Audio on by default

**What:** Decide and implement the plan's "audio on, camera off" default; the mic still joins off.

**Why:** The design doc's drop-in model assumes you can talk as soon as you walk in.

**Context:** `audio={false}` on `LiveKitRoom` in `src/components/office/office-room.tsx`.

**Effort:** S
**Priority:** P2
**Depends on:** A product decision

### Capture without Chrome's noise filter when suppression is on

**What:** When noise suppression is on, capture the mic with `noiseSuppression: false` so the DeepFilterNet3 model is the only denoiser; the switch and the fallback re-capture once on the same device with `restartTrack`.

**Why:** Only if the listening test hears "processed" voices from Chrome's filter stacked under the model. Launch leaves Chrome's filters on because it is the simplest and safest path.

**Context:** Restart the engine with the new setting; changing it live with `applyConstraints` was considered and rejected. The engine is `src/lib/audio/noise-suppression.ts`.

**Effort:** S
**Priority:** P3
**Depends on:** The listening test result

## Workspace pages

### Say why a workspace action was refused

**What:** When a workspace is suspended or its rooms are closed, actions answer with a code (`WORKSPACE_SUSPENDED`, `ROOMS_CLOSED`) beside the message, API routes answer with a problem+json body, and workspace pages send people to a page that says what happened instead of redirecting them home.

**Why:** Today most refusals are a plain error string and a suspended workspace's page redirects to `/`, so the client cannot tell a closed workspace from a missing one, and a page for a suspended workspace has nothing to show.

**Context:** `tests/status-walk.test.mjs` already calls every action and route in each state; once codes exist it can check each refusal's reason rather than only `success: false`. Chat already answers `ROOMS_CLOSED` (`src/actions/messages.ts`).

**Effort:** M (human) / S (CC)
**Priority:** P1
**Depends on:** The pages that explain a suspended or closed workspace

### Rooms that appear in everyone's open window

**What:** Refresh the room list (and the workspace rail) in open windows when it changes, on purpose: a version the existing polls already carry, or a slow poll of the list itself, then `router.refresh()` only when something differs.

**Why:** For about a week every poll re-rendered the open page about once a second, by accident, and that is what kept server-rendered lists current. With the accident gone, a room someone else creates, a new member's office, or a workspace you were just added to does not show in a window that is already open until it reloads, navigates or changes something itself. People leave the installed app open for days.

**Context:** The room list is server props only: `getOffices` in `src/app/(main)/workspace/[workspaceSlug]/(floor)/layout.tsx`, `getMyWorkspaces` in `src/app/(main)/layout.tsx`. Doors, unread counts and occupancy already poll through `src/components/office/workspace-feed.ts`, but only for the rooms in those props. Do not bring the refresh back with a cookie or `revalidatePath` on a poll: see the proxy rule in AGENTS.md. A refresh re-mounts `<head>`, which is harmless only while the manifest and page theme colours match.

**Effort:** M
**Priority:** P1
**Depends on:** None

### Remember the workspace last looked at from the page, not the proxy

**What:** Write the `last_workspace` hint from a client component mounted on workspace pages (it only runs for a page that is really on screen) and stop writing it in `src/proxy.ts`. Then give the rail's workspace links their prefetch back.

**Why:** The proxy records every GET to a workspace route, and it cannot tell a prefetch from a visit (Next strips `next-router-prefetch` before it runs). Links that prefetch another workspace still move the memory: the rail's HQ and Messages links off a workspace route, the user-settings link on `/chat` pages, the mini-call's link back to a room in another workspace, and a browser Back to a restored page leaves it stale. The result is the wrong palette on a legacy `/chat/<id>` page. A later fix turned prefetch off for the rail's workspace avatars to limit this, which makes switching workspace wait on a server render.

**Context:** Raised by three reviewers. The existing cookie is HttpOnly, and script cannot replace an HttpOnly cookie of the same name, so either use a new cookie name or set it from a small route handler. `workspaceSlugForTheme` in `src/lib/last-workspace.ts` already treats the value as untrusted, and the layout's lookup is membership-gated.

**Effort:** S
**Priority:** P2
**Depends on:** None

## Docs

### How-to for doors, knocks and tenancy; migration rollback notes

**What:** A short user-facing how-to (set your door, answer a knock, give a visitor a room) and rollback guidance in `PRODUCTION.md` for migrations 0009-0012.

**Why:** The reference lives only in `AGENTS.md`; operators have no rollback notes for the tenancy migrations.

**Context:** Documentation debt found by a docs audit.

**Effort:** S
**Priority:** P3
**Depends on:** None

## Design (from the design review, 2026-11-01)

Deferred findings from the design audit. The system itself is documented in `DESIGN.md`.

- [ ] **Three call-control clusters in an active room** (medium, interaction). The voice
      panel, the bottom control bar and the rail menu all control the same call and are
      on screen together. Needs a decision about which one owns mute and leave, so it was
      left alone rather than changed unasked.
- [ ] **The office room still renders a person as a circle in a large empty tile**
      (medium, hierarchy). The floor was rebuilt as a plan; the room inside it was not.
- [ ] **Icon buttons at 24-32px** (polish, interaction). Under the 44px target. The
      office room and chat rails want a density pass of their own.
- [ ] **Geist as the display voice** (polish, typography). Documented as the body and
      annotation face in DESIGN.md, which is the honest exemption for an Operate surface,
      but the brand has no display voice of its own.
- [ ] **`scripts/check-shape.mjs` only reads `className=` attributes** (low, tooling).
      Class strings held in `cva` variant tables, named constants, records such as
      `media-tones.ts`, or template literals are not scanned, so a violation written in
      one of those forms passes `pnpm test` while the same literal in a `className=` is
      rejected. Found in review and left deliberately.
- [ ] **Inherited grounds are not checked automatically** (low, tooling).
      `scripts/check-hover.mjs` exports a probe that measures them against a running
      page, but nothing runs it in CI; a transparent control that gains
      `hover:bg-raised` on a `--raised` parent would ship. Twelve of these existed
      before the probe found them.

## Releases and self-hosting

### Real-Docker job: two small follow-ups

**What:** The shim's stop step (`ExecStopPost` in `scripts/huddlecafe`) discards every `docker rm -f` error, not only "No such container", so a failed clean-up of an operation's container goes unreported; and the CI wipe guard records an `install.conf` hash it never compares.

**Why:** A container left behind by a failed clean-up is never named; the wipe guard reads stronger than it is.

**Context:** Left open by the final review of the real-Docker job (#85) and its follow-up. Filter only the "No such container" line in the stop step (test the systemd quoting in the real-Docker job), and compare the recorded hash in `step_fresh_server`.

**Effort:** S
**Priority:** P3
**Depends on:** None

### Caddy's CI-only setting: two narrow gaps left by the start-time check

**What:** `restore --undo` and a restore's own rollback check Caddy's CI-only setting only when they start the stack, after the app is stopped and the data put back; and every start resolves the settings (`docker compose config`) and then starts with a second read of the same files.

**Why:** Settings that carry `HUDDLECAFE_CADDY_GLOBAL` without the test harness (only an install edited by hand could) leave an undo stopped with its journal open until `.env.production` is fixed and the command run again; and a root edit landing between the two reads would start unchecked.

**Context:** Found by the review of the interrupted-recreate fix (after #85). Update already checks every start it can make before it stops anything; restore checks the archive's settings first. Fix the first by resolving the set-aside files in `restore.mjs` before `stopApp`, as `update.mjs`'s `reconcile` does; the second needs the resolved configuration passed to `up` (`-f -`), which changes how every start reads its files.

**Effort:** S (first), M (second)
**Priority:** P3
**Depends on:** None

### The interrupted-recreate clean-up: four edge cases

**What:** The clean-up before every start misses or mishandles four narrow cases: a leftover of a service with `container_name:` set in an override (its temporary name is `<12 hex>_<that name>`, which the pattern does not match); a start that names one service (`up caddy`) resolving the settings of every service, so a Caddy behind an inactive Compose profile is not checked; the real-Docker job's kill landing before Docker creates the replacement (the fixture then makes the leftover itself, so the job proves the clean-up but not the timing); and that job's poll for the `candidate` step, which a slow runner can miss.

**Why:** The first leaves such an install with the old failure (the app stopped after a rollback); the second lets an override skip Caddy's CI-only check; the last two weaken the CI proof or fail the job for nothing.

**Context:** Found by the final review of the interrupted-recreate fix (after #85). Match leftovers by the project and service labels plus the resolved container name; pass the start's service selection to `compose config`; stop the CI poll on any later step and name it, or pause at `candidate` under the harness.

**Effort:** S
**Priority:** P3
**Depends on:** None

### Delete my account, and export my data

**What:** A person can delete their own account and download what they wrote (messages, uploads, profile) from Your settings.

**Why:** Today only an instance admin can deactivate an account; nobody can erase their own data or take it with them. Privacy law in many places expects both.

**Context:** Deleting an account that owns a workspace needs an ownership handover first (the instance-admin handover from the sign-up policy work). Messages are soft-deleted today (`deletedAt`); a full erase must also remove the files under `uploads/`.

**Effort:** L (human) / M (CC)
**Priority:** P1
**Depends on:** The sign-up policy and instance admins

### Sign in with Google (OIDC)

**What:** An optional "Sign in with Google" (or any OIDC provider) beside the magic link, configured by env.

**Why:** Company installs already have an identity provider, and an OIDC sign-in cuts automated sign-ups on open installs.

**Context:** Accounts are keyed by email (`users.email`), so an OIDC sign-in can find or create the same account. The sign-up policy must run on this path too.

**Effort:** L (human) / M (CC)
**Priority:** P2
**Depends on:** The sign-up policy

### Move a workspace between installs

**What:** Export a workspace (rooms, members, messages, uploads) to a file and import it into another install.

**Why:** "Run it yourself" is only a real choice if a team can leave one install for another with its history.

**Context:** IDs are nanoids, so an import can keep them; members are matched by email on the target install. Uploads live beside `DATABASE_PATH`.

**Effort:** L (human) / M (CC)
**Priority:** P2
**Depends on:** None

### One-click deploy templates

**What:** Ready-made deploy recipes for common hosts (a Hetzner or DigitalOcean one-click, Coolify) that stand up the Compose stack with TLS.

**Why:** Self-hosting is the main reason to choose Huddle Cafe, and today it needs Node, Docker and a domain configured by hand.

**Context:** The public URLs are runtime settings derived from the domains, so one image serves every install, and each `vX.Y.Z` tag publishes it with a Compose file pinned by digest (`docs/RELEASING.md`). The self-hosting plan (2026-11-22 autoplan) gives the installer an unattended mode (`install --yes` with flags, no secrets in user-data), which is the engine a marketplace image (Hetzner, DigitalOcean) or a Coolify template wraps.

**Effort:** M (human) / S (CC)
**Priority:** P2
**Depends on:** The `huddlecafe` installer's unattended mode

### Approval queue and auto-join for sign-up

**What:** An option for instance admins to approve each new account before it can open anything, and an option to drop people who sign up from an allowed domain straight into a chosen workspace.

**Why:** A company install may want a person to vet every new account, and to skip the invite step for its own domain.

**Context:** Deferred from the sign-up policy launch so account status could stay `active` or `deactivated`. The review planned a `pending` status, a `/pending` page, approval emails in both directions and a stored requested workspace; the plan in the private notes has the full design.

**Effort:** M (human) / S (CC)
**Priority:** P3
**Depends on:** The sign-up policy, the access module

### Invites locked to one address

**What:** An emailed invite that only the addressed person can use, expiring on its own.

**Why:** Today an emailed invite carries the workspace's shared code, so whoever receives a forwarded copy can join.

**Context:** Use a single-use token on the join link beside the shared code, revoked when the code rotates.

**Effort:** S (human) / S (CC)
**Priority:** P3
**Depends on:** The sign-up policy

### Challenge sign-in requests on open installs (Turnstile)

**What:** When the sign-up policy is `open` and `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are set, the sign-in form carries a Turnstile token and `requestMagicLink` refuses a missing or invalid one on screen (`SIGNIN_CHALLENGE_FAILED`, "Verification didn't complete. Reload the page and try again."), before any address lookup and with no mail.

**Why:** An open install sends mail to whatever address is typed; the per-address and per-client limits slow a script but do not stop one spread over many addresses.

**Context:** Deferred from the sign-up rules change (the plan's request flow, step 1). Both keys or neither; checked at start like the other paired settings. The refusal log reason is `challenge`.

**Effort:** S (human) / S (CC)
**Priority:** P1

### Keep abuse limits across restarts

**What:** Store each account's invite windows and the in-memory limiter's counts in SQLite instead of memory. (The install email budget and the refusal-mail cap already count from the mail queue.)

**Why:** A deploy or restart resets them, so on an open install someone can time sends around restarts.

**Context:** The limits live in `src/lib/limits.ts` and the in-memory limiter in `src/lib/rate-limit.ts`. A small table keyed by limiter and window is enough.

**Effort:** S (human) / S (CC)
**Priority:** P3
**Depends on:** The sign-up policy

### Set the whole sign-up policy through the Admin API

**What:** `PUT /api/admin/v1/settings` for the policy, lists and options, so an install's access setup can be scripted and reproduced.

**Why:** Today the policy is set by hand in Instance settings; an operator who rebuilds an install has to click it back.

**Context:** Reuse the Instance settings validation in `src/lib/instance`; the Admin API already has the error contract, and a whole-state `PUT` is idempotent the same way the entitlement endpoint is.

**Effort:** S (human) / S (CC)
**Priority:** P3
**Depends on:** The Admin API

### Admin API tokens scoped to one capability

**What:** Tokens limited to one kind of change (say, entitlements only, or suspensions only), beyond the read-only `ADMIN_API_READ_TOKEN` and the full `ADMIN_API_TOKEN`.

**Why:** The full token can suspend, deactivate and transfer ownership; a tool that only sets entitlements should not hold that.

**Context:** The token check is one function in the Admin API; give each route a capability and each token a list of them.

**Effort:** S (human) / S (CC)
**Priority:** P3
**Depends on:** The Admin API

### Publish a release when a tag is pushed

**What:** A workflow that creates the GitHub release from the matching `CHANGELOG.md` entry when a version tag is pushed.

**Why:** Releases are made by hand, so a tag can exist without release notes.

**Context:** `.github/workflows/release-image.yml` now creates and publishes the GitHub release on a `vX.Y.Z` tag, but its notes list only the image digests. What remains is adding the matching `CHANGELOG.md` entry to `release-notes.md` in `scripts/release/render-release.mjs`.

**Effort:** M
**Priority:** P3
**Depends on:** `CHANGELOG.md`

### Keep a record of repository traffic

**What:** Save the repository's view and clone counts once a week.

**Why:** GitHub keeps traffic data for 14 days, and a longer record is the only way to see where visitors come from.

**Context:** `gh api repos/<owner>/<repo>/traffic/views` and `.../clones`.

**Effort:** S
**Priority:** P3
**Depends on:** None

### One command for the README screenshots

**What:** A `make screenshots` target that seeds the fictional team, opens the sessions and captures the three README images.

**Why:** The images are captured by hand (`CONTRIBUTING.md` says how), so they drift from the app.

**Context:** Rooms show people only while live sessions are connected, so the capture needs real browser sessions, not just seed data.

**Effort:** M
**Priority:** P3
**Depends on:** None

### Bundle the fonts

**What:** Ship the Geist fonts with the app instead of downloading them from Google during the build.

**Why:** It removes a build-time connection and a known build failure when that download blips.

**Context:** `src/app/layout.tsx` uses `next/font/google`.

**Effort:** S
**Priority:** P2
**Depends on:** None

### One error shape for the setup scripts

**What:** Give `scripts/dev.mjs` and `scripts/doctor.mjs` errors the same shape as the newer scripts: a code, what happened, and a `Fix:` line.

**Why:** They are clear to a person and hard for a tool to act on. The port-conflict hint also names the SMTP port when the conflict is LiveKit's.

**Context:** `scripts/doctor.mjs`, the port-conflict branch.

**Effort:** M
**Priority:** P3
**Depends on:** None

### A short recording of a knock

**What:** A 30-second recording of a knock being answered, for the README.

**Why:** A still image cannot show the one interaction that explains the product.

**Context:** Two sessions on the fictional team seed.

**Effort:** S
**Priority:** P3
**Depends on:** The screenshot seed

### A two-browser test of the knock in CI

**What:** An automated test that signs in as two people and completes a knock.

**Why:** The CI smoke job proves setup and startup, not the flow the README promises.

**Context:** The repo has no browser runner. The server rules are covered in `tests/knocks.test.mjs`; this would cover the wiring between two sessions.

**Effort:** M
**Priority:** P2
**Depends on:** Choosing a browser runner

### TURN relay for networks that block UDP and port 7881

**What:** Turn on LiveKit's embedded TURN server over TLS (443 on the LiveKit host) so calls connect from networks that block UDP media and TCP 7881.

**Why:** Corporate and hotel networks often allow only 443; today those people cannot join a call, and the browser connection test can only say so.

**Pros:** Calls work from the most restrictive networks without operator firewall changes.

**Cons:** Another certificate and port to manage on the LiveKit host; relayed media costs server bandwidth.

**Context:** Deferred from the self-hosting plan (2026-11-22, taste d4). `livekit.production.yaml` has no `turn:` block. The connection test names TURN as not configured when TCP fallback also fails; start from LiveKit's `turn.enabled`, `tls_port` and `domain` settings and Caddy's certificate for the LiveKit host.

**Effort:** M (human) / S (CC)
**Priority:** P2
**Depends on:** The `huddlecafe` installer (config delivery and `doctor` checks)

### Off-site backup targets beyond `--copy-to`

**What:** Let the nightly backup push archives to S3-compatible storage or a restic/rsync repository, not only `scp` to another host.

**Why:** Seven local archives die with the VPS; most operators have object storage before they have a second server.

**Pros:** Recovery from server loss without a second machine.

**Cons:** Credentials for another service on the server; retention and encryption to design.

**Context:** Deferred from the self-hosting plan (2026-11-22, E6; d3 added `backup --copy-to user@host:path`). Archives are versioned (`format=1`) and checksummed, so a new target only changes transport.

**Effort:** M (human) / S (CC)
**Priority:** P3
**Depends on:** The `huddlecafe` backup command

### Install behind an existing reverse proxy

**What:** An `install --behind-proxy` mode that publishes the app and LiveKit on 127.0.0.1 and prints the nginx/Traefik upstream config instead of running Caddy.

**Why:** IT people often already run a proxy on 80/443; today pre-flight refuses and points to the manual guide.

**Pros:** Fits servers that host other sites.

**Cons:** TLS and WebSocket upgrade become the operator's job; LiveKit still needs 7881/7882 directly.

**Context:** Deferred from the self-hosting plan DX review (2026-11-22, taste d9). Start from the Caddyfile's two host blocks; the `/api/admin` 404 rule must be reproduced in the printed config.

**Effort:** M (human) / S (CC)
**Priority:** P3
**Depends on:** The `huddlecafe` installer

### Verify release attestations in the bootstrap

**What:** Have the bootstrap verify a GitHub artifact attestation (or a cosign signature) for the CLI and images, not only SHA-256 sums from the same origin.

**Why:** A checksum fetched from the same release catches corruption, not a compromised release; the CLI runs as root with the Docker socket.

**Pros:** Supply-chain integrity for a root-run tool.

**Cons:** Needs a verifier on fresh servers (no `gh` there); key or identity management.

**Context:** Deferred from the self-hosting plan eng review (2026-11-22, taste d11). Releases already pin digests in `release.json`; attestations would sign that manifest.

**Effort:** M (human) / M (CC)
**Priority:** P3
**Depends on:** The release manifest (`release.json`)

## Completed

### An update killed while Docker creates the new version can leave the app stopped

**What:** When an update is killed (its systemd unit) at the step where Docker creates the new version's container, the next update's rollback can leave the app container in Docker's "Created" state: the rollback's `docker compose up -d --force-recreate` returns, the app never starts, and the run ends `HC_UPDATE_ROLLBACK_FAILED` with the app down.

**Why:** A server reboot or a killed shell at the wrong second leaves the office unreachable until someone runs the update again by hand.

**Context:** Found by the real-Docker CI job (`scripts/ci/real-docker.sh`, `interrupt-unit`), once in two runs, with the kill timed on the journal's `candidate` step; killing at `validate` recovers every time, so the job kills there until this is fixed. Start in `scripts/cli/update.mjs` (`rollback`, around the `compose up -d --force-recreate --remove-orphans` call): record `docker inspect` state and `docker events` for the app container at the failure, then make the rollback start a container left in "Created" (or remove it before recreating). The fix's CI check kills at `candidate` every time.

**Also in the same pull request** (left open by the real-Docker job's final review, at its round cap):
- `update` checks the resolved Caddy setting in its plan only; check it again under the lock, before the gate (the deploy check has the same gap).
- `scripts/release/install.sh` checks the harness file's keys and `RELEASE_ORIGIN` but not the `TLS` and `CADDY` values; refuse them there too, before anything is downloaded.
- The job's path filter misses `scripts/login-link.mjs`, `scripts/mail-test.mjs`, `src/lib/health.mjs` and `src/app/api/health/**`; nothing adapts the Caddyfile with the global block empty; the CI wipe's `docker compose down -v` should name the installed `docker-compose.production.yml` and `.env.production` instead of relying on Compose finding the project's volumes by label.
- Not done here, moved to "Real-Docker job: two small follow-ups": the CI wipe guard's unused `install.conf` hash, and the shim's clean-up hiding every `docker rm` error.

**Effort:** M
**Priority:** P1
**Depends on:** The real-Docker CI job (#85)

**Completed:** 2026-11-27 (update recovery pull request)

- **Prebuilt container images** (0.2.0, unreleased, 2026-11-24): a `vX.Y.Z` tag
  builds the app image for linux/amd64 and linux/arm64, publishes it to GHCR by digest
  and attaches a Compose file that pulls every image by digest (`docs/RELEASING.md`).
- **Noise suppression button press handling** (2026-11-08): only a primary,
  non-control press latches the waiting state; releases are matched by pointer
  ID, and listeners are removed when the press ends or the button unmounts.
- **Noise suppression icon outside a call** (2026-11-08): the disabled glyph
  reads the saved browser preference, with a stable default for hydration.
