# Run Huddle Cafe

Keeping an install running: what it stores, backups, restores, updates, settings, mail and
what to check when something fails. Run every command as root on the server, and the
Docker Compose ones from the install directory (`/opt/huddlecafe` by default). To undo a
restore, move servers or recover from a command that stopped part-way, see
[Recover](RECOVERY.md).

## What is stored where

Everything the app keeps is on the `app_data` Docker volume, mounted at
`/app/data`:

- `huddlecafe.db`, the SQLite database, with its `-wal` and `-shm` files while
  the app runs (it uses WAL mode);
- `uploads/`, the images posted in chat and, in `uploads/avatars/`, the
  profile pictures;
- `vapid.json`, the push notification key pair;
- `huddlecafe.db.pre-<migration>`, the copies taken before migrations (see
  [Migrations and rollback](RECOVERY.md#migrations-and-rollback));
- during `huddlecafe update`, `backup-stage-update-<time>/`, the copy of the
  data a rollback restores (removed once the update finishes), and after a
  failed update `failed-<time>.db` (with its `-wal` and `-shm` files), the new
  release's database; the newest two of these and of the pre-migration copies
  are kept.

In the install directory, an update keeps the release files it replaced in
`pre-update-<time>/` until it finishes, and `--replace-local-edits` leaves a
`.local-<time>` copy beside each edited file it replaced.
`.env.production.last-good` is the settings the install last started healthy
with.

Caddy keeps its certificates on `caddy_data`. It can obtain new certificates if
they are lost, but operator-managed files in `/data/sites-enabled/` cannot be
regenerated: `huddlecafe backup` puts them in its archive (on an install made by hand, back
them up as described below). Redis keeps nothing on disk.

While a backup runs, the data volume also holds its copy, `backup-stage-<time>/` (removed when
it ends), and `removals-pending.txt`, the uploads the app was asked to delete meanwhile; it
deletes them once the backup ends. After a restore, what it replaced is kept as
`pre-restore-<time>` on the volumes and in the install directory, for
[Undo a restore](RECOVERY.md#undo-a-restore).

The rest of the install directory (`/opt/huddlecafe` by default): `.env.production` (the
settings, readable by root only; [Configuration reference](CONFIGURATION.md)), the release's
files (`VERSION`, `release.json`, `docker-compose.production.yml`, `Caddyfile`,
`livekit.production.yaml`) and your own `docker-compose.override.yml` if you add one,
`backups/` (the archives, unless `BACKUP_DIR` names another directory), and `logs/`, one run
log per command (the newest 30 of each are kept). After an `--env-check` the app did not come up
with, the edited file is kept as `.env.production.failed-<time>`.

On the host, outside the install:

- `/usr/local/bin/huddlecafe`, the command;
- `/etc/huddlecafe/`, readable by root only:
  - `install.conf`, this server's own settings (the install directory, the public IP,
    `BACKUP_DIR`, `BACKUP_AT`, `BACKUP_COPY_TO`); a restore keeps it;
  - `release/`, the release the installer downloaded and checked;
  - `install-answers.json`, the installer's answers (never a password), offered again if you
    run it a second time;
  - `journal`, while a command that changes the install is part-way (an earlier one that
    stopped leaves it: [A command stopped part-way](RECOVERY.md#a-command-stopped-part-way-exit-11));
  - `ops/`, each operation's plan and result while it runs, and `.lock`, which keeps
    operations one at a time;
  - `backup-schedule` and `backup-last.json`, the nightly backup's applied time and how its
    last run ended (what `huddlecafe status` reports);
  - `login-link`, a sign-in link written with `login-link --to-file`; delete it after use;
- `/etc/systemd/system/huddlecafe-backup.timer` and `.service`, the nightly backup;
- Docker's `daemon.json` and `/etc/sysctl.d/90-livekit.conf`, as the installer set them
  ([Prepare the server](INSTALL.md#prepare-the-server)).

## Back up with the huddlecafe command

On an install made with the installer, one command backs up the database, the uploads, the
push keys, the settings (`.env.production`, `install.conf`, the Compose, Caddy and LiveKit
files) and the Caddy sites into one archive, while the app keeps running:

```bash
sudo huddlecafe backup                                    # into BACKUP_DIR (/opt/huddlecafe/backups)
sudo huddlecafe backup --dest /var/backups/huddlecafe --keep 14
sudo huddlecafe backup --copy-to backup@vault.example.com:/srv/huddlecafe
```

It copies the database with SQLite's online backup and hard-links the uploads before and after
that copy, so a picture the copied database names is in the archive even if it was deleted
meanwhile; while a backup runs, the app holds any deletion of an uploaded file until it ends.
Before the database copy, it refuses when the data volume cannot hold that copy or the backup
directory has less free space than about twice the data plus 256 MB, and writes nothing
(`HC_BACKUP_NO_SPACE`); an update checks the same before it stops anything. Archives are readable by root only;
the newest seven (`--keep`) are kept and older ones removed, while files you put there yourself
are left alone. `--copy-to` (or `BACKUP_COPY_TO` in `/etc/huddlecafe/install.conf`) copies the
new archive with `scp`, checking the other server's host key in `/root/.ssh/known_hosts`; when
only the copy fails, the local archive is kept and the command exits 12. An archive holds every
secret of the install, so keep the other server as private as this one.

**The nightly backup.** The install (one still waiting for DNS or its certificate too), a restore
and an update set up a systemd timer that runs
`huddlecafe backup` every day at `BACKUP_AT` in `/etc/huddlecafe/install.conf` (`03:30`, the
server's local time, within 15 minutes of it), with the same `BACKUP_DIR`, `--keep` default and
`BACKUP_COPY_TO`. A day the server was off is caught up when it starts. `sudo huddlecafe status`
shows the last nightly run and warns when it failed (saying so when a backup made since then
succeeded), when only its copy failed, when nothing has
succeeded (or run) for more than 26 hours, when the server has no nightly backup set up, or when
`BACKUP_AT` was edited but not applied. A `BACKUP_AT` already in `install.conf` before the install
is kept.

- To change the time, edit `BACKUP_AT` and run `sudo huddlecafe backup --schedule`.
- To stop the nightly backup, set `BACKUP_AT=off` and run `sudo huddlecafe backup --schedule`.
  A unit you masked yourself (`systemctl mask`) is never written over; with `BACKUP_AT=off` it
  counts as off.
- A nightly run that starts while an update or a restore holds the lock waits up to 10 minutes,
  then stops without changing anything (`HC_LOCK_TIMEOUT`) and shows as failed in `status`. That
  is a normal skip: the update itself writes an archive first, and the next night runs again.

A `LIVEKIT_CONFIG` file outside the install directory is not in the archive: the command warns,
and you back that file up yourself. These archives are restored with
[`huddlecafe restore`](#restore-with-the-huddlecafe-command); the [Restore](MANUAL-INSTALL.md#restore) script below
reads the manual script's archives.

### When a backup fails

The command, and `sudo huddlecafe status` for a nightly run, name the failure's code, and each
code has an entry in [docs/TROUBLESHOOTING.md](TROUBLESHOOTING.md): most often
[HC_BACKUP_NO_SPACE](TROUBLESHOOTING.md#hc_backup_no_space) (the disk is too full),
[HC_COPY_FAILED](TROUBLESHOOTING.md#hc_copy_failed) (only the off-server copy failed; the local
archive is kept) or [HC_LOCK_TIMEOUT](TROUBLESHOOTING.md#hc_lock_timeout) (an update or restore
was running). The run log, in `logs/` in the install directory, has the detail. Fix the cause,
then run `sudo huddlecafe backup` for an archive now; the nightly backup tries again the next
night on its own.

## Operator site backups

Additional operator-managed HTTPS sites can live in `/data/sites-enabled/*.caddy`
inside the Caddy container. That directory belongs to the existing `caddy_data`
volume, so site configuration survives workstation releases. The default glob
may be empty. Keep these files private, preserve the public operator-API refusal,
and validate the complete Caddyfile before reloading Caddy. A normal app install
does not need any additional site files.


If you use the optional `/data/sites-enabled/*.caddy` import, save that directory
whenever you change a site. The manual script's archive above does not include `caddy_data`
(an archive from `huddlecafe backup` holds the sites).
Keep site archives outside the install directory and copy them off the server
alongside the app archives. They can contain authentication hashes or upstream
credentials, so keep the directory private and each archive readable only by
its owner:

```bash
umask 077
mkdir -p /var/backups/huddlecafe && chmod 700 /var/backups/huddlecafe
docker compose --env-file .env.production -f docker-compose.production.yml exec -T caddy tar -C /data -czf - sites-enabled > /var/backups/huddlecafe/caddy-sites-$(date +%Y%m%d-%H%M%S).tar.gz
```

On a replacement install, restore the site archive before loading the complete
configuration. Use an archive from your own backup and first confirm any named
upstreams and credentials are still valid. This restores site files; it does
not restore the app database or the certificates. Run from the install directory:

```bash
docker compose --env-file .env.production -f docker-compose.production.yml exec -T caddy tar -C /data -xzf - < /var/backups/huddlecafe/caddy-sites-<stamp>.tar.gz
docker compose --env-file .env.production -f docker-compose.production.yml exec -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose --env-file .env.production -f docker-compose.production.yml exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

## Restore with the huddlecafe command

On an install made with the installer, one command puts the install back as a
`huddlecafe backup` archive holds it, the release it ran included:

```bash
sudo huddlecafe restore /opt/huddlecafe/backups/huddlecafe-20261120T033000Z.tar.gz
```

Before it stops anything, it unpacks the archive into a private directory,
refusing anything a backup never holds (a path outside the archive, a link, a
device), checks every file against the archive's checksums and the database
with SQLite's `integrity_check`, and pulls the archive's images. It also checks
the archive's Compose, Caddy and LiveKit files against that release's own: on a
terminal it shows any difference and asks; with `--yes`, or without a
terminal, it refuses unless you pass `--trust-archive-config`. The same goes for the images the archive's
`VERSION` names, which must be the ones that release's `release.json` lists,
for a setting that mounts a host path outside the install, and for the
archive's Caddy sites and custom `LIVEKIT_CONFIG` file, which no release can
vouch for (on a terminal they are shown in full). Settings that
would run a container privileged, on the host's network, or with a host path
hidden in a named volume are always refused, and the install always keeps its
own `huddlecafe` CLI image. Then it shows what it will do and asks, defaulting
to no.

It replaces the data, the Caddy sites and the settings, but keeps this server's
`/etc/huddlecafe/install.conf`. What it replaces is kept as
`pre-restore-<time>`, in the install directory and on the volumes. Before the
app starts, everyone is signed out, unused sign-in links stop working and queued
sign-in mail is dropped: anyone signed in at the time of the backup would
otherwise be signed in again. Accounts deactivated after the backup are active
again until you deactivate them again. If any step fails, the install is put
back as it was and the command exits 10; if putting it back fails too, it exits
11 and names the `restore --undo` command to run
([docs/TROUBLESHOOTING.md](TROUBLESHOOTING.md)).

The restore counts as done once the app answers its health check. It does not
test calls, mail or HTTPS: check those as in
[Verify before inviting users](INSTALL.md#verify-before-inviting-users). An archived `LIVEKIT_CONFIG` file
is put back only when its path is a YAML file inside the install directory;
otherwise the preview says so, and LiveKit uses whatever file this server has at
that path.


An archive from a newer Huddle Cafe than the install runs is refused: update
first. For an archive of an install built from source, whose app image is not
in a registry, pass `--image <ref>` with an app image the server has.

## Update with the huddlecafe command

On an install made with the installer, one command moves it to the latest
release (or `--to vX.Y.Z`), checks the new release on this server before anyone
reaches it, and puts the old one back when it does not pass:

```bash
sudo huddlecafe update
```

Before it changes anything, it downloads the release's files and checks each
against its `SHA256SUMS`, and refuses:

- a release older than the install (restore an archive taken on it instead);
- a jump the release does not support: each release updates from the minor
  releases its `upgrade_from` lists, and the message names the release to
  update through first;
- release files edited on this server (`Caddyfile`, the Compose file, the
  LiveKit config). Put such changes in `docker-compose.override.yml`, your own
  `LIVEKIT_CONFIG` or a Caddy site in `/data/sites-enabled/`, or pass
  `--replace-local-edits`, which keeps a `.local-<time>` copy;
- image lines in `/etc/huddlecafe/install.conf`, or an `image:` in
  `docker-compose.override.yml`, which an update could not change;
- too little space for the backup it takes.

A release that needs a newer `huddlecafe` command (its `min_shim`) brings its
own: the update downloads it and checks it against the release's `SHA256SUMS`
with the other files. Once every other check has passed, it asks (`--yes`
accepts), installs it in place of the running one, and checks the same release
again with it before asking to start. The new command stays even if you then
answer no.

It also pulls the new images and runs the deploy check on the new settings.
Then it shows what will happen, how long people see the updating page, and
whether live calls drop, and asks (default no; `--yes` for unattended runs).

During the update, people see "Huddle Cafe is updating"; the call server
keeps answering unless the release changes it or Redis (the preview says when
live calls drop). The app stops, its data is copied (the copy stays in the data
volume for a rollback, and is packed as `huddlecafe-<time>-pre-<old tag>.tar.gz`
in the backup directory; the newest two are kept; it is not copied to `BACKUP_COPY_TO`, so for an
off-server copy of that moment run `sudo huddlecafe backup` just before the update), the new release files take
the old ones' place, and the new release starts where only the command can
reach it. It must answer healthy, from the new release, through Caddy with the
updating page's bypass, while everyone else still gets the updating page, and
LiveKit must answer an authenticated request. Then `VERSION` records the new
release, the app restarts normally and the page comes down: "Running vX.Y.Z."

If a check fails, the data copy, the old files and the old images go back, the
new release's database is kept as `failed-<time>.db` in the data volume, and the
command exits 10 naming the backup it restored. Only what the copy holds is put
back; other files in the data volume are left alone. The new release sends no
mail while it is checked, so queued mail goes out once, from the old one. A failure after
`VERSION` was written is reported (exit 6), not undone: the updating page stays
up until `sudo huddlecafe update`, run again, finishes it, and the pre-update
archive is there for a [restore](#restore-with-the-huddlecafe-command). If an update stops part-way
(the server restarts), the next `sudo huddlecafe update` puts the old release
back (run it once more to update), or finishes the update when it had already
committed.

## Rotate secrets

On an install made with the installer, apply each edit to `.env.production` with
`sudo huddlecafe status --env-check`: it checks the file, restarts what reads the changed
settings, and puts the earlier ones back if the app does not come up. On an install made by
hand, run the environment check and start with the usual command
([Start](MANUAL-INSTALL.md#start)); `up -d --wait` recreates the containers whose settings changed.

- **The LiveKit key and secret.** Set new `LIVEKIT_API_KEY` and
  `LIVEKIT_API_SECRET` together. Both the app and LiveKit restart, so calls in
  progress drop and people rejoin.
- **The SMTP password.** Create the new credential at your mail provider, set
  `SMTP_PASSWORD` (and `SMTP_USER` if it changed), start, send yourself a magic
  link, then revoke the old credential.
- **The push keys.** Do not rotate them casually. Every browser's subscription is
  bound to the public key, so a new pair silently ends all of them until each
  browser loads Huddle Cafe again. The generated pair lives in `vapid.json`;
  never delete or replace that file unless you mean to end every subscription.
  To manage the pair yourself, set both `VAPID_PUBLIC_KEY` and
  `VAPID_PRIVATE_KEY` from `make vapid-keys`; they override the file.

## Room extras: turn off and recover

`ROOM_EXTENSIONS_ENABLED=false` turns room extras off without deleting anyone's
selections or stopwatch state. Set it in `.env.production`, then run
`sudo huddlecafe status --env-check` (on an install made by hand, start with the usual command,
[Start](MANUAL-INSTALL.md#start)); the next successful read in each browser removes decorations
and controls. If an extension affects call controls, turn extras off at once and
investigate before turning them back on.

For one affected browser, open the room URL with `?room-extras=off`. It skips
live modules and executable previews but keeps room settings available for
removing the extension. Do not delete SQLite rows as a first recovery step.

After a release that changes room extras, check during the first hour with two
independent members: save a pet in a personal room, confirm the other viewer
sees it after a poll, pet it, run, pause and reload the stopwatch, and verify
mute, camera, leave and chat still work. Check desktop chat and screen sharing,
keyboard focus and reduced motion. Confirm phones and tablets show neither room
extras nor the extension chooser, including landscape and desktop-mode iPad
browsers. Check the flag-off path and the safe URL. Watch the sanitized
`[room-extensions]` log lines: a diagnostic ID identifies read, save and command
failures without recording drafts or configuration.

See [Room extras](ROOM_EXTENSIONS.md) for permissions, unknown-outcome
recovery and the maintainer contract.

## Instance settings

Instance admins run the install: the addresses in `INSTANCE_ADMINS`, plus any
account another admin has made one. Sign in as one and open **Instance
settings** from the account menu (or the foot of Your settings, or the "You are
not in a workspace yet" screen), at `https://office.example.com/admin`. Anyone
else gets a 404 there. The page has four sections:

- **Calls from your network** (`/admin#calls`): **Test my connection** checks,
  from this browser, the call service and media over UDP 7882 and TCP 7881, in
  at most 45 seconds and without the camera or microphone. It says whether calls
  will work from here and names the port to open when one is blocked; see
  [Verify before inviting users](INSTALL.md#verify-before-inviting-users), step 4. It is off while you are
  in a call, runs at most six times a minute per admin, and keeps the last result
  in that browser. The every-minute call check under **Accounts** also closes a
  test room older than two minutes, or one whose admin is no longer an instance
  admin.
- **Sign-up access**, who may open an account: **Invite only**, the default on
  every production install, opens an account only through a workspace's invite link or
  emailed invite; **Listed domains** also lets addresses at the domains you list
  open one (each domain matches exactly, so list subdomains on their own; a
  valid invite still works for anyone); **Open** lets anyone who can ask for a
  sign-in link open one, after a confirmation. Allowed addresses always may,
  whatever the policy, even at a blocked domain; other addresses at a blocked
  domain cannot, invite or not. Allowed addresses still face the daily sign-up
  limits. The page says in one sentence what the choice allows. An existing account always signs
  in, whatever the setting; instance admins always may. A refused address gets
  an email saying why (sign-up limited, invite no longer valid, the workspace
  full, today's sign-ups used up, the account deactivated), naming the contact
  you set (an address or a web page) and, when today's sign-ups are full, your
  waiting list; the sign-in page says "Check your email" either way, so it never
  tells whether an address has an account. `SIGNUP_DAILY_LIMIT` caps new
  accounts a day, and each refusal logs `signup_refused reason=… email_domain=…`,
  never the address. The page counts refusals of the last 24 hours by reason, in
  memory: a restart starts again from zero.
- **Workspace creation:** everyone, or instance admins only. A new install
  starts with admins only; an install whose database already had accounts when
  it reached that release keeps everyone.
- **Accounts:** search by email, show all, the deactivated or the admins, 50 a
  page. **Deactivate** signs the account out everywhere, stops its
  notifications and disconnects its calls; its data stays, and **Reactivate**
  lets it back in. A server-side check runs at startup and every minute to
  remove deactivated accounts that reconnect with an earlier call token, even
  with every browser closed or after workspace membership is removed. It checks
  live office calls against current access; global deactivation still applies
  if the personal office was deleted. Offices absent from LiveKit’s live-room list are not polled.
  Database or LiveKit failures are logged and the
  next check retries. **Make admin** and **Remove admin** grant and
  take back admin rights stored in the database. Nobody can deactivate their own
  account, an `INSTANCE_ADMINS` address can be neither deactivated nor have its
  admin status changed here (edit the variable and restart), and with
  `INSTANCE_ADMINS` empty (development only) the last admin stays one.

Every change on the page, refused or not, writes one JSON line to the app log
with `"service":"instance_admin"`, the admin's account id, the action, its
target, the values before and after (`from` and `to`), and the outcome. For the
sign-up rules, `from` and `to` hold the policy, the allowed and blocked domains
(the first few thousand characters of each list), how many entries each list
has, and whether a contact and a waiting list are set; never an address, so the
allowed addresses and the contact are counted, not copied. A refusal's outcome
names its code:

| Code | Meaning |
| --- | --- |
| `NOT_INSTANCE_ADMIN` | The caller is not a signed-in instance admin. |
| `INVALID_INPUT` | A field did not pass; the page marks which. |
| `ACCOUNT_NOT_FOUND` | The account no longer exists. |
| `SELF_PROTECTED` | An admin tried to deactivate their own account. |
| `ADMIN_PROTECTED` | The account's address is in `INSTANCE_ADMINS`. |
| `LAST_ADMIN` | With `INSTANCE_ADMINS` empty, this is the last admin. |
| `STALE_SETTINGS` | The settings changed after the page was opened (another admin, another tab or a make target); reload and make the change again. |

The page is the normal way to change these settings. From a shell, the make
targets still show them and set the two simplest:

```bash
make prod-instance                              # from your workstation, over SSH
make prod-signup-policy POLICY=open             # or POLICY=invite_only
make prod-workspace-creation CREATION=everyone  # or CREATION=admins
# or on the server itself:
docker compose --env-file .env.production -f docker-compose.production.yml exec app node scripts/instance-settings.mjs --signup-policy open
```

An invite opens an account only while its code is the workspace's current one,
the workspace is neither suspended nor closed and has a free seat, and the
workspace is under its own sign-up cap when it has one; a code replaced after the
link was asked for no longer counts.

If the settings ever go missing from the database, the app recreates them at
start with invite only and admins only, logs `error[INSTANCE_SETTINGS_RECREATED]`, and `/api/health`
answers `"status":"degraded"`. If they go missing while the app runs, it answers
`"status":"degraded"`, logs `INSTANCE_SETTINGS_MISSING` once, and
treats the install as closed; the next start recreates them closed, as above.
Either way, saving them on the page (which says they were recreated) or with the
make targets above saves them again and clears it. A save on the page shows at
once; one from the make targets shows on pages within 10 seconds. Opening an
account and creating a workspace follow either at once.

## Logs and status

On an install made with the installer, the command shows both:

```bash
sudo huddlecafe status          # version, containers, DNS, certificates, backups
sudo huddlecafe logs app        # the last 100 lines (--follow to keep reading; livekit, caddy, redis)
```

The Compose commands below work from the install directory. The installer names the Compose
project `huddlecafe`, which is also what Compose derives from the default `/opt/huddlecafe`; with
another `--dir`, add `-p huddlecafe` after the words docker compose in each, or they find nothing.

```bash
docker compose --env-file .env.production -f docker-compose.production.yml ps
docker compose --env-file .env.production -f docker-compose.production.yml logs --tail=100 app livekit caddy
```

`/api/health` answers `"status":"degraded"` when the instance settings had to be
recreated or have gone missing, without saying which, since anyone can ask. To
see the reason (one JSON line; it opens the database read-only, and adds
`"candidate":true` when the container runs with `HUDDLECAFE_CANDIDATE=1`):

```bash
docker compose --env-file .env.production -f docker-compose.production.yml exec app node scripts/health-detail.mjs
```

## From your workstation

The `make prod-*` targets run the `huddlecafe` command on the server over SSH, so you can
check and update an install from a checkout of this repository without opening a shell
there. Set up the target once:

```bash
cp Makefile.local.example Makefile.local
```

Fill in `PROD_HOST` (`user@host` for SSH) and `PROD_KEY` (the SSH private key on your
workstation). `Makefile.local` is gitignored; any value can also be given on the command
line (`make prod-status PROD_HOST=root@your-server`). The targets run the command as root:
directly when `PROD_HOST` logs in as root, else through `sudo`, which may ask for a password.

```bash
make prod-status                     # sudo huddlecafe status
make prod-logs                       # sudo huddlecafe logs --follow (SERVICE=app, livekit, caddy or redis for one)
make prod-update                     # sudo huddlecafe update; TO=vX.Y.Z for a given release
make prod-backup                     # sudo huddlecafe backup
make prod-env-check                  # sudo huddlecafe status --env-check, after editing .env.production
make prod-login-link                 # sudo huddlecafe login-link; EMAIL=<admin> for another admin
make prod-instance                   # who may sign up and create workspaces (Instance settings)
make prod-signup-policy POLICY=open             # or POLICY=invite_only
make prod-workspace-creation CREATION=everyone  # or CREATION=admins
make prod-top                        # load average, top CPU processes, memory, uptime, and disk usage
make prod-ssh                        # a shell on the server
```

`make prod-update` and `make prod-env-check` ask before they change anything, as the command
does on the server. Restoring a backup stays on the server
([Restore with the huddlecafe command](#restore-with-the-huddlecafe-command)): it needs the
archive there and cannot be undone from here.

## Maintenance page

While an update runs, the app host answers `503` with `Retry-After: 30`: page
loads get a page saying Huddle Cafe is updating (it reloads by itself), and API
calls and server actions get a JSON problem (`"code":"HC_MAINTENANCE"`). The
LiveKit host keeps answering, unless the release changes LiveKit or Redis (calls then
drop for a moment). The gate is the file `maintenance/active` beside
`docker-compose.production.yml`, which Caddy reads on every request, so
`sudo rm maintenance/active` lifts it at once if an interrupted update left it behind
(Docker creates the directory, owned by root, when Caddy first starts).
A request whose `hc_probe` cookie equals the contents of `maintenance/bypass`
still reaches the app; the update writes a new value for each run and removes it
afterwards.

## Mail

Mail is how people sign in: the app sends every sign-in link by email. This section is the manual repair when it stops.

### What the install said about mail

The installer ends with a `Mail:` line: how its test email went, and a code in brackets.

| The line says | It means | What to do |
| --- | --- | --- |
| `confirmed` | The test email arrived; you said so. | Nothing. |
| `accepted (<codes>)` | Unattended: the mail server took the test email (its reply codes, such as `250`), but nobody checked the inbox. | Check that the test email arrived at the admin address, and in the spam folder. |
| `unconfirmed (skipped)` | `--skip-mail-test`: no test email was sent. | `sudo huddlecafe status --env-check` sends one. |
| `unconfirmed (not-seen)` | The mail server took it, but you said it did not arrive. | Look in the spam folder and at your provider's delivery log; the `SMTP_FROM` domain must be verified with the provider. |
| `unconfirmed (EAUTH)` or another code | You skipped past a failed test: `EAUTH` (often with `535`) is a wrong user or password, `ECONNECTION` a server that could not be reached, `ETIMEDOUT` or `timeout` no answer (often a firewall blocking the port). | Fix the `SMTP_*` lines in `.env.production` as below, then `sudo huddlecafe status --env-check`. |
| `unconfirmed (SMTP_HOST)`, `(SMTP_AUTH)`, `(SMTP_SECURE)` or `(SMTP_PORT)` | A setting the mail sender does not take: no host, a user without a password, an unknown `SMTP_SECURE`, a port that is not one. | Correct that setting ([Configuration reference](CONFIGURATION.md)), then `sudo huddlecafe status --env-check`. |

An unattended install whose test email the mail server refuses does not install at all
([HC_MAIL_TEST_FAILED](TROUBLESHOOTING.md#hc_mail_test_failed)).

### No magic link arrives

To sign in as an instance admin while mail is broken, print a single-use sign-in
link, valid 15 minutes, for the first address in `INSTANCE_ADMINS` (or another
listed one with `--email`). It works like an emailed link, so it refuses a
deactivated account and, on first use, creates an admin's account that does not
exist yet. The link goes to your terminal only:

```bash
docker compose --env-file .env.production -f docker-compose.production.yml exec app node scripts/login-link.mjs
```

A new address this install does not take gets an email saying why instead of a
link (`kind=refusal`), and the app logs `signup_refused reason=…`; see
[Instance settings](#instance-settings).

The app queues every email and hands it to your relay a moment later, so the
sign-in page answers the same whether or not the relay is up. Each delivery logs
one line, naming the kind of mail but never the address: `metric=email_sent
kind=signin` when the relay took it, `mail: send failed kind=signin attempt=…
error=…` with the error's codes when it did not (for example `ECONNECTION`, or
`EENVELOPE 451` for the relay's reply; the app tries again after 2 minutes,
then longer, up to every 30 minutes, and gives each try a minute before closing
its connection), and `mail: given up` when it stopped: at once when the relay
refuses the recipient's address for good (`EENVELOPE 550` with a status
such as `5.1.1`, an unknown address), and otherwise when the mail is too old to help (a
sign-in link after 12 of its 15 minutes, a refusal after an hour, an invite
after a day). The relay's
own errors, such as `EAUTH 535` for wrong `SMTP_USER` or `SMTP_PASSWORD`,
`550 5.7.1 Relay access denied`, a rejected `SMTP_FROM` (`5.1.8`, which
Postfix reports at the recipient step), or a 5xx to the sender address, are
retried,
so mail waits while you fix them. A bad SMTP setting logs its own code instead
(`SMTP_AUTH` for `SMTP_USER` set without `SMTP_PASSWORD`, `SMTP_SECURE` or
`SMTP_PORT` for a value the sender does not take), and an error with no code at
all logs its message with any address taken out. Mail goes out
one message at a time, sign-in links first:

```bash
docker compose --env-file .env.production -f docker-compose.production.yml logs --tail=200 app | grep "mail:"
```

Check `SMTP_HOST`, `SMTP_PORT` and `SMTP_SECURE` together (587 with `starttls`,
or 465 with `tls`), that `SMTP_USER` and `SMTP_PASSWORD` are both set, and that the
`SMTP_FROM` domain is verified with your provider. If the log is clean, the relay
accepted the message: look in the spam folder and at the provider's delivery log.

To try the settings without waiting for the app, send a test email. It goes
through the same code as the app's mail, gives up after 30 seconds, and prints
what the relay answered, by code only:

```bash
COMMIT=$(cat REVISION 2>/dev/null || git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml run --rm --no-deps --entrypoint node app scripts/mail-test.mjs --to you@example.com
```

It exits 0 when the relay accepted the message (which does not mean it arrived:
check the inbox and the spam folder), 1 when the relay refused it or the
connection failed (for example `EAUTH, 535 5.7.8, at AUTH` for a wrong password),
2 for a bad setting such as an unknown `SMTP_SECURE`, and 3 when the relay did
not answer in time (often a firewall blocking the port). `--timeout <seconds>`
(1 to 300) changes the 30-second limit, and `--json` prints the outcome as one JSON line.

On an install made with the installer, after editing the `SMTP_*` lines (or any
other) in `.env.production`, one command checks the file, restarts the app with it
and sends a test email to the first address in `INSTANCE_ADMINS` (`--email` for
another):

```bash
sudo huddlecafe status --env-check
```

It asks before it restarts the app (`--yes` for scripts). Settings the deploy check refuses change nothing. Caddy and LiveKit are
restarted too when the settings they read changed (the domains, the LiveKit
keys). If the app does not come up healthy with the new settings, the ones it last started with
(`.env.production.last-good`, kept after every successful update, restore and
`--env-check`, and after an install once HTTPS answers) are put back and it starts again with them (exit 10);
your edited file is kept as `.env.production.failed-<time>`. With no earlier
settings to put back it stops with the edited ones in place (exit 6), and if the
app does not start with the earlier ones either it exits 11
([docs/TROUBLESHOOTING.md](TROUBLESHOOTING.md#hc_env_rollback_failed)). A test email the
relay does not accept exits 5, with the relay's codes; the app keeps the new
settings. The new settings become the ones to come back to only once the app
host answers through Caddy and LiveKit answers; until then (a new domain
waiting for DNS or its certificate) the command exits 7.

## Diagnostics

### People join a room but nobody hears or sees anyone

Media is not reaching LiveKit. Open **UDP 7882** and **TCP 7881** to the
internet in every firewall in front of the server, provider and host. Check from
a browser on another network as in [Verify before inviting users](INSTALL.md#verify-before-inviting-users),
step 4 (the test under **Calls from your network** on `/admin` names the blocked
port), and read the LiveKit log for ICE failures:

```bash
docker compose --env-file .env.production -f docker-compose.production.yml logs --tail=200 livekit
```

LiveKit advertises the server's public IPv4 address (`use_external_ip` in
`livekit.production.yaml`); a server with no public IPv4 needs a TURN server,
below. If one person on a locked-down network fails while everyone else works,
see [Calls on restrictive networks (TURN)](INSTALL.md#calls-on-restrictive-networks-turn).

### The browser shows a certificate error

Caddy could not get a certificate. Almost always DNS: confirm both names resolve
to this server (`dig +short <name> A`, from outside the server), that no stray
`AAAA` record points elsewhere, and that TCP 80 and 443 are open. Then read why
Caddy failed:

```bash
docker compose --env-file .env.production -f docker-compose.production.yml logs --tail=100 caddy
```

Caddy retries on its own once DNS is right. Restarting it over and over can hit
the certificate authority's rate limits, which make you wait.

### A 502, and the app container keeps restarting

Caddy answers 502 when the app is not listening. `up -d --wait` stops with
`container huddlecafe-app-1 is unhealthy` (the name follows the install
directory), and the `ps` command in [Logs and status](#logs-and-status) shows
the app restarting. Read its log:

```bash
docker compose --env-file .env.production -f docker-compose.production.yml logs --tail=50 app
```

When the start check refused example credentials, the log says:

```
Huddle Cafe 0.1.0 (commit 3f2a…)
error[PROD_ENV_PLACEHOLDER]: LIVEKIT_API_KEY, LIVEKIT_API_SECRET still hold example credentials, which anyone can read in the public repository. The database was not opened and the app did not start.
Fix: set each one in .env.production, then recreate the app container (docker compose ... up -d --wait):
  LIVEKIT_API_KEY     echo "API$(openssl rand -hex 6)"
  LIVEKIT_API_SECRET  openssl rand -hex 32
```

Set each value it names, then run `sudo huddlecafe status --env-check` (on an install made by
hand, run the environment check and start again, [Start](MANUAL-INSTALL.md#start)). An
`error[PROD_ENV_INSTANCE_ADMINS]` or `error[PROD_ENV_LIMIT]` line names a
setting to correct the same way. The
environment check before `up` refuses the same values, so this means the check
was skipped. A failing migration also shows here, after the
`Backed up the database before migrating` line; roll back as in
[Migrations and rollback](RECOVERY.md#migrations-and-rollback). A 502 in the first minutes
of an upgrade with migrations can also be the pre-migration copy of a large
database: wait for the healthcheck.

### "Failed to find Server Action" in the app log

A browser tab left open across an upgrade still calls the previous build's
server actions, and the app logs `Failed to find Server Action` (or "The Server
Reference ID did not match the expected format" for a malformed one, which
scanners send to any new hostname). Nothing is wrong with the server; the tab
recovers when it is reloaded. Within about a minute of an upgrade (or when it is
next looked at), an open tab shows "New version available" with a **Reload now**
button; it never reloads by itself. Sign-in pages and screens under 600 px tall do
not show it, and an open chat covers it on a phone.

## Public legal and contact metadata

`TERMS_URL` and `PRIVACY_URL` form one optional pair. Both must be absolute
HTTPS URLs without credentials or control characters. Valid path, query and
fragment components are preserved. The legal line appears directly below the
sign-in button. A missing, partial or unsafe pair is hidden with a value-free
`LEGAL_METADATA_INVALID` warning; leaving both unset is silent.

`ABUSE_CONTACT` is optional public plain text beside Source code on sign-in,
invite and verification pages. Spaces, tabs and line breaks collapse to one
space. It is limited to 280 Unicode code points, escaped as text and never
turned into a link automatically. Invalid or control-only values are hidden
with `CONTACT_METADATA_INVALID`. Suspension and deactivated-owner guidance use
this valid public override, then the install's existing public `signup_contact`;
they never expose `INSTANCE_ADMINS` addresses. Required credentials and admin
configuration still stop startup when invalid.

These three variables are forwarded by production Compose and read on the
server at runtime, without `NEXT_PUBLIC_`. After editing `.env.production`,
recreate the app container with the normal Compose command; no image rebuild
is needed for these fields alone. Restarting only the process inside an old
container does not load changed Compose environment values. Warnings name the
variable, rule and this section, without printing the configured value. The
footer participates in document flow and scrolls with the form.

## Full-workspace owner summaries

Only an active signed-in person's actual join attempt using a current invite
can record a full-workspace refusal. Merely opening a page, anonymous guesses,
rotated invites, suspended workspaces, and existing members create no event.
Events are unique per requester, workspace and UTC day. The requester is told
that their name and email may appear in a summary, without claiming mail was
sent. Sending new email invites while full is refused; authorized people can
still copy or replace the invite link.

A fresh refusal through a replaced link on the same UTC day updates an
unassigned daily record's link fingerprint, preserving its first-attempt time
and original expiry. A repeat join attempt never rewrites an assigned record.

The coordinator starts with the app and runs every minute. It considers
completed UTC-day groups on its first pass at or after 00:05 UTC, rechecking
current active requesters, invitation eligibility and current owners. Workspaces
with one owner share one allowance: one logical notification per owner account
per UTC day of SMTP admission, across all their workspaces. Transport remains
at least once: retrying the same sealed notification can produce a duplicate
physical email, including on later days. Neither mailbox counts nor arrival
times are guaranteed. A retry may occupy later daily allowances and delay newer
summaries. It never appends new groups after its first attempt.

Every represented event expires seven days after its original attempt. A
notification's lifetime is the latest original expiry in its sealed manifest;
each attempt removes expired or newly unauthorized groups from the rendered
message. Unattempted groups may be reassigned after an ownership transfer; temporary
suspension or account deactivation defers them for a later eligibility check,
without resetting their original expiry.
Attempted groups never become a new logical notification for the successor.
A payload already handed to SMTP cannot be recalled.

The worker considers at most 20 owners per pass and reads at most 1001 events
per owner to detect the 1000-event ceiling. More than 1000 represented events,
or more than 128 KiB of UTF-8 text plus HTML, defers the entire aggregate with
`DIGEST_TOO_LARGE`. It does not silently truncate, split, or consume a daily
allowance or send attempt. Owner-level backoff preserves fairness without
updating an unbounded event backlog. Sustained overflow can result in no
summary; useful events can expire without email. There is no refusal-history
UI or download.

Cleanup is limited to two indexed pages of 500 physical worker-owned rows per
coordinator pass, including children. Expired events are ineligible even when
cleanup trails. An unresolved transport lease protects its parent, children and
payload through the 60-second send deadline; a future-stamped lease is treated
conservatively. The existing 2–30 minute retry backoff, sign-in priority and
socket cancellation remain. Generic notifications retain their 24-hour useful
life; refusal digests use their own original event expiries. Settled private
mail bodies are blanked. Account and workspace deletion still apply their
explicit foreign-key cascades.

Daily allowances are retained for at least eight days. The independent
`digest_meta` watermark advances on both SMTP admission and retention cleanup.
It prevents admission on a UTC day before either recorded day, including after
cleanup has removed older allowances; missing or corrupt metadata fails closed. Do not clear allowances, reset
an unknown attempt, change a sealed notification ID, or edit the clock to force
a retry. Fix configuration or storage and allow normal scheduling to resume.
Expiry uses the host’s UTC clock. A forward clock step can remove receipts or
events early; after correction, **Check results** may be unknown. Check with
recipients instead of blindly resending.
After a forward clock step, the safety floor stays at that recorded day even if
the clock is corrected backward. Summaries wait for that day rather than risking
a second logical delivery on a pruned historical day. Check the host clock when
admission stays paused; do not reset this safety record.
Restore the matching database, image and configuration together for rollback;
there are no down migrations.

Large aggregates are checked synchronously and can delay other requests while
one owner is checked. The worker yields between owners; monitor request latency
under sustained overflow as well as SQLite lock waits.

Replacing an invite link, including the rotation when a member is removed,
makes pending refusals from the previous link ineligible. Those historical
requests can therefore expire without email even after the owner makes room.
The full-workspace page never promises that an owner has been notified.

Protected logs identify the operation, code, opaque reference, UTC day, counts
and defer/retry/settled/unknown classification. Recovery is automatic except for
settled work. Unexpected failures add a correlation reference and a compact
sanitized cause/stack location; no exception message or query payload is logged.
Protected logs use opaque references and counts, never requester addresses,
invite tokens, message bodies, handoffs or configured values. Codes include
`DAILY_ALLOWANCE_DEFERRED`, `DIGEST_BUDGET_DEFERRED`, `DIGEST_EXPIRED`,
`DIGEST_AUTHORITY_DROPPED`, `DIGEST_STORAGE_FAILED`, `DIGEST_SMTP_FAILED`,
`DIGEST_OUTCOME_UNKNOWN` and `DIGEST_TOO_LARGE`. An unknown outcome means SMTP
may already have accepted a message; it is not permission to create another job.
