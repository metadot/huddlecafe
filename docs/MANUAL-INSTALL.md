# Install Huddle Cafe by hand (advanced)

The installer ([Install](INSTALL.md)) is the supported way to set up Huddle Cafe. This guide is
the manual path, for an install you build and run yourself, and it explains what the installer
does. Backups, settings and diagnostics that apply to every install are in
[Run Huddle Cafe](OPERATIONS.md).

An install made with `make deploy` has no Git checkout: where a command here says
`$(git rev-parse HEAD)`, use `$(cat REVISION)` instead.

## Pick one install method

By hand, there are two ways to get the code onto the server, and a server uses
**one of them, never both** (and never the installer as well):

- **A Git clone on the server** ([Configure](#configure) and [Start](#start) below). You upgrade with
  `git fetch` and `git checkout` on the server.
- **`make deploy` from a workstation** ([Deploy from a workstation](#deploy-from-a-workstation)).
  It ships a commit with `rsync --delete`, which deletes a clone's `.git`
  directory, and a directory it fills has no Git history to upgrade from.

## Configure

Get the code. Pick a release tag from the repository's Releases page and clone
exactly that tag:

```bash
git clone --branch <tag> --depth 1 https://github.com/metadot/huddlecafe.git /opt/huddlecafe
cd /opt/huddlecafe
cp .env.production.example .env.production
chmod 600 .env.production
```

Git says the clone is in "detached HEAD" state. That is expected: the checkout
is the tag itself, not a branch.

`.env.production` holds every secret of the install: the LiveKit secret and the
SMTP password. It is gitignored; keep it only on the
server, readable by root alone, and keep a copy wherever you keep secrets.

Edit it and replace every example value. The environment check in the next
section refuses any value that still starts with `replace-with-`, contains
`CHANGE_ME`, or names an `example.com` or `example.net` host, and prints a command
for each secret it refuses. Generate the secrets with the same commands:

```bash
echo "API$(openssl rand -hex 6)" # LIVEKIT_API_KEY
openssl rand -hex 32             # LIVEKIT_API_SECRET
```

Then set:

- `APP_DOMAIN` and `LIVEKIT_DOMAIN` to your two DNS names.
  The app's public addresses follow from them (`https://` plus `APP_DOMAIN`,
  `wss://` plus `LIVEKIT_DOMAIN`) and are read at run time, so there is nothing
  more to set and no rebuild when a domain changes.
- The `SMTP_*` values from your mail provider. Prefer port 587 with STARTTLS
  (`SMTP_SECURE=starttls`): some hosting providers block outbound port 465. The
  `SMTP_FROM` address must be on a domain your provider has verified, or mail is
  rejected or lands in spam.
- `INSTANCE_ADMINS` to the address you will sign in with, plus anyone else who
  runs the install, comma-separated. The check refuses the example's address and
  any address on a reserved domain such as `.local`, which no mail reaches.
- Leave `LIVEKIT_IMAGE` at the version the example ships unless you have tested
  another; never use `latest`.

Every variable is described in the table below.

Every setting, its default and when it applies, is in the [Configuration reference](CONFIGURATION.md).

## Start

Run the environment check first. It reads what Compose itself resolved from
`.env.production`, so there is no second parser to disagree with Compose, and it
runs on a stock Node image with no network, so the resolved secrets go nowhere.
This is the command `make deploy` runs:

```bash
cd /opt/huddlecafe
COMMIT=$(git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml config --format json \
  | docker run --rm -i --network none -v "$PWD:$PWD:ro" node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 node "$PWD/scripts/check-production-env.mjs" \
    --raw-env "$PWD/.env.production"
```

It prints `Production environment check passed.` or lists every variable it
refuses with what to put there, for example:

```
error[PROD_ENV_PLACEHOLDER]: LIVEKIT_API_SECRET still holds an example value. Nothing was built or started; the running version is unchanged.
Fix: set each one in .env.production, then run the check again:
  LIVEKIT_API_SECRET  openssl rand -hex 32
```

If `LIVEKIT_CONFIG` names a file outside `/opt/huddlecafe`, also mount its
directory read-only at the same path (`-v /etc/livekit:/etc/livekit:ro`), or the
check reports it missing.

Then build and start everything:

```bash
COMMIT=$(git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml up -d --wait
```

The first run builds the app image, which takes several minutes and downloads
the Geist fonts during the build (`next/font/google`); if a network blip fails
it, run the command again. `--wait` returns once the app's healthcheck passes
and fails if it never does. On every start the app container prints its version
and commit, refuses example credentials and an unusable `INSTANCE_ADMINS`,
`MAX_WORKSPACES_PER_ACCOUNT`, `SIGNUP_DAILY_LIMIT`, `REFUSAL_EMAIL_HOURLY_CAP` or
`EMAIL_HOURLY_BUDGET` before it touches the database, then applies the committed
database migrations, logs how many instance admins it counts, who may open an
account and who may create workspaces, and starts the server.

See what is running:

```bash
docker compose --env-file .env.production -f docker-compose.production.yml ps
docker compose --env-file .env.production -f docker-compose.production.yml logs --tail=100 app livekit caddy
```

## Back up

On an install made by hand, use the script below.

The database and the pictures have to be copied at the same moment. While the
app runs, someone can replace a profile picture or delete a chat image between
the two copies, and the app removes the old file, so the archive's database
would name a picture the archive does not hold. The backup below therefore
stops the app, copies the database with SQLite's backup (which also takes the
rows still in the `-wal` file), packs it with the uploads and the push keys in
one container, and starts the app again. People see the app drop for the few
seconds this takes and reconnect on their own, so schedule it for a quiet hour.

Save the block as a script outside the install directory, say
`/usr/local/sbin/huddlecafe-backup`, and keep the archives outside it too
(`BACKUP_DIR`, `/var/backups/huddlecafe` unless you set it): `make deploy`
empties the install directory of everything it does not ship. If the app will
not stop, the script copies nothing. If the copy fails, it removes the partial
archive, starts the app again and exits non-zero, so cron or a systemd timer
reports the failure. It reads the deployed commit from `REVISION`, or from Git
in an install made with a clone.

An archive holds everything needed to act as any member: the database with its
live sign-in sessions, and the push keys. The script therefore makes the backup
directory and every archive readable by the user who runs it and no one else,
and the copies you keep off the server deserve the same care.

```bash
#!/bin/sh
umask 077
cd /opt/huddlecafe || exit 1
backups=${BACKUP_DIR:-/var/backups/huddlecafe}
mkdir -p "$backups" && chmod 700 "$backups" || exit 1
archive=$backups/huddlecafe-$(date +%Y%m%d-%H%M%S).tar.gz
docker compose --env-file .env.production -f docker-compose.production.yml stop app || exit 1
COMMIT=$(cat REVISION 2>/dev/null || git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml run --rm --no-deps -T app sh -c '
  set -eu
  cd /app/data
  trap "rm -f /app/data/backup.db" EXIT
  node -e "require(\"better-sqlite3\")(\"huddlecafe.db\", { fileMustExist: true }).backup(\"backup.db\").then(() => console.error(\"backup.db written\"))"
  tar -czf - backup.db $(ls -d uploads vapid.json 2>/dev/null)
' > "$archive"
status=$?
if [ "$status" -ne 0 ]; then
  rm -f "$archive"
  echo "backup failed (exit $status); removed $archive" >&2
fi
docker compose --env-file .env.production -f docker-compose.production.yml start app || status=1
exit "$status"
```

Copy each archive off the server and decide how long to keep them. A provider
snapshot of the whole server is a good second layer, not a replacement: it
lives with the server. Before real data is stored, restore one archive on a
scratch install to prove the backup works.

## Restore

On an install made by hand, use the script below with an archive from the
[Back up](#back-up) script; an archive from `huddlecafe backup` is restored with
[`huddlecafe restore`](OPERATIONS.md#restore-with-the-huddlecafe-command).

Restoring replaces everything written since the archive was taken, but it
deletes nothing on the way. The script below unpacks the archive into a staging
directory on the volume and checks that its `backup.db` opens, passes SQLite's
`integrity_check` and holds the `users` table. Only then does it move the current
database, uploads and (when the archive has its own) push keys into a
`pre-restore-<time>` directory beside them, and the archive's files into their
place. A truncated archive or a damaged database stops it before anything is
moved, and the last command starts the app again on the data it had. The volume
needs room for one more copy of the data while it runs.

```bash
cd /opt/huddlecafe
docker compose --env-file .env.production -f docker-compose.production.yml stop app
COMMIT=$(git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml run --rm --no-deps -T app sh -c '
  set -eu
  cd /app/data
  trap "rm -rf /app/data/restore-staging" EXIT
  rm -rf restore-staging && mkdir restore-staging
  tar -xzf - -C restore-staging
  node -e "
    const db = require(\"better-sqlite3\")(\"restore-staging/backup.db\", { readonly: true, fileMustExist: true });
    const result = db.pragma(\"integrity_check\", { simple: true });
    if (result !== \"ok\") { console.error(\"backup.db fails integrity_check: \" + result); process.exit(1); }
    db.prepare(\"SELECT count(*) FROM users\").get();
    db.close();
  "
  aside=pre-restore-$(date +%Y%m%d-%H%M%S)
  mkdir "$aside"
  for name in huddlecafe.db huddlecafe.db-wal huddlecafe.db-shm uploads; do
    if [ -e "$name" ]; then mv "$name" "$aside/"; fi
  done
  if [ -e restore-staging/vapid.json ]; then
    if [ -e vapid.json ]; then mv vapid.json "$aside/"; fi
    mv restore-staging/vapid.json vapid.json
  fi
  if [ -e restore-staging/uploads ]; then mv restore-staging/uploads uploads; fi
  mv restore-staging/backup.db huddlecafe.db
  echo "Restored. The files it replaced are in /app/data/$aside"
' < /var/backups/huddlecafe/huddlecafe-<stamp>.tar.gz
COMMIT=$(git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml up -d --wait
```

The restore prints the name of the `pre-restore-<time>` directory. To undo it,
stop the app, put those files back and start again. This deletes the restored
database and uploads, which the archive still holds:

```bash
docker compose --env-file .env.production -f docker-compose.production.yml stop app
COMMIT=$(git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml run --rm --no-deps -T app sh -c '
  set -eu
  cd /app/data
  test -d pre-restore-<time>
  rm -rf huddlecafe.db huddlecafe.db-wal huddlecafe.db-shm uploads
  mv pre-restore-<time>/* .
  rmdir pre-restore-<time>
'
COMMIT=$(git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml up -d --wait
```

Once the restored install is known good, delete the directory:
`docker compose --env-file .env.production -f docker-compose.production.yml exec app rm -rf /app/data/pre-restore-<time>`.

The restore keeps the current `vapid.json` when the archive has none, and
replaces it when the archive has its own. Notification subscriptions end only
when the push key pair in use after the restore differs from the one the
restored subscriptions were made with, for example an archive without
`vapid.json` restored onto an install whose pair was made after the archive was
taken; each browser then has to turn notifications on again. An install that
sets `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` in `.env.production` never has
the file and is not affected. After a restore, ask people to reload open tabs,
so no browser keeps state from after the backup.

## Upgrade checklist

For an install made by hand that upgrades to 0.2.0 from an earlier release. An install made
with the installer starts at 0.2.0 and needs none of this.

The public URLs are now read at run time and derived from the domains. When
upgrading an install that sets `NEXT_PUBLIC_APP_URL` or `NEXT_PUBLIC_LIVEKIT_URL`
in `.env.production`, delete both lines. The environment check prints
`notice[PUBLIC_URL_IGNORED]` for each one left, and refuses with
`error[PROD_ENV_LEGACY_URL]` when it names another address (host, scheme or
port; for `NEXT_PUBLIC_LIVEKIT_URL`, `https://` counts as `wss://` and `http://` as
`ws://`, as the LiveKit client treats them), because the app now uses `https://`
plus `APP_DOMAIN` and `wss://` plus `LIVEKIT_DOMAIN` on the default port: set the
domain to the host people really use, or make that address reach the install, then
delete the line.

The shared site password has been removed. Before upgrading an existing install:

1. [Back up](#back-up) the database, uploads and push keys together, and keep
   the previous image tag and `.env.production` with that backup.
2. Set `INSTANCE_ADMINS` to reachable sign-in addresses. The environment check
   and container start refuse an empty, example or invalid admin list.
3. Remove `GATE_PASSWORD` from `.env.production`. For one compatibility release,
   a leftover value is ignored and prints `notice[GATE_PASSWORD_IGNORED]`; it
   does not block startup, including when it contains an old example value.
4. Review workspace **Settings → Access** and the install-wide sign-up rules.
   Migrations 0029–0033 retire the Public option and convert existing Public
   workspaces to invite only. IDs, slugs, invite links, memberships, roles,
   tenancy, rooms, chat, uploads and limits are preserved. Account sign-up
   policy is separate and is not opened by this conversion. Each current owner
   sees their own dismissible conversion notice; instance admins see a separate
   personal setup notice. Back up before applying these forward migrations.
5. Deploy, open a fresh browser session, request a magic link as a configured
   admin and open **Instance settings**. Check the admins, sign-up policy and
   who may create workspaces before inviting anyone. Invite-only remains the
   default; the removed password is not replaced by automatic open sign-up.
6. Verify a workspace invite and the sign-in link opened in another browser.
   Old `/gate?next=…` bookmarks redirect to sign-in with a safe local return
   destination. Reload tabs left open across the upgrade.

The password removal itself adds no schema migration; this release also includes migration
0028 for [operator API recovery](ADMIN_API.md#private-operator-api-operations). Rollback to a release that needs
`GATE_PASSWORD` requires its previous configuration and image; restore the
matching backup when rolling back across schema or data changes. Do not run
down migrations. See [Roll back an upgrade](RECOVERY.md#roll-back-an-upgrade).

## Upgrade

On an install made by hand, upgrades go from one release tag to the next. Read the release notes first: each
release says which versions it upgrades from, what configuration changed, how
long the app is down, and whether the previous image still runs on the new
database schema.

```bash
cd /opt/huddlecafe
git rev-parse HEAD                      # write this down: it is the commit to roll back to
git fetch --depth 1 origin tag <new-tag>
git checkout <new-tag>
```

Add any new variables the release notes name to `.env.production` (upgrading to a
release with instance admins: set `INSTANCE_ADMINS` first, or the app will not
start), then run the
same environment check and start command as the first time
([Start](#start)):

```bash
COMMIT=$(git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml config --format json \
  | docker run --rm -i --network none -v "$PWD:$PWD:ro" node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 node "$PWD/scripts/check-production-env.mjs" \
    --raw-env "$PWD/.env.production"
COMMIT=$(git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml up -d --wait
```

The new commit builds a new image while the old one keeps running; the switch
happens when the new container starts. If the release has database migrations,
the app copies the database before migrating (see
[Migrations and rollback](RECOVERY.md#migrations-and-rollback)); take your own
[backup](#back-up) before the upgrade as well. If `up -d --wait` fails, read the
app log ([Troubleshooting](OPERATIONS.md#diagnostics)), then fix forward or roll back.

Old images stay until you remove them. Keep at least the previous one:

```bash
docker image ls huddlecafe-app
docker image rm huddlecafe-app:<an older commit>
```

## The build fails

The app image builds on the server, and the build downloads its fonts. A network
blip fails it; run the start command again. A build killed without an error
message usually ran out of memory: the build needs most of 8 GB.

## Deploy from a workstation

Optional, and instead of a clone on the server, never as well
([Pick one install method](#pick-one-install-method)). `make deploy` ships the
committed `HEAD` of your local checkout, so you can deploy your own changes
without Git credentials on the server.

Set up the target once. On your workstation:

```bash
cp Makefile.local.example Makefile.local
```

Fill in `PROD_HOST` (`user@host` for SSH), `PROD_KEY` (the SSH private key on
your workstation) and `PROD_DIR` (the install directory on the server, an
absolute path without `..`; the template suggests `/opt/huddlecafe`).
`Makefile.local` is gitignored. You can also pass any of them on the command
line: `make deploy PROD_DIR=/srv/huddlecafe`. The workstation needs `ssh`,
`rsync` and `curl` besides the checkout.

Before anything else, `make deploy` checks that it can log in to `PROD_HOST`
without a prompt, and that the server has Docker with Compose and
`PROD_DIR/.env.production`. Set those up once, before the first deploy:

1. Prepare the server as in [Prepare the server](INSTALL.md#prepare-the-server), with
   `rsync` in place of Git: the deploy copies the tree with it, and the server
   needs no Git. The `PROD_HOST` user must be able to run `docker` (root, or a
   member of the `docker` group). Set up [DNS](INSTALL.md#dns) and the
   [open ports](INSTALL.md#open-ports) too: the deploy's last step asks `/api/health`
   through Caddy.
2. Connect once with `ssh -i <PROD_KEY> <PROD_HOST>` and confirm the host key
   fingerprint. The deploy runs SSH in batch mode and cannot answer that
   question.
3. Create `PROD_DIR` and send the env template into it from your checkout: the
   server has no checkout to copy it from. The directory is created as root and
   handed to the deploy user: a user other than root cannot create the
   template's `/opt/huddlecafe`, since only root can write to `/opt`, and every
   later step (the copy, the deploy's `rsync`, Docker Compose reading
   `.env.production`) runs as the deploy user.
   `<admin user>` is root or a user with `sudo` on the server (as root, leave
   out `sudo` if the server has none), `<admin key>` is that user's SSH key
   (often the same file as `PROD_KEY`), `<server>` is the host part of
   `PROD_HOST`, and `<deploy user>` is the user in `PROD_HOST`. From the
   checkout on your workstation:

   ```bash
   ssh -t -i <admin key> <admin user>@<server> sudo install -d -o <deploy user> -m 750 <PROD_DIR>
   scp -i <PROD_KEY> .env.production.example <PROD_HOST>:<PROD_DIR>/.env.production
   ssh -i <PROD_KEY> <PROD_HOST> chmod 600 <PROD_DIR>/.env.production
   ```

   `.env.production` is then owned by the deploy user and readable by no other
   user, which is what the deploy needs: Docker Compose reads it as that user.

4. Edit `<PROD_DIR>/.env.production` on the server (`make prod-ssh` opens a
   shell there as the deploy user, which keeps the file theirs) and replace
   every example value as [Configure](#configure) describes. If you point
   `LIVEKIT_CONFIG` at your own file, put that file on the server too, as the
   deploy user.

There is no need to run the environment check by hand: `make deploy` runs it
against the server's `.env.production` and stops if it refuses a value. The
deploy never copies or reads your local env files.

```bash
make deploy        # ship the committed HEAD, check the environment, build, start, and check the site
make prod-status   # container status and the deployed commit
make prod-logs     # follow app, LiveKit, and Caddy logs
make prod-instance # who may sign up and create workspaces, and the instance admins counted
make prod-signup-policy POLICY=open             # or POLICY=invite_only
make prod-workspace-creation CREATION=everyone  # or CREATION=admins
make prod-top      # load average, top CPU processes, memory, uptime, and disk usage
make prod-ssh      # shell on the server
```

`make deploy` (`scripts/deploy.sh`) exports the committed tree with
`git archive HEAD`, so uncommitted edits and untracked files are never shipped.
It copies the tree with `rsync --delete`, keeping the server's `.env*` files,
the live database, `REVISION`, any `*.local.yaml`, the LiveKit config
`LIVEKIT_CONFIG` names and the `maintenance/` directory Caddy reads for the
[maintenance page](OPERATIONS.md#maintenance-page). It then runs the environment check against the server's
own `.env.production` and stops there if the check refuses, builds the image
tagged with the commit, creates `maintenance/` if it is missing, starts the stack with `up -d --wait`, waits until
`/api/health` reports the new commit, and only then writes the commit to
`REVISION`. If the copy, the environment check or the build fails, the previous
version keeps running and `REVISION` still names it; when the build fails the
script prints its last 40 lines. A failure after that is different: `up -d
--wait` has already replaced the containers, so what runs is no longer the
previous version, even though `REVISION` still names it, and the script does not
roll back. Run `make prod-status` to see whether the app is up and healthy,
read `make prod-logs`, then fix forward with another `make deploy` or
follow [Roll back an upgrade](RECOVERY.md#roll-back-an-upgrade).

The deploy narrates itself: it prints every command before running it, times
each of its seven steps, shows the rsync transfer summary, streams the remote
build to your terminal, and announces every health-check attempt.
`VERBOSE=1 make deploy` adds a shell trace and an itemised rsync listing.

To upgrade, check out the new release tag locally and run `make deploy`. To roll
back, `make prod-ssh` and follow [Roll back an upgrade](RECOVERY.md#roll-back-an-upgrade);
`docker image ls huddlecafe-app` lists the commits the server has built.
