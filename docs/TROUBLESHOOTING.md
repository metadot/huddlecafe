# Troubleshooting the huddlecafe command

Every error the `huddlecafe` command prints starts with a code, `error[HC_…]`, and the line after it
says what to do. Each code has an entry here. The exit codes are in [CLI.md](CLI.md). For the app
itself (mail, calls, certificates), see [Diagnostics](OPERATIONS.md#diagnostics).

A run that fails unexpectedly names its run log, `<install>/logs/<command>-<time>.log` (readable by
root only). Sign-in links, invite codes, session cookies, admin API tokens, the install's secrets and
email addresses are masked in it, so you can share it.

## The command itself

### HC_USAGE

An unknown command or flag, or a flag without its value (the message names the flag, never its
value). `--phase` and `--op` are set by `huddlecafe` itself and are refused from the command line.
`huddlecafe <command> --help` lists what a command takes.

### HC_NO_TTY

The command needed an answer and there is no terminal to ask on (a script, `cron`, or input from a
pipe). The message names the flag that gives the answer; pass it, or run the command in a terminal.
An install with no terminal checks every answer it needs before it changes anything on the server,
and names all the missing flags at once ([what each mail provider needs](UNATTENDED-INSTALL.md#what-to-pass)).
With `--json` and its output piped (`huddlecafe update --json | jq`), no command can ask either, even from a
terminal, since the one result object must reach the pipe whole: pass the answers as flags (`--yes`).
`huddlecafe login-link` shows its link only on a terminal; from a script, pass `--to-file`, and it
is written to `/etc/huddlecafe/login-link`, readable by root only: the link alone on the first line
(`head -1`), then a line naming whom it signs in and until when. Delete the file after use.

### HC_PROMPT_IN_EXECUTE

A bug: an operation asked a question after its plan phase. Report it with the run log.

### HC_UNEXPECTED

Something failed that the command does not recognise. The message names the run log; read it, and
report it if the cause is not clear.

## The install

### HC_NOT_INSTALLED

There is no install where the command looked: no `VERSION` or `docker-compose.production.yml` in
`/opt/huddlecafe`, or in the `INSTALL_DIR` that `/etc/huddlecafe/install.conf` names.

### HC_STATE_UNREADABLE

A state file (`install.conf`, `VERSION`) exists but could not be read. Check it is readable by root
and holds `key=value` lines.

### HC_TEST_HARNESS

`/etc/huddlecafe/test-harness` exists but is not a plain file owned by root, is writable by other users,
or sets something it may not. That file belongs to the project's CI job, which installs on a test runner
without a public name or certificate; no real server has it. Remove it (`sudo rm
/etc/huddlecafe/test-harness`) and run the command again. `huddlecafe status` names the file whenever it
is there.

The same code stops an install, an update, `status --env-check` or a restore before it changes anything when
the settings Compose resolves set `HUDDLECAFE_CADDY_GLOBAL` without that file (from `.env.production`, an
override, or an archive's copies of them): the setting becomes Caddy configuration and only the CI job uses
it. Remove it and run the command again. Every other start checks it too, just before it starts the
containers: `restore --undo`, and a failed restore putting the install back, do so after the data is back,
so they stop with [HC_RESTORE_ROLLBACK_FAILED](#hc_restore_rollback_failed) naming the setting; remove it
and run `restore --undo` again.

### HC_JOURNAL_UNFINISHED

An earlier operation stopped part-way (the server restarted, or it crashed), and its record is still in
`/etc/huddlecafe/journal`. No command that changes the install runs until it is resolved, so nothing
is changed on top of a half-finished state. A restore that stopped part-way is resolved by `sudo huddlecafe restore --undo
pre-restore-<time>`, which puts back what it replaced. `huddlecafe status` names the operation and the step it
stopped at. The operations that write this record restore the state from before they started; until
yours does, keep the journal file and ask for help with the run log. An install that stopped part-way
is the exception: run `sudo huddlecafe install` again (with the same `--dir`, if you gave one), and
it undoes that attempt first, or, when the install had finished just before it stopped (`VERSION`
is written), only closes its record ([A command stopped part-way](RECOVERY.md#a-command-stopped-part-way-exit-11)). So is a `status --env-check` that stopped part-way: run it again. So is an `update` that stopped part-way: run `sudo huddlecafe update` again, and it puts the old release
back (run it once more to update), or finishes the update when the record's step is `commit`; an update that committed but
could not restart can also be replaced by `sudo huddlecafe restore` of its pre-update archive. So is a `restore --install` that stopped part-way: run it again with the
same archive (and `--dir`), and it removes that attempt first, the volumes it created included, or, when
the install directory already holds `VERSION`, only closes the record (that restore had finished).
An attempt that had started the install (the record's step is `start` or `finish`) may have served
people since, a restart brings it back, so the rerun removes it only after you confirm, never with
`--yes`: copy out anything you need first. Without the archive: if `VERSION` is there, delete
`/etc/huddlecafe/journal` and nothing else. If it is not, stop its containers (`docker compose -p huddlecafe ... down` in the
install directory), remove the volumes the journal lists (`docker volume rm`), then delete the settings
files it wrote and `/etc/huddlecafe/journal`.

### HC_COMPOSE_FAILED

A `docker compose` command failed. `huddlecafe logs` and the lines above the error show why.

Before every start, the command removes the containers an interrupted update can leave behind
(named `<12 hex digits>_huddlecafe-<service>-<n>`, never started), keeping any volumes they hold. It
stops with this code when Docker could not list or remove them, or when `docker compose config` cannot
read the settings; the error names the cause. Remove a container that stays with `docker rm <name>`
and run the command again.

### HC_COMPOSE_LEFTOVER

A container under a temporary Compose name (`<12 hex digits>_huddlecafe-<service>-<n>`) was started, so
it may hold data and is not removed automatically. An update, a restore, `restore --undo` and
`status --env-check` clear these containers under the lock before they change anything, so this code
(or [HC_COMPOSE_FAILED](#hc_compose_failed), for one Docker will not remove) stops them with nothing
changed; every start checks again. Check the container with `docker ps -a`; once it is stopped and not needed, remove it with
`docker rm <name>` and run the command again.

### HC_APP_NOT_RUNNING

The command needs the app container running and it is not. `huddlecafe status` shows which containers
are down; start the stack, then run the command again.

### HC_ENV_VALUE

A value for `.env.production` held a line break, or a variable name held `=` or a space. Neither can
be written safely.

### HC_LOCK_TIMEOUT

Another operation held the lock (`/etc/huddlecafe/.lock`) for 10 minutes. Operations run one at a
time. `huddlecafe status` shows what is running; wait for it to finish, then run the command again.

## Installing

`sudo huddlecafe install` (which the installer download runs) stops with one of these. A failure
before "Starting" changes nothing but what the installer sets up first (Docker, its settings and
LiveKit's UDP buffers); a failure after it undoes what the install wrote, so you can run it again. Your answers, but never a password, are kept in `/etc/huddlecafe/install-answers.json`
and offered as defaults.

`sudo huddlecafe restore --install` runs the same checks and host setup first, so it can stop with
these codes too, except the DNS and mail ones: DNS that does not point here yet is a warning (the
install waits for it, exit 7), and mail is not tested. Once it has started, a failure removes what it
set up ([HC_RESTORE_ROLLED_BACK](#hc_restore_rolled_back)).

### HC_ALREADY_INSTALLED

There is already an install on this server: a `VERSION` file in the directory, an install made
by hand (one of its files, such as `.env.production` or `docker-compose.production.yml`; the
message names it), or Huddle Cafe containers already on this server, running or stopped. The installer only sets up new servers and never writes over an install, so
keep that one: `huddlecafe status` shows an installer-made one, and
[docs/MANUAL-INSTALL.md](MANUAL-INSTALL.md#upgrade) has the upgrade steps for one made by hand. One server runs one install.

`restore --install` stops the same way: to restore an archive into an install that is already
there, leave out `--install`. It also stops when the path it would write the archive's
`LIVEKIT_CONFIG` file to already holds a file; move that file away, or pick an empty directory with `--dir`.

### HC_RELEASE_ORIGIN

The install's `VERSION` file names where its releases come from (`origin=`, written by the installer
from the release). Either that line is not a GitHub repository's address
(`https://github.com/<owner>/<repository>`), and `update` and `restore` stop before downloading
anything; or the release an update downloaded names another repository than that line, and nothing
was changed. Correct the line (or delete it to use the public repository), then run the command
again.

### HC_NO_RELEASE

`install` and `restore --install` read the release the installer download staged in
`/etc/huddlecafe/release/`. That directory is missing, or a file in it does not match the release's
`SHA256SUMS`, or its `release.json` names an origin that is not a GitHub repository's address, or
(for `restore --install`) it changed between the plan and the restore. Run the
installer again from the release:
`curl -fsSL https://github.com/metadot/huddlecafe/releases/latest/download/install.sh | sudo bash`.

### HC_NO_PUBLIC_IP

The address given with `--public-ip` (or typed in) is a private one, such as `10.x` or
`192.168.x`, which browsers outside cannot reach. Pass the server's public IPv4 address, which
your provider's control panel shows. The installer detects it from two web services and asks
when they disagree.

### HC_DNS_NOT_READY

The two names did not point at this server in time. The message says what each name resolves to:
not found yet, another address, a CDN proxy (turn the proxy off, "DNS only", for both records), an
AAAA record (remove it unless IPv6 is set up on the server), or only an AAAA record. Fix the records
in your DNS provider and run the installer again. Without a terminal it checks once; `--dns-wait
<minutes>` makes it wait.

### HC_IMAGE_PULL

An image the release names could not be downloaded. Check that the server can reach `ghcr.io` and
`docker.io`, then run the installer again. `huddlecafe update` stops with it too, before it changes
anything; run the update again.

### HC_VOLUME_GUARD

Another Docker volume on this server already holds a Huddle Cafe database (an earlier install, maybe
under another name). A new install would start an empty one beside it. Keep and upgrade the existing
install instead ([Upgrade checklist](MANUAL-INSTALL.md#upgrade-checklist), for a 0.1 install made by hand), or remove that volume yourself if you are sure you do not
need its data.

### HC_MAIL_TEST_FAILED

The test email failed during an unattended install. The line above names the SMTP reply code (such
as `535 5.7.8`, wrong credentials) and where to look in your provider's dashboard. Fix the settings
and run the installer again, or pass `--skip-mail-test` to install with mail unconfirmed and fix it
later ([No magic link arrives](OPERATIONS.md#no-magic-link-arrives)).

### HC_ENV_CHECK

The deploy check refused the settings the install wrote; its lines are above it. The install was
undone. Run the installer again with corrected answers.

From `huddlecafe update`, the new release's settings were refused, or they or the running release's
(which a rollback starts again) did not load, before anything changed. Fix `.env.production` or `docker-compose.override.yml` as the lines above say, then run the
update again.

From `huddlecafe status --env-check`, nothing was changed. Correct `.env.production` as the lines
above say, then run `sudo huddlecafe status --env-check` again.

### HC_START_FAILED

The app did not answer within 10 minutes, or answered from another version. The install was
undone, and the app's last log lines are in the run log the message names. Read them, fix the
cause, and run the installer again.

When the message says the app is installed and running but reports degraded, the install is kept:
the code in brackets is the reason (`scripts/health-detail.mjs` in the app container prints it).
Save the settings on the Instance settings page (`/admin`), then `huddlecafe status`.

From `huddlecafe status --env-check`, the app did not come up with the edited settings and there were
no earlier ones to put back ([HC_ENV_ROLLED_BACK](#hc_env_rolled_back)), so the edited settings stay.
Read `sudo huddlecafe logs app`, correct `.env.production`, then run `sudo huddlecafe status --env-check`
again.

### HC_HOST_DAEMON_JSON

`/etc/docker/daemon.json` is not one JSON object, so the installer did not touch it. Fix it by hand,
or move it aside, and run the installer again.

## Backups

`sudo huddlecafe backup` writes one archive while the app keeps running. A backup that fails
keeps nothing of its attempt; the backups already there are untouched.

### HC_BACKUP_AT

`BACKUP_AT` in `/etc/huddlecafe/install.conf` is not a time the nightly backup can use. Set it to
`HH:MM` in the server's local time (`03:30` is the default), or to `off` to stop the nightly backup,
then run `sudo huddlecafe backup --schedule` to apply it.

### HC_BACKUP_TIMER

The nightly backup's systemd units could not be written, loaded or started; systemctl's own message
is printed above. Fix what it names (often a read-only `/etc/systemd/system`, or systemd not
running as the host's init), then run `sudo huddlecafe backup --schedule`. A unit masked to
`/dev/null` is left alone: unmask it (`systemctl unmask huddlecafe-backup.timer`) to use the
nightly backup, or set `BACKUP_AT=off`, which a masked unit already is. An install, restore or
update that hit this still finished; only the nightly backup is not set up, and
`sudo huddlecafe status` says so.

### HC_BACKUP_DEST

The backup directory (`--dest`, or `BACKUP_DIR` in `/etc/huddlecafe/install.conf`) could not be
created or written. Pass a directory root can write, as an absolute path.

### HC_BACKUP_NO_SPACE

The backup directory, or the app's data volume (the database copy is made there first), is
full. Free some space, keep fewer backups (`--keep`), or write to another disk with `--dest`.
Before the database copy, the backup also refuses when the data volume cannot hold that copy, or
when the backup directory has less free space than about twice the data plus 256 MB (the data is
packed, then compressed beside it); the message gives the sizes, and nothing is written. After
the copy the room is checked again; when the data and the backups share a disk, the copy already
made is counted once, not twice. An update
checks the same floor before it stops anything (`HC_UPDATE_NO_SPACE`). A nightly run refused this way shows as failed in `huddlecafe status`.

### HC_BACKUP_FAILED

A step of the backup failed; the message names which, and the run log has the detail. A backup
whose free space or data size could not be read is refused this way rather than run unchecked. If the
database copy failed `quick_check`, the database itself may be damaged: stop and read
[Restore with the huddlecafe command](OPERATIONS.md#restore-with-the-huddlecafe-command) before writing anything more.

### HC_COPY_HOST_KEY

`--copy-to` (or `BACKUP_COPY_TO`) names a server whose SSH host key is not in
`/root/.ssh/known_hosts`, so its identity cannot be checked. Ask the server's owner for its
fingerprint, then add the key with `ssh-keyscan <host> >> /root/.ssh/known_hosts` and compare
(`ssh-keygen -lf /root/.ssh/known_hosts`). The backup refuses unknown hosts rather than trust
the first answer.

### HC_COPY_FAILED

The backup is saved on this server; only the copy to the other server failed (exit 12). The
message names the reason and the `scp` command that copies this archive again. A changed host key
is refused: find out why before you replace the old key.

## Updates

`huddlecafe update` stops with these before it changes anything (exit 3), except where noted.

### HC_UPDATE_RELEASE

A file of the release could not be downloaded from GitHub, or does not match the release's
`SHA256SUMS` (a mismatch is never used). Check that the server reaches `github.com`, then run the
update again. The same code covers the running release's own checksums, which the local-edit check
needs.

### HC_UPDATE_NOT_RELEASE

`VERSION` does not name a published release (`vX.Y.Z`): the install was built from source. Update it
with its own deploy ([Upgrade](MANUAL-INSTALL.md#upgrade), or
[Deploy from a workstation](MANUAL-INSTALL.md#deploy-from-a-workstation)).

### HC_UPDATE_DOWNGRADE

The release asked for is older than the install. Its database schema may not open the newer data. To
go back, restore an archive taken on that release: `sudo huddlecafe restore <archive>`.

### HC_UPDATE_SPAN

The release updates only from the minor releases its `release.json` lists in `upgrade_from`. Update to
the release the message names first, then to the one you want.

### HC_UPDATE_SHIM

The release needs a newer `huddlecafe` command (its `min_shim`). An update normally installs it itself:
it downloads the release's `huddlecafe`, checks it against the release's `SHA256SUMS`, and once its
other checks pass and you answer yes, puts it in place of the running one and continues with it. This
code means that could not happen: the release's command is older than its own `min_shim` or does not
read as one, it could not be written, or the update ran again with the new command and the release
still asks for more, or the command was not run from its installed file (for example piped into
`bash`) or that file is a symlink, neither of which it replaces. Download the release's `huddlecafe`
asset, check it against the release's `SHA256SUMS`, install it as `/usr/local/bin/huddlecafe`, then run
the update again.

### HC_UPDATE_LOCAL_EDITS

A release file (`docker-compose.production.yml`, `Caddyfile`, `livekit.production.yaml`) differs from
the running release's own, and an update replaces it. Move the change to `docker-compose.override.yml`,
your own `LIVEKIT_CONFIG` or a Caddy site in `/data/sites-enabled/`, or pass `--replace-local-edits`
(a `.local-<time>` copy of each replaced file is kept beside it).

### HC_UPDATE_OVERRIDE

`/etc/huddlecafe/install.conf` sets an image (`HUDDLECAFE_APP_IMAGE` and the like), or
`docker-compose.override.yml` gives a service its own `image:`; either wins over the release's, so an
update could not change it. Remove those lines, then run the update again.

### HC_UPDATE_NO_SPACE

The data volume needs room for about two copies of the database (the update's own and the new
release's pre-migration copy), and the backup directory for about twice the data (the pre-update
archive); on one disk, for both together. Free the space the message names (old archives,
`docker image prune`).

### HC_UPDATE_ROLLED_BACK

The new release failed a check (exit 10): its health, a degraded answer, the updating page, the route
through Caddy or LiveKit's API. The old release runs again with the data from before the update; the
new release's database is kept as `failed-<time>.db` in the data volume and the pre-update archive in
the backup directory. Read the run log for the failing check. The new release sends no mail during
its check, so queued mail goes out once, from the old release. A step before the checks that fails (stopping the app, the backup, starting
the new release) is put back the same way; when it failed before the data copy was whole, the data was
never touched and no failed database is kept. This code also reports an update that had stopped
part-way and was put back by the next `update`.

### HC_UPDATE_ROLLBACK_FAILED

The update failed and putting the old release back failed too (exit 11). The journal keeps the
operation, so no other command changes anything. Fix the cause (often Docker itself), then run
`sudo huddlecafe update` again: it finishes putting the old release back first.

### HC_UPDATE_AFTER_COMMIT

The new release passed its checks and `VERSION` records it, but restarting it normally failed
(exit 6). An update is never undone after this point. The updating page stays up and the journal keeps
the operation, since the checked copy may still be the one running. Read `sudo huddlecafe logs`, fix the
cause, then run `sudo huddlecafe update` again: it finishes the update. To go back instead, restore the
pre-update archive the message names.

### HC_UPDATE_CLEANUP

The update finished and the new release runs, but the copy of the old data it kept in the data volume
for a rollback could not be removed (exit 12). The record stays open, so other commands that change the
install wait; run `sudo huddlecafe update` again and it finishes tidying up.

### HC_PLAN_STALE

An install or a restore onto a new server was planned, and by the time it had the lock another operation had
changed what it planned around: an earlier attempt's record moved on, was replaced or finished, or a record
appeared. Nothing was changed. Run the same command again: it plans from what is there now.

### HC_UPDATE_STALE

Another operation changed the install between the update's plan and its start (another update, or a
restore), so the plan's checks no longer hold. Nothing was changed. Run `sudo huddlecafe update` again.

The same code stops an update, or a restore, when the install's `origin=` line in `VERSION` was
changed while it waited for the lock, so the release or the archive was checked against another
repository. Nothing was changed; run the same command again.

## Mail and settings repair

`sudo huddlecafe status --env-check`, after editing `.env.production`, checks the file as Compose reads
it (stopping with [HC_ENV_CHECK](#hc_env_check) and changing nothing when it fails), asks before it
restarts the app with it (`--yes` skips the question), and sends a test email to the first address in
`INSTANCE_ADMINS` (or `--email`).

### HC_SHIM_OLD

The `huddlecafe` command on this server is older than the CLI the install runs, so it ran an operation
(such as `status --env-check`) the way it ran read-only commands, and the CLI refused it. Install the
`huddlecafe` asset of the release this install runs (check it against that release's `SHA256SUMS`) as
`/usr/local/bin/huddlecafe`, then run the command again.

### HC_ENV_ROLLED_BACK

The app did not answer healthy with the edited settings, so the settings it last started with
(`.env.production.last-good`, kept by every successful update and restore, by an install once HTTPS
answers, and by `--env-check` once the app host and LiveKit answer) were
put back and it runs again with them (exit 10). Your edited file is kept as
`.env.production.failed-<time>`: compare the two, correct `.env.production`, and run
`sudo huddlecafe status --env-check` again. With no earlier settings to go back to, the command stops
with [HC_START_FAILED](#hc_start_failed) instead.

### HC_ENV_ROLLBACK_FAILED

The app did not come up with the edited settings, nor with the earlier ones put back (exit 11). Read
`sudo huddlecafe logs app`; the cause is often not in the settings (Docker, disk). Your edited file is
kept beside `.env.production` as `.env.production.failed-<time>`.

### HC_ENV_NOT_SERVED

The app runs with the new settings, but the app host through Caddy or LiveKit did not answer within a
minute (exit 7), often a new domain whose DNS or certificate is not ready. The settings are not kept as
the ones to come back to yet. Once `sudo huddlecafe status` shows DNS ok and a certificate, run
`sudo huddlecafe status --env-check` again.

### HC_ENV_MAIL

The app runs with the new settings, but the test email was not accepted (exit 5); the message says what
the relay answered (codes, never its text). Fix the `SMTP_*` settings ([Mail](OPERATIONS.md#mail)) and run
`sudo huddlecafe status --env-check` again.

## Restores

`sudo huddlecafe restore <archive>` checks the whole archive before it stops anything: each one
of the first nine codes below changes nothing. Once it has started, a failure puts the install
back as it was (HC_RESTORE_ROLLED_BACK).

### HC_RESTORE_ARCHIVE

The file is not a whole `huddlecafe backup` archive: it is cut short or damaged, or it holds
something a backup never does (a path outside itself, a link, a device, data after its end). Copy the archive again
from where it is kept and compare its size with the original.

### HC_RESTORE_TOO_LARGE

The archive is unpacked on the install's disk before anything is replaced, and that disk lacks
room for it (it needs about twice the unpacked size). Free some space and run it again.

### HC_RESTORE_FORMAT

The archive's `manifest.json` names a format this `huddlecafe` does not read. Update Huddle Cafe,
or use an archive written by this version's `huddlecafe backup`.

### HC_RESTORE_CHECKSUM

A file in the archive is not the one the backup wrote: its checksum differs, or a file is missing
or extra. The archive was changed or damaged after it was made. Use another copy.

### HC_RESTORE_DATABASE

The archive's database fails SQLite's `integrity_check`. Restore an older archive.

### HC_RESTORE_NEWER

The archive comes from a newer Huddle Cafe than this install runs. Update the install first, then
restore.

### HC_RESTORE_IMAGE

An image the archive's release runs is not on the server and could not be pulled. Check the
server can reach the registry. For an archive of an install built from source, pass
`--image <ref>` with an app image the server has (`docker image ls`).

### HC_RESTORE_UNTRUSTED_CONFIG

The archive's `docker-compose.production.yml`, `Caddyfile` or `livekit.production.yaml` differs
from the release's own copy (or could not be checked against it), its `VERSION` names other
images than that release's `release.json`, a setting mounts a host path outside the install (an
external `LIVEKIT_CONFIG`, say), or it holds a `docker-compose.override.yml`, Caddy sites
(`sites-enabled/`) or a custom `LIVEKIT_CONFIG` file, which no release can vouch for. The install always
keeps its own `huddlecafe` CLI image and the repository its releases come from (`origin=` in
`VERSION`), whatever the archive names. On a terminal the command shows the difference and asks; with
`--yes`, or without a terminal, it refuses. Read the files in the archive's `config/` and `caddy-sites.tar`, then pass `--trust-archive-config`
if they are yours.

### HC_RESTORE_OVERRIDE

The archive's Compose settings would let the stack do more than Huddle Cafe needs: run
privileged, share the host's network, processes, IPC or user namespace, add capabilities, devices
or security options, borrow another container's volumes, or reach a host path through a named
volume's driver options, a secret or a config file. It is refused even with `--trust-archive-config`. Edit
it out of a copy of the archive, or restore an older one.

### HC_RESTORE_FAILED

A step of a running restore failed; the message names it. The install was then put back (see the
next entry).

### HC_RESTORE_ROLLED_BACK

The restore started, failed at the step the message names, and put everything back: the install
runs as it did before, with nothing lost (exit 10). Read the run log for the cause.

After `restore --install` there was no install before: everything it set up was removed instead,
the volumes it created included. Fix the cause, then run the same command again.

### HC_RESTORE_ROLLBACK_FAILED

A restore failed and putting the install back failed too, or `restore --undo` failed (exit 11).
The journal names the `pre-restore-<time>` it was working on and keeps every other command from
changing anything; whatever was not yet put back is still kept under that name. Fix the cause the message names (often Docker itself), then run
`sudo huddlecafe restore --undo pre-restore-<time>` with the name it gives.

After `restore --install`, Docker could not remove the containers or volumes it set up. The journal
lists them. Start Docker if it stopped, then run the same `restore --install` again: it removes that
attempt first.

### HC_RESTORE_VOLUMES

`restore --install` creates the install's Docker volumes and refuses to fill ones that already
exist: they may hold another install's data (an earlier `huddlecafe install`, or a stack set up
by hand). Look inside the one the message names (`docker run --rm -v huddlecafe_app_data:/v alpine
ls -la /v`). Remove it (`docker volume rm <name>`) only if nothing there is needed, then run the
restore again. An interrupted `restore --install` is not this case: its rerun removes its own
volumes first.

### HC_RESTORE_UNDO

There is no `pre-restore-<time>` of that name in the install directory. `ls /opt/huddlecafe`
lists the ones kept.

## Sign-in

### HC_LOGIN_LINK_REFUSED

`huddlecafe login-link` only prints a link for an address in `INSTANCE_ADMINS`, and not for a
deactivated account. The line above names the reason. To sign in a new admin, add the address to
`INSTANCE_ADMINS` in `.env.production`, recreate the app, then run it again.

## The huddlecafe command on the host

These come from the `huddlecafe` command itself, before the CLI runs.

### HC_SHIM_NOT_ROOT

Run it with `sudo`: it reads and changes files only root may.

### HC_SHIM_DOCKER_MISSING

Docker is not installed. Install Docker Engine with the Compose plugin.

### HC_SHIM_DOCKER_DOWN

Docker is installed but not running: `sudo systemctl start docker`.

During `huddlecafe install` it can also mean Docker did not come back after the installer changed
`/etc/docker/daemon.json`. An earlier file is kept beside it as `daemon.json.bak-<time>`: read
`journalctl -u docker`, fix or restore the file, then run the installer again.

### HC_SHIM_NO_SYSTEMD

Operations that change the install run as systemd units under a `flock` lock, so they survive a
dropped SSH session. Use a host with systemd and util-linux (which provides `flock`).

### HC_SHIM_NO_CLI_IMAGE

The install's `VERSION` file (or, before there is an install, the staged
`/etc/huddlecafe/release/release.json`) names no CLI image, so there is nothing to run. Install or update Huddle
Cafe first.

The same code refuses a CLI image in `VERSION` that is not pinned by digest (`…@sha256:…`), and a
`HUDDLECAFE_CLI_IMAGE` in `/etc/huddlecafe/install.conf` that is not a valid image name. An image
named in `install.conf` is used as given, without the digest check.

### HC_SHIM_IMAGE_MISSING

The CLI image is not on the server and could not be pulled. Check the server can reach the container
registry (`docker pull` shows the error).

### HC_SHIM_DOCKER_RUN

Docker could not start the CLI container at all (exit 125, 126 or 127). The Docker error above it
says why. A Docker installed from a distribution's own package may lack `docker-init`, which the
command uses: install Docker Engine from Docker's repository instead.

### HC_SHIM_UNSUPPORTED_OS

The installer supports Ubuntu 22.04 and 24.04 and Debian 12. On anything else, install by hand
([docs/MANUAL-INSTALL.md](MANUAL-INSTALL.md)).

### HC_SHIM_LOW_MEMORY

The server has less than about 2 GB of memory. Calls need it under load. Pass `--allow-low-memory`
to install anyway.

### HC_SHIM_LOW_DISK

Under 20 GB is free where the install or Docker's images go. Free some space or grow the disk.

### HC_SHIM_PORT_TAKEN

Another program, or a Docker container, uses a port Huddle Cafe needs (80, 443, 3000 on the
loopback interface, 7881 or 7882). The message names it and the command that stops it. To keep that program (another web server), install by hand behind
it instead ([docs/MANUAL-INSTALL.md](MANUAL-INSTALL.md)).

### HC_SHIM_DOCKER_INSTALL

Docker was missing and its install script (`https://get.docker.com`) could not be downloaded or
failed; its output is above. Install Docker Engine by hand
(https://docs.docker.com/engine/install/), then run the installer again.

### HC_SHIM_DOCKER_OLD

The installed Docker is older than 24. Upgrade Docker Engine, then run the installer again.

## The installer download

These come from a release's `install.sh`, which downloads the release's files and installs the
`huddlecafe` command. Nothing on the server has changed when one of them stops it. The installer
also stops with [HC_USAGE](#hc_usage) when it is given a command other than `install` or `restore`
(or `restore` without the archive's path), with
[HC_SHIM_NOT_ROOT](#hc_shim_not_root) when it is not run as root, and with
[HC_TEST_HARNESS](#hc_test_harness) when `/etc/huddlecafe/test-harness` is there but is not a plain
file owned by root that only root can write, or sets an unknown key, a `RELEASE_ORIGIN` other than
this host, or a `TLS` or `CADDY` value other than the one the command allows.

### HC_BOOTSTRAP_TEMPLATE

`scripts/release/install.sh` in the repository is the template each release fills in with its
version and origin. Download `install.sh` from a release instead (the latest:
`https://github.com/metadot/huddlecafe/releases/latest/download/install.sh`).

### HC_BOOTSTRAP_ARCH

The message names the server's architecture. Huddle Cafe's images are built for x86_64 (amd64) and
aarch64 (arm64) only.

### HC_BOOTSTRAP_TOOL

The installer needs `curl` and `sha256sum` (from coreutils). Install the one the message names
(`apt-get install -y curl coreutils`), then run it again.

### HC_BOOTSTRAP_DOWNLOAD

A release file could not be downloaded, or it does not match the checksum the release lists in
`SHA256SUMS` (or is not listed there). The message names the URL, the HTTP status or both checksums, and says nothing was
changed. Do not work around the check. Run the installer once more (a download cut short fails it);
if it fails again, report it with the output, since the file served is not the one released.
