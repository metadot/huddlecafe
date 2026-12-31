# Self-hosting Huddle Cafe

This is for the person who runs Huddle Cafe for a team: comfortable on a Linux server's
command line, with root on one server. You do not need to know Docker, Node or SQLite; the
`huddlecafe` command handles them.

Huddle Cafe runs on **one server**: the app, LiveKit (calls), Redis (LiveKit's state) and Caddy
(HTTPS) in Docker Compose. The app keeps its data in SQLite, so it runs as exactly one instance;
do not scale it out or put it behind a second server.

## What you need

| What | Details |
| --- | --- |
| One Linux server | Ubuntu 22.04, 24.04 or 26.04, or Debian 12, with at least 2 GB of memory and 20 GB of free disk. The installer checks both. |
| A public IPv4 address | LiveKit gives it to browsers for call media. |
| Two DNS names | One for the app (for example `office.example.com`) and one for calls (`livekit.office.example.com`, the installer's default). The installer shows the records to create. |
| An account with a mail provider | Resend, Postmark, SendGrid, Mailgun, Amazon SES or any SMTP server. People sign in by an emailed link, so without mail nobody can sign in. |
| Open ports | TCP 80, 443 and 7881, and UDP 7882 (UDP 443 optional). [Open ports](docs/INSTALL.md#open-ports) has the details. |

## Install

As root on the server:

```bash
curl -fsSL https://github.com/metadot/huddlecafe/releases/latest/download/install.sh | sudo bash
```

It asks for the two names, your email and your mail provider, waits until DNS points at the
server, then prints a single-use sign-in link. [Install](docs/INSTALL.md) says what each step
does and how to check the download first.

For optional self-hosted microphone recording and transcription, see the [meeting recording pilot](docs/MEETING_RECORDINGS.md).

Then, on the server:

```bash
sudo huddlecafe status        # version, containers, DNS, certificates, backups
sudo huddlecafe login-link    # a new sign-in link, when mail is not working yet
sudo huddlecafe backup        # an archive now (a nightly one runs on its own)
sudo huddlecafe update        # the latest release, rolled back on its own if it fails
```

## Operating an existing server

Use the [server CLI](docs/CLI.md) over SSH for routine administration.
The installer and CLI ship together. The operations and recovery indexes
below link to the archived public procedures.

Operators with access to the private `huddlecafe-devops` repository can find
the maintained runbooks and workstation commands in its README. With sibling
checkouts, run `make -C ../huddlecafe-devops help`.

## Task guides

| To | Read |
| --- | --- |
| Install from a script, with no questions | [Install unattended](docs/UNATTENDED-INSTALL.md) |
| Check the install works before inviting people | [Verify before inviting users](docs/INSTALL.md#verify-before-inviting-users) |
| Update to a new release | [Update with the huddlecafe command](docs/OPERATIONS.md#update-with-the-huddlecafe-command) |
| Back up, change the nightly backup's time, or fix a failed backup | [Back up with the huddlecafe command](docs/OPERATIONS.md#back-up-with-the-huddlecafe-command) |
| Restore a backup | [Restore with the huddlecafe command](docs/OPERATIONS.md#restore-with-the-huddlecafe-command) |
| Undo a restore | [Undo a restore](docs/RECOVERY.md#undo-a-restore) |
| Move to a new server, or rebuild a lost one | [Onto a new server](docs/RECOVERY.md#onto-a-new-server) |
| Recover from a command that stopped part-way (exit 11) | [A command stopped part-way](docs/RECOVERY.md#a-command-stopped-part-way-exit-11) |
| Roll back an update | [Roll back an upgrade](docs/RECOVERY.md#roll-back-an-upgrade) |
| See the status and read the logs | [Logs and status](docs/OPERATIONS.md#logs-and-status) |
| Fix mail, when sign-in links do not arrive | [Mail](docs/OPERATIONS.md#mail) |
| Find out why calls, HTTPS or the app fail | [Diagnostics](docs/OPERATIONS.md#diagnostics) |
| Look up an error code the command printed | [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) |
| Change who may sign up, and other instance settings | [Instance settings](docs/OPERATIONS.md#instance-settings) |
| Change a setting in `.env.production` | [Configuration reference](docs/CONFIGURATION.md), then `sudo huddlecafe status --env-check` |
| Rotate a secret | [Rotate secrets](docs/OPERATIONS.md#rotate-secrets) |
| Install by hand, or from a workstation (advanced) | [Install by hand](docs/MANUAL-INSTALL.md) |
| Every command and flag | [docs/CLI.md](docs/CLI.md) |
| Report a security problem | [SECURITY.md](SECURITY.md) |

Keep server details, credentials and `.env.production` out of Git.

## Moved sections

<a id="where-the-previous-runbooks-sections-went"></a>This file used to hold the whole runbook. Each of its sections is now in a task guide; a link to
an old section lands here.

| Section | Now |
| --- | --- |
| <a id="install-with-one-command"></a>Install with one command | [Install with one command](docs/INSTALL.md#install-with-one-command) |
| <a id="1-before-you-start"></a>1. Before you start | [Before you start](docs/INSTALL.md#before-you-start) |
| <a id="open-ports"></a>Open ports | [Open ports](docs/INSTALL.md#open-ports) |
| <a id="dns"></a>DNS | [DNS](docs/INSTALL.md#dns) |
| <a id="prepare-the-server"></a>Prepare the server | [Prepare the server](docs/INSTALL.md#prepare-the-server) |
| <a id="pick-one-install-method"></a>Pick one install method | [Pick one install method](docs/MANUAL-INSTALL.md#pick-one-install-method) |
| <a id="2-configure"></a>2. Configure | [Configure](docs/MANUAL-INSTALL.md#configure) |
| <a id="configuration-reference"></a>Configuration reference | [Configuration reference](docs/CONFIGURATION.md) |
| <a id="3-start"></a>3. Start | [Start](docs/MANUAL-INSTALL.md#start) |
| <a id="4-first-run"></a>4. First run | [First run](docs/INSTALL.md#first-run) |
| <a id="5-verify-before-inviting-users"></a>5. Verify before inviting users | [Verify before inviting users](docs/INSTALL.md#verify-before-inviting-users) |
| <a id="6-operate"></a>6. Operate | [Operate](docs/OPERATIONS.md) |
| <a id="what-is-stored-where"></a>What is stored where | [What is stored where](docs/OPERATIONS.md#what-is-stored-where) |
| <a id="back-up-with-the-huddlecafe-command"></a>Back up with the huddlecafe command | [Back up with the huddlecafe command](docs/OPERATIONS.md#back-up-with-the-huddlecafe-command) |
| <a id="back-up"></a>Back up | [Back up](docs/MANUAL-INSTALL.md#back-up) |
| <a id="operator-site-backups"></a>Operator site backups | [Operator site backups](docs/OPERATIONS.md#operator-site-backups) |
| <a id="restore-with-the-huddlecafe-command"></a>Restore with the huddlecafe command | [Restore with the huddlecafe command](docs/OPERATIONS.md#restore-with-the-huddlecafe-command) |
| <a id="onto-a-new-server"></a>Onto a new server | [Onto a new server](docs/RECOVERY.md#onto-a-new-server) |
| <a id="restore"></a>Restore | [Restore](docs/MANUAL-INSTALL.md#restore) |
| <a id="upgrade-checklist"></a>Upgrade checklist | [Upgrade checklist](docs/MANUAL-INSTALL.md#upgrade-checklist) |
| <a id="update-with-the-huddlecafe-command"></a>Update with the huddlecafe command | [Update with the huddlecafe command](docs/OPERATIONS.md#update-with-the-huddlecafe-command) |
| <a id="upgrade"></a>Upgrade | [Upgrade](docs/MANUAL-INSTALL.md#upgrade) |
| <a id="roll-back-an-upgrade"></a>Roll back an upgrade | [Roll back an upgrade](docs/RECOVERY.md#roll-back-an-upgrade) |
| <a id="migrations-and-rollback"></a>Migrations and rollback | [Migrations and rollback](docs/RECOVERY.md#migrations-and-rollback) |
| <a id="rotate-secrets"></a>Rotate secrets | [Rotate secrets](docs/OPERATIONS.md#rotate-secrets) |
| <a id="room-extras-turn-off-and-recover"></a>Room extras: turn off and recover | [Room extras: turn off and recover](docs/OPERATIONS.md#room-extras-turn-off-and-recover) |
| <a id="instance-settings"></a>Instance settings | [Instance settings](docs/OPERATIONS.md#instance-settings) |
| <a id="logs-and-status"></a>Logs and status | [Logs and status](docs/OPERATIONS.md#logs-and-status) |
| <a id="maintenance-page"></a>Maintenance page | [Maintenance page](docs/OPERATIONS.md#maintenance-page) |
| <a id="7-troubleshooting"></a>7. Troubleshooting | [Troubleshooting](docs/OPERATIONS.md#diagnostics) |
| <a id="people-join-a-room-but-nobody-hears-or-sees-anyone"></a>People join a room but nobody hears or sees anyone | [People join a room but nobody hears or sees anyone](docs/OPERATIONS.md#people-join-a-room-but-nobody-hears-or-sees-anyone) |
| <a id="the-browser-shows-a-certificate-error"></a>The browser shows a certificate error | [The browser shows a certificate error](docs/OPERATIONS.md#the-browser-shows-a-certificate-error) |
| <a id="no-magic-link-arrives"></a>No magic link arrives | [No magic link arrives](docs/OPERATIONS.md#no-magic-link-arrives) |
| <a id="a-502-and-the-app-container-keeps-restarting"></a>A 502, and the app container keeps restarting | [A 502, and the app container keeps restarting](docs/OPERATIONS.md#a-502-and-the-app-container-keeps-restarting) |
| <a id="the-build-fails"></a>The build fails | [The build fails](docs/MANUAL-INSTALL.md#the-build-fails) |
| <a id="failed-to-find-server-action-in-the-app-log"></a>"Failed to find Server Action" in the app log | [Failed to find Server Action in the app log](docs/OPERATIONS.md#failed-to-find-server-action-in-the-app-log) |
| <a id="calls-on-restrictive-networks-turn"></a>Calls on restrictive networks (TURN) | [Calls on restrictive networks (TURN)](docs/INSTALL.md#calls-on-restrictive-networks-turn) |
| <a id="8-deploy-from-a-workstation"></a>8. Deploy from a workstation (removed: update with the huddlecafe command) | [From your workstation](docs/OPERATIONS.md#from-your-workstation) |
| <a id="private-operator-api-operations"></a>Private operator API operations | [Private operator API operations](docs/ADMIN_API.md#private-operator-api-operations) |
| <a id="operator-api-errors"></a>Operator API errors | [Operator API errors](docs/ADMIN_API.md#operator-api-errors) |
| <a id="public-legal-and-contact-metadata"></a>Public legal and contact metadata | [Public legal and contact metadata](docs/OPERATIONS.md#public-legal-and-contact-metadata) |
| <a id="full-workspace-owner-summaries"></a>Full-workspace owner summaries | [Full-workspace owner summaries](docs/OPERATIONS.md#full-workspace-owner-summaries) |
| Each operator API error code | <a id="ADMIN_API_UNAUTHORIZED"></a>[ADMIN_API_UNAUTHORIZED](docs/ADMIN_API.md#ADMIN_API_UNAUTHORIZED), <a id="ADMIN_API_READ_ONLY"></a>[ADMIN_API_READ_ONLY](docs/ADMIN_API.md#ADMIN_API_READ_ONLY), <a id="X_ACTOR_MISSING"></a>[X_ACTOR_MISSING](docs/ADMIN_API.md#X_ACTOR_MISSING), <a id="INVALID_FIELD"></a>[INVALID_FIELD](docs/ADMIN_API.md#INVALID_FIELD), <a id="NOTICE_TOO_LONG"></a>[NOTICE_TOO_LONG](docs/ADMIN_API.md#NOTICE_TOO_LONG), <a id="INVALID_CURSOR"></a>[INVALID_CURSOR](docs/ADMIN_API.md#INVALID_CURSOR), <a id="HISTORY_DIVERGED"></a>[HISTORY_DIVERGED](docs/ADMIN_API.md#HISTORY_DIVERGED), <a id="HISTORY_GAP"></a>[HISTORY_GAP](docs/ADMIN_API.md#HISTORY_GAP), <a id="HISTORY_BOUNDARY_UNCERTAIN"></a>[HISTORY_BOUNDARY_UNCERTAIN](docs/ADMIN_API.md#HISTORY_BOUNDARY_UNCERTAIN), <a id="HISTORY_UNAVAILABLE"></a>[HISTORY_UNAVAILABLE](docs/ADMIN_API.md#HISTORY_UNAVAILABLE), <a id="HISTORY_NOT_YET_CREATED"></a>[HISTORY_NOT_YET_CREATED](docs/ADMIN_API.md#HISTORY_NOT_YET_CREATED), <a id="WORKSPACE_CHANGED"></a>[WORKSPACE_CHANGED](docs/ADMIN_API.md#WORKSPACE_CHANGED), <a id="INVALID_JSON"></a>[INVALID_JSON](docs/ADMIN_API.md#INVALID_JSON), <a id="UNSUPPORTED_MEDIA_TYPE"></a>[UNSUPPORTED_MEDIA_TYPE](docs/ADMIN_API.md#UNSUPPORTED_MEDIA_TYPE), <a id="REQUEST_TOO_LARGE"></a>[REQUEST_TOO_LARGE](docs/ADMIN_API.md#REQUEST_TOO_LARGE), <a id="METHOD_NOT_ALLOWED"></a>[METHOD_NOT_ALLOWED](docs/ADMIN_API.md#METHOD_NOT_ALLOWED), <a id="ADMIN_API_NOT_FOUND"></a>[ADMIN_API_NOT_FOUND](docs/ADMIN_API.md#ADMIN_API_NOT_FOUND), <a id="WORKSPACE_NOT_FOUND"></a>[WORKSPACE_NOT_FOUND](docs/ADMIN_API.md#WORKSPACE_NOT_FOUND), <a id="ACCOUNT_NOT_FOUND"></a>[ACCOUNT_NOT_FOUND](docs/ADMIN_API.md#ACCOUNT_NOT_FOUND), <a id="OWNER_PROTECTED"></a>[OWNER_PROTECTED](docs/ADMIN_API.md#OWNER_PROTECTED), <a id="ADMIN_PROTECTED"></a>[ADMIN_PROTECTED](docs/ADMIN_API.md#ADMIN_PROTECTED), <a id="LAST_ADMIN"></a>[LAST_ADMIN](docs/ADMIN_API.md#LAST_ADMIN), <a id="RATE_LIMITED"></a>[RATE_LIMITED](docs/ADMIN_API.md#RATE_LIMITED), <a id="ADMIN_API_INTERNAL_ERROR"></a>[ADMIN_API_INTERNAL_ERROR](docs/ADMIN_API.md#ADMIN_API_INTERNAL_ERROR), <a id="UNAUTHENTICATED"></a>[UNAUTHENTICATED](docs/ADMIN_API.md#UNAUTHENTICATED), <a id="ROOM_REQUIRED"></a>[ROOM_REQUIRED](docs/ADMIN_API.md#ROOM_REQUIRED), <a id="WORKSPACE_ACCESS_DENIED"></a>[WORKSPACE_ACCESS_DENIED](docs/ADMIN_API.md#WORKSPACE_ACCESS_DENIED), <a id="DOOR_CLOSED"></a>[DOOR_CLOSED](docs/ADMIN_API.md#DOOR_CLOSED), <a id="KNOCK_REQUIRED"></a>[KNOCK_REQUIRED](docs/ADMIN_API.md#KNOCK_REQUIRED), <a id="WORKSPACE_SUSPENDED"></a>[WORKSPACE_SUSPENDED](docs/ADMIN_API.md#WORKSPACE_SUSPENDED), <a id="ROOMS_CLOSED"></a>[ROOMS_CLOSED](docs/ADMIN_API.md#ROOMS_CLOSED), <a id="AT_CAPACITY"></a>[AT_CAPACITY](docs/ADMIN_API.md#AT_CAPACITY), <a id="LIVEKIT_NOT_CONFIGURED"></a>[LIVEKIT_NOT_CONFIGURED](docs/ADMIN_API.md#LIVEKIT_NOT_CONFIGURED), <a id="LIVEKIT_REQUEST_FAILED"></a>[LIVEKIT_REQUEST_FAILED](docs/ADMIN_API.md#LIVEKIT_REQUEST_FAILED), <a id="TOKEN_GENERATION_FAILED"></a>[TOKEN_GENERATION_FAILED](docs/ADMIN_API.md#TOKEN_GENERATION_FAILED), <a id="PARTICIPANTS_READ_FAILED"></a>[PARTICIPANTS_READ_FAILED](docs/ADMIN_API.md#PARTICIPANTS_READ_FAILED), <a id="WORKSPACE_STATE_UNAVAILABLE"></a>[WORKSPACE_STATE_UNAVAILABLE](docs/ADMIN_API.md#WORKSPACE_STATE_UNAVAILABLE), <a id="UPLOAD_QUOTA_EXCEEDED"></a>[UPLOAD_QUOTA_EXCEEDED](docs/ADMIN_API.md#UPLOAD_QUOTA_EXCEEDED), <a id="SETTINGS_HANDOFF_FAILED"></a>[SETTINGS_HANDOFF_FAILED](docs/ADMIN_API.md#SETTINGS_HANDOFF_FAILED), <a id="SIGNIN_VERIFY_FAILED"></a>[SIGNIN_VERIFY_FAILED](docs/ADMIN_API.md#SIGNIN_VERIFY_FAILED) |
