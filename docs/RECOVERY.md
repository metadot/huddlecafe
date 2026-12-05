# Recover Huddle Cafe

When something went wrong and the install has to be put back: moving to a new server or
rebuilding a lost one, undoing a restore, finishing what a command left part-way, and rolling
back an update.

## A command stopped part-way (exit 11)

Exit 11 means the command could not put the install back as it was, or an earlier command
stopped part-way (the server restarted, or it crashed). Nothing that changes the install runs
until it is resolved. `sudo huddlecafe status` names the operation and the step it stopped at;
then:

| What stopped | What to run |
| --- | --- |
| An install | `sudo huddlecafe install` again (with the same `--dir`, if you gave one): it undoes that attempt first. If the install had finished just before the server stopped (`VERSION` is written), the rerun only closes its record and changes nothing else; it then says whether to run `sudo huddlecafe status --env-check` to record the settings as the ones to come back to. Never delete a record by hand: it is what puts the install back. |
| An update | `sudo huddlecafe update` again: it puts the old release back, or finishes an update that had committed ([HC_UPDATE_ROLLBACK_FAILED](TROUBLESHOOTING.md#hc_update_rollback_failed)). |
| A restore | `sudo huddlecafe restore --undo pre-restore-<time>`, with the name the message gives ([HC_RESTORE_ROLLBACK_FAILED](TROUBLESHOOTING.md#hc_restore_rollback_failed), and [Undo a restore](#undo-a-restore) below). |
| A restore onto a new server | `sudo huddlecafe restore --install` again with the same archive: it removes that attempt first ([Onto a new server](#onto-a-new-server)). |
| `status --env-check` | `sudo huddlecafe status --env-check` again, after reading `sudo huddlecafe logs app` ([HC_ENV_ROLLBACK_FAILED](TROUBLESHOOTING.md#hc_env_rollback_failed)). |

[HC_JOURNAL_UNFINISHED](TROUBLESHOOTING.md#hc_journal_unfinished) has the details, and what to
do without the archive.

## Onto a new server

To move to another server, or to rebuild after losing one, copy the archive to
the new server and give the installer a leading `restore` and the archive's
path: it downloads and checks the release as for an install, then runs
`huddlecafe restore --install` instead of `huddlecafe install`. Use the same
release as the old server, or a newer one:

```bash
curl -fsSL https://github.com/metadot/huddlecafe/releases/latest/download/install.sh | sudo bash -s -- restore /root/huddlecafe-20261120T033000Z.tar.gz
```

Once the command is installed, `sudo huddlecafe restore --install <archive>`
does the same. It runs the installer's checks and Docker setup, then checks the archive as
above, creates the install (`--dir` picks where, `/opt/huddlecafe` by default)
with the archive's settings, data, Caddy sites and release, signs everyone out
and starts it. This server keeps its own `huddlecafe` CLI image and gets its own
`install.conf`. The Docker volumes it creates must not exist yet: it never fills
volumes that are already there. If anything fails before the install answers, it
removes everything it set up and exits 10; run it again once the cause is fixed.
If Docker cannot remove it, it exits 11 and keeps its record, and running it
again removes that attempt first. An install that answers but reports degraded
is kept (exit 6). If it stops part-way (the server restarts), run it again with
the same archive: it removes that attempt first, including anything written to
it since. Once the attempt had started the install, it asks before removing it
and never does so with `--yes`; one that had finished only has its record closed
([HC_JOURNAL_UNFINISHED](TROUBLESHOOTING.md#hc_journal_unfinished)).

A `LIVEKIT_CONFIG` file that lived outside the old install is written into the
new one as `livekit-config.yaml`, and `.env.production` points there. If the
archive does not hold it (the backup warned), LiveKit starts with the release's
own config: copy your file over and set `LIVEKIT_CONFIG` afterwards.

The archive's two DNS names do not have to point here yet: point them here
when you are ready to switch, and the install waits for them (exit 7 until
then; `--dns-wait <minutes>` waits up front). Mail goes out with the archive's
settings and is not tested. Stop the old server once DNS points here, or both
send mail and reminders.

### A planned move

The archive is the data at the moment it was taken: what people write on the old server after
it (messages, uploads, an account you deactivate) is not on the new one. For a planned move,
stop the old server taking writes first, then take the last archive. On the old server, from
the install directory (`/opt/huddlecafe`):

```bash
sudo touch maintenance/active
sudo docker compose -p huddlecafe --env-file .env.production -f docker-compose.production.yml stop app
sudo docker compose -p huddlecafe --env-file .env.production -f docker-compose.production.yml ps app
sudo huddlecafe backup
```

The first line shows people the updating page instead of an error, and the second stops the app
(`-p huddlecafe` is the project the installer gives the install, whatever its directory). Take
the archive only once the third shows the app is not running: it stops the app's own work too,
its mail and reminders, which the page alone does not. Copy that archive to the new server and
restore it there as above, then point the DNS names at the new server. Leave the old one stopped
(its app is down and the page stays up) until DNS has moved for everyone, then shut it down.

To call the move off, do it before the new server starts: on the old server run the `stop app`
line again with `start app`, then `sudo rm maintenance/active`. Once the new server has started,
it may have taken writes and sent mail of its own: stop it the same way first, and copy out
anything written there before you open the old one again, or there are two diverging copies.

## Undo a restore

To go back to the install as it was before the restore (this discards anything
written since the restore):

```bash
sudo huddlecafe restore --undo pre-restore-20261125T103000Z
```

## Roll back an upgrade

On an install made with the installer, `sudo huddlecafe update` rolls itself back when the new
release fails its checks: the data, the files and the images go back, and it exits 10. There is
nothing else to do.

Exit 6 is different: the new release was already recorded (`VERSION`), then its restart or
health check failed. The update does not undo that, and the updating page stays up. Read
`sudo huddlecafe logs app`, fix the cause, then run `sudo huddlecafe update` again: it finishes
the update ([Update with the huddlecafe command](OPERATIONS.md#update-with-the-huddlecafe-command)).
To go back instead, restore its pre-update archive as below.

To go back after an update that succeeded, restore the archive the update wrote before it
changed anything, `huddlecafe-<time>-pre-<old tag>.tar.gz` in the backup directory. That puts
back the data and the release as they were before the update; anything written since is lost,
and the restore keeps what it replaced for [Undo a restore](#undo-a-restore):

```bash
sudo huddlecafe restore /opt/huddlecafe/backups/huddlecafe-20261125T030000Z-pre-v0.2.0.tar.gz
```

Do not use the steps below on such an install: its release pins the app image by digest and
reads no `COMMIT`, so they would start the same release again.

### On an install made by hand

The previous release is still on the server as an image tagged with its commit.
Start it with **the compose file you have now**: leave the checkout at the new
tag and do not `git checkout` the old one. An older compose file can point the
app at another database file (see the `dropin.db` note below) and start an empty
database.

1. Confirm the previous image is there: `docker image ls huddlecafe-app` lists
   one tag per commit. Installs from before images were tagged by commit have
   their previous image as `<directory name>-app:latest` instead; tag it first,
   for example `docker tag dropin-app:latest huddlecafe-app:<previous commit>`.
2. If the upgrade ran migrations, restore the copy taken before them, as described
   in [Migrations and rollback](#migrations-and-rollback). Otherwise skip this.
3. Start the previous image. `--no-build` makes Compose fail rather than build
   the current code under the old name if the image is missing:

   ```bash
   COMMIT=<previous commit> docker compose --env-file .env.production -f docker-compose.production.yml up -d --wait --no-build app
   ```

`/api/health` then reports the previous commit. To go forward again later, run the
upgrade's start command with `COMMIT=$(git rev-parse HEAD)`.

## Migrations and rollback

This section is for installs made by hand. On an install made with the installer, an update
keeps its own copy of the data and rolls back on its own ([Roll back an upgrade](#roll-back-an-upgrade)).

The container runs `scripts/migrate-production.mjs` before `server.js`. When an
existing database has migrations pending, it first writes a consistent copy to
`huddlecafe.db.pre-<newest pending migration>` (for example
`huddlecafe.db.pre-0002_common_sabra`) in the same volume, and logs
`Backed up the database before migrating: …`, then migrates. A container that
keeps restarting on a failing migration reuses that copy. The copies are not
pruned automatically, except that `huddlecafe update` keeps only the newest two
once an update commits; delete old ones once the release is known good:

```bash
docker compose --env-file .env.production -f docker-compose.production.yml exec app ls -l /app/data
docker compose --env-file .env.production -f docker-compose.production.yml exec app rm /app/data/huddlecafe.db.pre-<migration>
```

Migrations only run forward. To roll back a release that included one, stop the
app, move (not copy) the matching `pre-<migration>` copy into place as
`huddlecafe.db` after removing the newer `-wal` and `-shm` files, then start the
previous image as in [Roll back an upgrade](#roll-back-an-upgrade):

```bash
docker compose --env-file .env.production -f docker-compose.production.yml stop app
COMMIT=<previous commit> docker compose --env-file .env.production -f docker-compose.production.yml run --rm --no-deps app \
  sh -c 'cd /app/data && rm -f huddlecafe.db-wal huddlecafe.db-shm && mv huddlecafe.db.pre-<migration> huddlecafe.db'
```

Moving it means the next upgrade takes a fresh copy instead of reusing this old
one. Data written after the upgrade is lost by this restore, including access
changes: redo any member removals, invite-code rotations and demotions made since
then. Starting the previous image without restoring keeps the newer schema; for
example, after migration `0002` the old code would write the legacy `member`
role again. The new code reads such rows as `user`; to clean them up after
rolling forward again, run
`UPDATE workspace_members SET role = 'user' WHERE role = 'member';`.

Migration `0020` rebuilds the offices table to add checked revision columns,
keeping every existing column, index and child row, and adds the room extension
and stopwatch tables. The previous image can still read and write its ordinary
office columns on the new schema; keep the added tables when rolling back. Edits
the old image makes are checked again after rolling forward. Run migrations only
through the container's normal start, never with `drizzle-kit push`.

The database file used to be called `dropin.db`. On its first start, a release
that expects `huddlecafe.db` renames an existing `dropin.db` (with its `-wal` and
`-shm` files) in the same volume before anything opens it; older backups keep
their `dropin.db.pre-*` names. To go back to a release from before the rename,
keep the current `docker-compose.production.yml` and start the previous image,
so the app still opens `huddlecafe.db`; checking out the old compose file would
point it at a `dropin.db` that no longer exists and start an empty database.
