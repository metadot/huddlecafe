# Releasing

A release is an annotated `vX.Y.Z` tag on `metadot/huddlecafe` (`git tag -a`; a
lightweight tag is refused, and a pre-release tag such as `v1.3.0-rc1` runs nothing).
Pushing the tag runs
`.github/workflows/release-image.yml`, which publishes:

- the app image, `ghcr.io/metadot/huddlecafe`, and the `huddlecafe` CLI image,
  `ghcr.io/metadot/huddlecafe-cli` (`Dockerfile.cli`), each for `linux/amd64` and
  `linux/arm64`, tagged `vX.Y.Z` (and `vX.Y` when it is the newest of its line) and named
  by digest everywhere it matters;
- a GitHub release whose assets are `release.json` (every image the release runs, the CLI
  included, by digest), a `docker-compose.production.yml` with no build section and every
  image pinned to its digest, the `Caddyfile`, `livekit.production.yaml`, `install.sh`
  (the installer bootstrap, `scripts/release/install.sh` with the release's tag and origin
  written in, so it downloads exactly this release's files), `huddlecafe` (the host command,
  `scripts/huddlecafe`) and `SHA256SUMS`.
  In that Compose file `HUDDLECAFE_APP_IMAGE`, `HUDDLECAFE_LIVEKIT_IMAGE`,
  `HUDDLECAFE_REDIS_IMAGE` and `HUDDLECAFE_CADDY_IMAGE` override the images;
  `LIVEKIT_IMAGE`, `REDIS_IMAGE` and `CADDY_IMAGE`, which a source install may set, are
  ignored.

`release.json` also names its origin, the GitHub repository that published it
(`https://github.com/metadot/huddlecafe`); the installer writes it into the install's
`VERSION`, and `update` and `restore` download from it.

Only `metadot/huddlecafe` publishes, and a repository set up for a rehearsal (below).
Every publishing job and step checks
`github.repository == 'metadot/huddlecafe' || vars.HUDDLECAFE_RELEASE_REHEARSAL == github.repository`,
so the same workflow in a fork or in the maintainers' private development repository
publishes nothing (a tag push there still builds, as a check, but pushes no image and
writes no release). `tests/release.test.mjs` fails if a publishing step loses that guard.

## Before tagging

1. The `CHANGELOG.md` entry for the version exists and says what changed, which version
   it upgrades from, what configuration changed and how long the upgrade interrupts calls.
2. `make check` passes on the commit you will tag.
3. The pinned images in `release.base.json` are the ones you tested. To move one, look up
   the new version's multi-platform digest and change it in `release.base.json`,
   `docker-compose.production.yml` and, for LiveKit, `.env.production.example`,
   `docker-compose.yml` and the `LIVEKIT_IMAGE` hint in `scripts/check-production-env.mjs`
   (`tests/release.test.mjs` checks they agree). The Node image both Dockerfiles build on is
   pinned the same way, a version tag and its digest: change it in every `FROM node:` line of
   `Dockerfile` and `Dockerfile.cli`, in `NODE_IMAGE` in `scripts/deploy.sh`, and in both
   environment-check commands in `docs/MANUAL-INSTALL.md` (`tests/release.test.mjs`,
   `tests/deploy.test.mjs` and `tests/production-docs.test.mjs` check they agree):

   ```bash
   docker buildx imagetools inspect caddy:2.11.9-alpine   # the Digest: line, an image index
   ```

4. `upgrade_from` in `release.base.json` lists the minor versions this release upgrades
   from (the previous two).
5. `min_shim` in `release.base.json` is the lowest `SHIM_VERSION` (in `scripts/huddlecafe`)
   this release's CLI works with. Raise it to the release's own `SHIM_VERSION` when the CLI
   needs something the shim does (a new mount, flag or handoff), and raise `SHIM_VERSION`
   itself whenever the shim changes in a way the CLI relies on. An update to the release then
   installs the release's `huddlecafe` asset first; leave it `null` otherwise.

## Cutting the release

Date the version's `CHANGELOG.md` entry (`## X.Y.Z (YYYY-MM-DD)`) and merge it. Then, from
the maintainers' private repository, `make export-public TAG=vX.Y.Z` says what would be
published, and `make export-public TAG=vX.Y.Z PUSH=1` publishes it
(`scripts/export-public.mjs`): one new commit on `metadot/huddlecafe`'s `main` with exactly
the files of `origin/master`, on the public history and never the private one, and an
annotated tag on it. It refuses a tag that does not match `package.json`, an undated
entry, a tag that already exists, and a committer address other than a GitHub no-reply
one. It creates the tag right before pushing it: the hourly health check times a release
from the tag's creation date, so a tag made long before its push reads as late (or, past
30 days, is never checked). Without `TAG`, it copies the code with no release. It creates no GitHub release, or at most a draft: the workflow
refuses a tag whose release is already published. The workflow then (one release at a
time, across tags):

1. builds each platform on its own native runner (`ubuntu-24.04`, `ubuntu-24.04-arm`) with
   `COMMIT` set to the tagged commit, so `/api/health` reports it, and pushes each by digest
   (untagged); builds the CLI image the same way, runs it once as a check and pushes the
   image it checked; another job checks the pinned base images;
2. checks the tag is an annotated `vX.Y.Z` (no leading zeros) that still exists on the
   repository and points at the commit the run built, and that its release is not already
   published (`scripts/release/tag-state.mjs`; a failed lookup stops the job rather than
   reading as "no release"), before anything is tagged;
3. merges the app's platforms, and the CLI's, into one image index each, tagged only
   `candidate-vX.Y.Z`, and refuses an index that does not list exactly `linux/amd64` and
   `linux/arm64`;
4. writes the assets with `scripts/release/render-release.mjs` and uploads them to a
   **draft** release (it creates the release if the export step did not, and refreshes
   the notes of an existing draft so they name this run's digests);
5. downloads the assets and checks them against `SHA256SUMS` and against what it rendered
   (the same checksums, this run's app and CLI images, an `install.sh` naming this tag, an
   `install.sh` and a `release.json` naming this repository as the origin, no other asset),
   logs out of GHCR, checks that each LiveKit, Caddy and Redis digest in
   `release.json` exists and serves both platforms (retried, for registry rate limits),
   pulls the app and CLI images for both platforms anonymously, and checks that the CLI
   image has the `install` command `install.sh` hands over to (a CLI image without it
   stops the job before anything is published);
6. decides again with every tag pushed meanwhile (and refuses a tag moved or deleted
   since the build), publishes the release, marking it latest only when it is the newest
   annotated `vX.Y.Z` (a patch to an older line is published without taking over latest),
   and then tags each verified index, the app's and the CLI's, `vX.Y.Z` (and `vX.Y` when
   it is the newest of its line). An existing `vX.Y.Z` image tag that names another image
   is refused, for either image, before publishing: it never moves.

Push one release tag at a time. Release jobs run one after another, but GitHub keeps only
one waiting: a third tag pushed while two are releasing cancels the waiting one, and that
release job must be re-run.

Any failure up to publishing leaves the release a draft and moves no image tag. Fix the
cause and re-run the failed jobs. A failure caused by the tagged content itself (a bad pin
in `release.base.json`, a broken Dockerfile) fails the same way on every re-run: fix it in
a new commit, cancel any release-image run still going for the tag, then move the
unpublished tag to it (`git tag -fa vX.Y.Z`, then push the tag with `--force`), which
starts a new run that reuses the draft. Never move a tag while a run for it is going: the
job re-reads the tag on origin right before publishing, but a move in the last moment
could still publish the old commit. A tag ruleset on `v*` (only maintainers create, update
or delete) keeps this to the maintainers. The platform digests are kept 30 days; after
that, re-run all jobs instead of the failed ones. Pull requests and the dry
run check the pins too, so this should be rare. If only the last part fails (the release is published
but its image tags did not move), tag the image by hand; the job refuses a published
release, so a re-run cannot do it:

```bash
gh release download vX.Y.Z --repo metadot/huddlecafe --pattern release.json --output release.json
docker buildx imagetools create -t ghcr.io/metadot/huddlecafe:vX.Y.Z -t ghcr.io/metadot/huddlecafe:vX.Y "$(jq -r .images.app release.json)"
docker buildx imagetools create -t ghcr.io/metadot/huddlecafe-cli:vX.Y.Z -t ghcr.io/metadot/huddlecafe-cli:vX.Y "$(jq -r .images.cli release.json)"
```

Leave out `-t …:vX.Y` when a newer patch of that line exists. A
published release is never rebuilt or replaced: the job refuses one, and you never
delete a published tag or image, because installs may already point at them.

### The first release only

GHCR packages start private, so the anonymous pull in step 5 fails the first time. Make
both packages, `huddlecafe` and `huddlecafe-cli`, public once (each package's settings on
GitHub → Change visibility → Public), then re-run the release job. Every later release
reuses them.

## A dry run

Actions → Release image → Run workflow builds both platforms and publishes nothing. Run
it on `metadot/huddlecafe` before the first release that ships images, and after any
change to the workflow or the Dockerfile.

Pull requests and the dry run also build the `huddlecafe` CLI image (`Dockerfile.cli`) and
run it once as a check (pull requests on `linux/amd64` only).

## A release rehearsal

To try the whole hand-over (bootstrap, image pull, `huddlecafe install`, `update`) on a
real server before a public release, publish from a scratch repository. The server downloads
its release assets and images without signing in, so the scratch repository and its packages
must be public while the rehearsal runs, and they hold this repository's history: do not
rehearse with code that is not ready to be seen.

1. Create a public repository whose owner and name are lowercase (image names follow it),
   push this repository's history to it without its tags (the hourly release check reads
   every recent tag), and set the Actions variable `HUDDLECAFE_RELEASE_REHEARSAL` to that
   repository's own `<owner>/<repository>` (Settings → Secrets and variables → Actions →
   Variables; the variable must name the repository, so one set for a whole organization
   publishes nothing elsewhere).
2. Push an annotated `vX.Y.Z` tag there. The release job publishes
   `ghcr.io/<owner>/<repository>` and `ghcr.io/<owner>/<repository>-cli`, and a release whose
   `release.json` and `install.sh` name that repository as the origin.
3. Make both packages public, as for the first release, and re-run the job.
4. On a throwaway server, run that release's bootstrap:
   `curl -fsSL https://github.com/<owner>/<repository>/releases/download/vX.Y.Z/install.sh | sudo bash`.
   The install, and every later `update` and `restore`, downloads from that repository; an
   update refuses a release that names another (`HC_RELEASE_ORIGIN`), and a restore keeps the
   install's own origin whatever the archive says.
5. Right after the install, open `/admin#calls` in a browser that has not run a call yet (a
   new private window) and press **Test my connection**. Each test must say "Calls will work
   from here." on an open network. In CI the first test after LiveKit starts sometimes gets no
   UDP through (LiveKit logs "removing participant without connection"); this tells whether a
   real install's first test does the same, which would give a new admin false firewall advice.
   Run it twice more, each time from a new private window after restarting LiveKit, so every
   test is the first one LiveKit sees. In `/opt/huddlecafe`:

   ```bash
   sudo docker compose -p huddlecafe --env-file .env.production -f docker-compose.production.yml restart livekit
   ```

   Note the three results in the release notes' rehearsal record.

Delete the repository, its packages and the server afterwards.

## Renaming or moving the repository

Every install records its release origin (`origin=` in `VERSION`), and `update` refuses a
release that names another (`HC_RELEASE_ORIGIN`), before any new command reaches the server.
Renaming or transferring `metadot/huddlecafe` therefore stops every install's updates until
its `origin=` line is edited by hand. Plan the move with a release that accepts both names
first; until then, do not rename or transfer it.

## Checking a release by hand

```bash
gh release download vX.Y.Z --repo metadot/huddlecafe --dir release
(cd release && sha256sum -c SHA256SUMS)
docker buildx imagetools inspect "$(jq -r .images.app release/release.json)"
docker buildx imagetools inspect "$(jq -r .images.cli release/release.json)"
```

The install address is the latest release's bootstrap on GitHub,
`https://github.com/metadot/huddlecafe/releases/latest/download/install.sh`; there is no
short address on huddlecafe.com. After publishing, check it serves the new release's bytes:

```bash
cmp <(curl -fsSL https://github.com/metadot/huddlecafe/releases/latest/download/install.sh) <(curl -fsSL https://github.com/metadot/huddlecafe/releases/download/vX.Y.Z/install.sh)
```

`.github/workflows/release-health.yml` runs the same checks every hour on every tag
pushed in the last 30 days: a tag older than an hour with no published release, a missing
asset, an image without both platforms, or an app or CLI image tag that is not the image
its `release.json` names turns the run red.
