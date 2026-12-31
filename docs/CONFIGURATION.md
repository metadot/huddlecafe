# Configuration reference

Every variable `.env.production.example` and `docker-compose.production.yml`
use. The settings live in `.env.production` in the install directory.

On an install made with the installer, edit that file, then run
`sudo huddlecafe status --env-check`: it checks the file, restarts what reads the changed
settings, and puts the earlier settings back if the app does not come up with the new ones
([Mail](OPERATIONS.md#mail) has the details). The one build-time value, `COMMIT`, comes with
the release's image there, and `LIVEKIT_IMAGE`, `CADDY_IMAGE` and `REDIS_IMAGE` are not read
either: the release pins every image by digest. To run another image there, set
`HUDDLECAFE_APP_IMAGE`, `HUDDLECAFE_LIVEKIT_IMAGE`, `HUDDLECAFE_CADDY_IMAGE` or
`HUDDLECAFE_REDIS_IMAGE` in `/etc/huddlecafe/install.conf` (`sudo huddlecafe status` warns that
it is not the release's, and `huddlecafe update` refuses until it is removed,
[HC_UPDATE_OVERRIDE](TROUBLESHOOTING.md#hc_update_override)); the usual way to a newer image is
the next release.

On an install made by hand ([Install by hand](MANUAL-INSTALL.md)), a build-time value is
compiled into the image: after changing it, start with
`--build` added, because an image already built for this commit is reused as it
is:

```bash
COMMIT=$(git rev-parse HEAD) docker compose --env-file .env.production -f docker-compose.production.yml up -d --wait --build
```

For a run-time value the usual start command ([Start](MANUAL-INSTALL.md#start)) recreates
the containers that read it. Restarting the containers does not re-read
`.env.production`.

| Variable | Required | Default | Build or run time | Effect |
| --- | --- | --- | --- | --- |
| `APP_DOMAIN` | Yes | none | Run time (Caddy and app) | The name people open. Caddy gets its certificate and proxies it to the app. The app's address in magic links, invite links and emails is `https://` plus this name (Compose passes it as `APP_URL`). |
| `LIVEKIT_DOMAIN` | Yes | none | Run time (Caddy and app) | The name browsers reach LiveKit on. Caddy gets its certificate and proxies it to LiveKit's port 7880. Browsers connect for calls to `wss://` plus this name (Compose passes it as `LIVEKIT_URL`). |
| `LIVEKIT_IMAGE` | Yes | none | Run time | The LiveKit server image. Pin a version: an upgrade of LiveKit should be a change you test, not a side effect of a restart. On an install made with the installer this is not read (see above). |
| `CADDY_IMAGE` | No | the Caddy version pinned by digest in `release.base.json` | Run time | Overrides the Caddy image. Pin a version or digest you have tested. On an install made with the installer this is not read (see above). |
| `HUDDLECAFE_CADDY_GLOBAL` | No | empty | Run time (Caddy) | Not for real installs: the project's CI job sets it to `local_certs` so Caddy issues its own certificates on a test runner. Leave it unset; Caddy then gets public certificates by itself. `huddlecafe` refuses it without the CI harness. |
| `REDIS_IMAGE` | No | the Redis version pinned by digest in `release.base.json` | Run time | Overrides the Redis image LiveKit uses. Pin a version or digest you have tested. On an install made with the installer this is not read (see above). |
| `LIVEKIT_API_KEY` | Yes | none | Run time (app and LiveKit) | The key the app signs call tokens with and LiveKit accepts. Example and development values stop the app from starting. |
| `LIVEKIT_API_SECRET` | Yes | none | Run time (app and LiveKit) | The secret for that key. Example and development values stop the app from starting. |
| `SMTP_HOST` | Yes | none | Run time | The mail relay that sends magic links, sign-up refusal emails and email invites. |
| `SMTP_PORT` | No | `587` | Run time | The relay's port. Anything but a port number stops the deploy (`PROD_ENV_SMTP_PORT`); a container started without the check still starts, with a warning, but sends no mail until it is fixed. |
| `SMTP_SECURE` | No | empty (port 465: `tls`; other ports: like `false`) | Run time | `starttls` requires the connection to upgrade with STARTTLS (port 587) and sends nothing otherwise. `tls` uses TLS from the first byte, which port 465 needs. `none` uses no TLS at all, for a relay on a private network only (the check warns). The older `false` upgrades with STARTTLS when the relay offers it, and `true` is `tls`. `tls`, `starttls` and `none` may be written in any case, `true` and `false` only in lower case. Any other value stops the deploy (`PROD_ENV_SMTP_SECURE`); a container started without the check still starts, with a warning, but sends no mail until it is fixed. The check also warns when STARTTLS is left optional (unset or `false` on a port other than 465) and when the port and mode disagree. Certificates are always verified. |
| `SMTP_USER` | No | empty | Run time | The relay user name. Set it and `SMTP_PASSWORD` together or neither: one without the other makes every email fail. |
| `SMTP_PASSWORD` | No | empty | Run time | The relay password or API key. |
| `SMTP_FROM` | Yes | none | Run time | The sender address, bare (the app adds the name "Huddle Cafe"). Use a domain your relay has verified. |
| `GATE_PASSWORD` | No; retired | ignored | Run time, compatibility release only | Remove this from `.env.production`. A leftover value prints a value-free removal notice and has no effect on access. See the [upgrade checklist](MANUAL-INSTALL.md#upgrade-checklist). |
| `INSTANCE_ADMINS` | Yes | none | Run time | The sign-in addresses of the people who run this install, comma-separated (case and spaces don't matter). On a new install only instance admins create workspaces ([Instance settings](OPERATIONS.md#instance-settings)). With no value Compose refuses to start; an empty list, something that is not an address, an address on a reserved domain such as `.local` or `example.org` (no mail reaches it), or the example's address stops the app (`error[PROD_ENV_INSTANCE_ADMINS]`). The start log counts them and how many already have an account (`instance admins: 1 (env, 1 with an account), 0 (stored)`), never naming them: a listed address with no account after you have signed in is a typo. |
| `HUDDLECAFE_CANDIDATE` | No | empty | Run time | Set to `1` only by an update, for the new version it checks behind the maintenance page before switching over: that copy sends no mail (queued mail goes out from the version that is kept) and runs neither the call-access sweep, deleted-room recovery nor the refusal digest. Never set it yourself: the check refuses it (`PROD_ENV_CANDIDATE`). |
| `MEETING_RECORDING_WORKSPACE_ID` | No | off | Run time | Enables microphone recording in one workspace by ID. See [recorder setup](MEETING_RECORDINGS.md). |
| `MEETING_RECORDING_WORKER_SECRET` | With recording | none | Run time | Dedicated bearer credential shared only with the recorder. Generate it with `openssl rand -hex 32`. |
| `MEETING_WHISPER_MODEL` | With the recording overlay | none | Run time | Absolute directory containing a local faster-whisper model, mounted read-only in the recorder. |
| `ADMIN_API_TOKEN` | No | off | Run time | Private full operator credential, at least 32 characters. Empty disables every method under /api/admin. |
| `ADMIN_API_READ_TOKEN` | No | none | Run time | Distinct optional read-only credential, at least 32 characters; alone does not enable the API. |
| `MAX_CONCURRENT_PARTICIPANTS` | No | no limit | Run time | Positive integer or empty; deduplicated active accounts install-wide, five-second capacity window. |
| `WORKSPACE_UPLOAD_QUOTA_MB` | No | no quota | Run time | Positive integer or empty; inherited attached-image quota when workspace entitlement is null. Retained soft-deleted images count. |
| `WORKSPACE_SETTINGS_LINK_LABEL` | Paired | none | Run time | Owner-only external settings label (max 80 characters); requires the URL. |
| `WORKSPACE_SETTINGS_LINK_URL` | Paired | none | Run time | HTTPS URL with exactly one whole path segment/query value {workspaceId}, no credentials/fragment; requires the label. |
| `WORKSPACE_SETTINGS_LINK_SECRET` | No | none | Run time | At least 32 characters; requires settings label/URL; signs the five-minute handoff. |
| `MAX_WORKSPACES_PER_ACCOUNT` | No | no limit | Run time | An account that already owns this many workspaces cannot create another (a suspended workspace does not count, one whose rooms are closed does, and handing a workspace over is not limited). Empty means no limit, and instance admins are never limited. Anything but a whole number above zero stops the app (`error[PROD_ENV_LIMIT]`). |
| `SIGNUP_DAILY_LIMIT` | No | no limit | Run time | New accounts per day (midnight to midnight UTC) that do not join through an invite, so a team's own colleagues are never turned away; an invite counts only when its workspace has a sign-up cap of its own. Under open sign-up no single domain may take more than a fifth of it (large mail providers such as gmail.com are exempt, and so are the allowed domains). Instance admins are never counted. Past it, a sign-in request gets an email saying sign-up is full today. Empty means no limit; anything but a whole number above zero stops the app (`error[PROD_ENV_LIMIT]`). |
| `REFUSAL_EMAIL_HOURLY_CAP` | No | 100 | Run time | How many refusal emails (sign-up limited, invite no longer valid, full today, account deactivated) the app queues per hour; past it the request still answers the same and no email goes out, and the app logs `signup_refusal_mail_capped` at most once an hour. Anything but a whole number above zero stops the app (`error[PROD_ENV_LIMIT]`). |
| `EMAIL_HOURLY_BUDGET` | No | 500 | Run time | Invite and notification mail the whole install queues per hour, counted from the mail queue so a restart does not reset it. Past it, invites are not sent and the sender is told when to try again (`INVITE_BUDGET_INSTALL`); sign-in links have their own limits. Each account also sends at most 30 invites in any 24 hours, and an account younger than a day on an open install at most 5 (`src/lib/limits.ts`); instance admins have no per-account limit. The day-one limit applies only under `open`: on an invite-only or domains install, an account opened through an invite can send 30 on its first day. The budget is one pool for every account, so many accounts can use it up; past it everyone, instance admins included, is told when to try again. Anything but a whole number above zero stops the app (`error[PROD_ENV_LIMIT]`). |
| `ROOM_EXTENSIONS_ENABLED` | No | `true` | Run time | `false` turns room extras off and keeps everyone's saved choices. Any other value, empty included, also turns them off and logs a warning once. |
| `GRAVATAR_ENABLED` | No | `true` | Run time | Profile pictures fall back to Gravatar, which sends a hash of each shown email address from every viewer's browser to gravatar.com. `false` never asks; any other value, empty included, also turns it off and logs a warning once. |
| `SOURCE_CODE_URL` | No | the public repository | Run time | Where the "Source code" link in Your settings points. Huddle Cafe is under the AGPL-3.0: if you run a modified copy, set it to where your modified source is published, so the people using your copy can get it. It must be an http(s) address without credentials, a query string or a fragment: the link is shown before sign-in, and the environment check refuses anything else. |
| `TERMS_URL` | No | empty | Run time | Optional absolute HTTPS Terms URL, paired with `PRIVACY_URL`. No credentials or controls; paths, query strings and fragments are retained. Invalid or partial pairs warn and hide the entire legal line. |
| `PRIVACY_URL` | No | empty | Run time | Optional absolute HTTPS Privacy URL, paired with `TERMS_URL`. Both unset is silent. See [Public legal and contact metadata](OPERATIONS.md#public-legal-and-contact-metadata). |
| `ABUSE_CONTACT` | No | empty | Run time | Optional public plain text contact, at most 280 Unicode characters. Whitespace is collapsed; invalid values warn and are hidden. Never put a private address here. |
| `VAPID_PUBLIC_KEY` | No | empty | Run time | Push notification keys. Leave both empty and the app makes a pair and keeps it in `vapid.json` on the `app_data` volume. Set both only to manage the pair yourself; setting one turns notifications off. |
| `VAPID_PRIVATE_KEY` | No | empty | Run time | The private half of that pair. |
| `VAPID_SUBJECT` | No | `mailto:` plus `SMTP_FROM` | Run time | How push services reach whoever runs the server: a `mailto:` or `https:` URL. |
| `LIVEKIT_CONFIG` | No | `./livekit.production.yaml` | Run time (LiveKit) | The LiveKit configuration file Compose mounts. Point it at your own copy (for example `./livekit.local.yaml`) to add STUN or TURN servers without editing a tracked file. The environment check refuses a path that is not a file. |
| `COMMIT` | Always, on the command line | `latest` (image tag), `unknown` (reported commit) | Build time | Not set in `.env.production`. `COMMIT=$(git rev-parse HEAD)` tags the app image `huddlecafe-app:<commit>`, which `/api/health` and the app's first log line report. A new commit builds a new image and leaves the previous one for a rollback. Without it every release would share the `latest` image and an upgrade would start the old code. On an install made with the installer this is not read (see above). |

The suspended-workspace contact defaults to the sign-up contact in Instance settings.
The sanitized runtime `ABUSE_CONTACT` overrides it when configured; the shipped
Compose file forwards that variable. It is plain public text, with whitespace
collapsed and invalid values hidden. If neither contact is set, members see no contact.

The compose file also sets three values you do not configure: `NODE_ENV`
(`production`), `DATABASE_PATH` (`/app/data/huddlecafe.db`, on the `app_data`
volume) and `LIVEKIT_HOST` (`http://livekit:7880`, inside the Compose network).
Caddy and Redis are pinned to tested versions by digest (the same pins as
`release.base.json`); `CADDY_IMAGE` and `REDIS_IMAGE` override them.
