# Install Huddle Cafe

The installer sets up Huddle Cafe on one server from the published release, in one command.
This guide says what it does and what it needs, then how to check the install before you invite
anyone. To install from a script, see [Install unattended](UNATTENDED-INSTALL.md); to set up by
hand, [Install by hand](MANUAL-INSTALL.md).

## Install with one command

The installer runs from the 0.2.0 release on. Until that release is published, the download
below fails: install by hand ([Install by hand](MANUAL-INSTALL.md)).

Start with a fresh server running Ubuntu 22.04, 24.04 or 26.04, or Debian 12.
You need a public IPv4 address, two DNS names you control and an account with
a mail provider. Run this command on the server with root privileges.

```bash
curl -fsSL https://github.com/metadot/huddlecafe/releases/latest/download/install.sh | sudo bash
```

For a provisioning script, with no questions asked, see [Install unattended](UNATTENDED-INSTALL.md).

The download checks every release file against the release's `SHA256SUMS`, then
installs the `huddlecafe` command and runs `huddlecafe install`, which:

1. checks the server (system, memory, disk, the ports below) before changing
   anything, and installs Docker from Docker's repository when it is missing;
2. sets Docker's `daemon.json` (it shows the change and asks, since it restarts
   Docker) and the UDP buffers LiveKit needs;
3. asks for the two names and shows the DNS records and firewall rule to create
   in your provider's control panel, then waits until both names point here;
4. asks for your email (the first admin) and your mail provider (Resend,
   Postmark, SendGrid, Mailgun, Amazon SES or any SMTP server), and sends you a
   test email;
5. writes the install to `/opt/huddlecafe`, starts it, waits until it answers
   over HTTPS, and prints a single-use sign-in link and the page that tests
   calls from your browser (`/admin#calls`).

When you choose a mail provider, the terminal shows links to its setup pages
before asking for credentials. Try Ctrl+click or Cmd+click, or copy the URL
into your browser. For **other**, use your own provider’s SMTP settings.

To set up a server from a `huddlecafe backup` archive instead, see
[Onto a new server](RECOVERY.md#onto-a-new-server).

To read the download first, fetch `install.sh` and `SHA256SUMS` from the
release, check them with `sha256sum -c SHA256SUMS --ignore-missing`, then run
`sudo bash install.sh`. Every error the installer prints has an entry in
[docs/TROUBLESHOOTING.md](TROUBLESHOOTING.md).

Keep your own server's details out of the repository. `.env.production`,
`Makefile.local` and `PRODUCTION.local.md` are gitignored for that reason.

## Before you start

You need:

| What | Details |
| --- | --- |
| One Linux server | Ubuntu 22.04, 24.04 or 26.04, or Debian 12, with at least 2 GB of memory and 20 GB of free disk (the installer checks both). Building the app image yourself ([Install by hand](MANUAL-INSTALL.md)) needs more: 4 vCPU and 8 GB. |
| Docker Engine and Compose 2.17 or later | The installer installs them from Docker's own repository when they are missing. By hand: [Docker's instructions](https://docs.docker.com/engine/install/); `docker compose version` must show 2.17 or later. |
| A public IPv4 address | Required. LiveKit advertises it to browsers for call media. |
| Two DNS names | `A` records for the app (for example `office.example.com`) and for LiveKit (`livekit.office.example.com`), both pointing at the server. |
| An SMTP relay | Any provider that will send mail for your domain. Sign-in is by emailed magic link, so without mail nobody can sign in. |
| Open ports | See below. |

### Open ports

Open only what the stack needs:

- **TCP 22** from your administrative addresses only, never the whole internet.
- **TCP 80 and 443**, public, for Caddy: HTTPS, and the certificate challenge.
- **TCP 7881** and **UDP 7882**, public, for LiveKit media. LiveKit sends all
  UDP media over that one port (`rtc.udp_port` in `livekit.production.yaml`)
  and falls back to TCP 7881 when UDP is blocked.
- **UDP 443**, optional, for HTTP/3.

Port 7880 (LiveKit's API) and port 3000 (the app) must not be public: Caddy
proxies both, and the compose file binds the app to `127.0.0.1` only.

Put the firewall outside the host, at your hosting provider, where you can. Ports
Docker publishes bypass a host firewall such as `ufw`. If the server shares a
provider firewall with other servers, an edit there affects all of them.

### DNS

Create both `A` records before the first start. Caddy asks for HTTPS
certificates as soon as it starts, and the certificate authority checks that each
name resolves to this server and answers on port 80 or 443. Confirm from your
workstation:

```bash
dig +short office.example.com A
dig +short livekit.office.example.com A
```

Both must print the server's public IPv4 address. If a name still resolves to an
old address, a resolver cached the earlier answer: wait for its TTL or flush your
local DNS cache. Do not add `AAAA` records until IPv6 has been configured and
tested end to end on the server; a browser that prefers IPv6 will try it first.

### Prepare the server

Connect over SSH with a key, and on the first connection confirm the host key
fingerprint against the one your provider shows. If it shows none, read it from
the provider's web console with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`
and compare.

The installer does the three steps below for you (it shows the `daemon.json` change and asks
first, since it restarts Docker). On a server set up by hand, do them yourself, as root:

1. Install Docker Engine and the Compose plugin from Docker's repository, and Git.
2. Write `/etc/docker/daemon.json` so published ports are handled by iptables
   alone (no `docker-proxy` process per port) and container logs are capped:

   ```json
   {
     "userland-proxy": false,
     "log-driver": "local",
     "log-opts": { "max-size": "20m", "max-file": "5" }
   }
   ```

   Then `systemctl restart docker`.
3. Raise the UDP buffers LiveKit asks for. Write `/etc/sysctl.d/90-livekit.conf`:

   ```
   net.core.rmem_max=5242880
   net.core.wmem_max=5242880
   ```

   Then `sysctl --system`.

Keep LiveKit on its single UDP port. Publishing a wide port range makes Docker
create one iptables rule per port, and a range of ten thousand ports slows every
start by many minutes.

Never copy private SSH keys or cloud credentials onto the server; nothing here
needs them.

## First run

1. Open `https://office.example.com` (your `APP_DOMAIN`). Sign-in is public; no
   shared site password is required.
2. Enter your email address (one you listed in `INSTANCE_ADMINS`) and open the
   magic link that arrives. Instance admins can open an account even when
   ordinary sign-up is invite only.
3. On **Set up your team’s office**, enter your company or team name and choose
   **Create workspace**. You own the workspace. It starts with your personal
   office and a Common Room where anyone on your team can drop in to talk.
   On a new install, only instance admins can create workspaces.
4. Copy the **Invite link** in your new workspace and send it to a teammate.
   You can also use **Invite by email**.

Who may open an account is the install's sign-up policy, set on the Instance
settings page in the account menu ([Instance settings](OPERATIONS.md#instance-settings)).
New installs start invite only. Making the sign-in page public does not open
sign-up: requests and magic-link redemption both enforce the current policy. Where workspace creation is open to everyone (an
upgraded install keeps it so) an account can also create a workspace of its own.
People join a workspace through its current invite link. Owners and admins
manage that link and whether new members receive a personal room.

## Verify before inviting users

1. Check that the running build is the one you started:

   ```bash
   curl -s https://office.example.com/api/health
   ```

   It answers `{"ok":true,"version":"…","commit":"…"}` without signing in; the version and commit must be the ones `sudo huddlecafe status` names (on an install made by hand, `git rev-parse HEAD`). A `503` with
   `"ok":false` means the app is up but the database did not answer: read the
   app log. A `200` that adds `"status":"degraded"` means the app runs but needs
   you: the app log names why, and so does `scripts/health-detail.mjs`
   ([Logs and status](OPERATIONS.md#logs-and-status)); [Instance settings](OPERATIONS.md#instance-settings) says
   what to do.
2. Request a magic link. Confirm it arrives and returns to the correct hostname.
3. Sign in from a second device **on a different network** (a phone on mobile
   data will do) and join the same room. Test microphone, camera, reconnecting,
   and leaving and rejoining. Two browsers on one machine or one office network
   can hide a blocked port that someone elsewhere will hit.
4. Confirm the call uses UDP 7882. First, as an instance admin, open `/admin#calls`
   from that second network and press **Test my connection**. It checks that the
   call service, UDP 7882 and TCP 7881 can each be reached from there, and names the
   port to open when one is blocked. It makes its own connections, so it does not
   show which path a real call took. For that, in Chrome, open `chrome://webrtc-internals`
   during the call: the selected candidate pair should name your server's address,
   port 7882, protocol `udp`. Port 7881 over `tcp` means UDP is blocked: calls
   still work, with more delay and worse quality under loss. Confirm the browser
   connects to `wss://<LIVEKIT_DOMAIN>` and the LiveKit log shows no repeated
   connection or ICE failures.
5. Confirm the app is still usable after a restart, and that the data survives it.
   Restart the server (`sudo reboot`), then sign in again and run `sudo huddlecafe status`:
   everything comes back on its own. On an install made by hand, also rebuild and check
   again, from the install directory (`REVISION` holds the commit on an install made with
   the former `make deploy`, which has no Git checkout; a `COMMIT` already set wins over
   `REVISION`):

   ```bash
   docker compose --env-file .env.production -f docker-compose.production.yml restart
   COMMIT=${COMMIT:-$(cat REVISION 2>/dev/null || git rev-parse HEAD)} docker compose --env-file .env.production -f docker-compose.production.yml up -d --wait --build
   ```
6. Turn on **Message notifications** under **Your settings → Notifications**,
   then close every Huddle Cafe tab and app window and wait two minutes: while a
   tab still counts as present, a message makes a sound in it instead of a
   notification. Then have someone send you a direct message. A system
   notification should arrive, and clicking it should open the conversation.
   **Send test notification** on the same page reuses one notification, so on
   macOS clear the first from Notification Center before trying it again.
7. Join a call in desktop Chrome and hover the sound-wave button beside the
   microphone in the bottom-left user bar: its tooltip should read "On." and
   the wave turn green with a sparkle within a few seconds (the first call
   downloads about 12 MB). In DevTools → Network, the three DeepFilterNet3 files
   (`deepfilternet-worklet-processor.*.js`, `df_bg.*.wasm`,
   `DeepFilterNet3_onnx.tar.*.gz`) must load from `https://<APP_DOMAIN>/_next/static/media/`
   with `Cache-Control: public, max-age=31536000, immutable`, and nothing may
   load from another origin. From the command line, check the headers with
   `curl -sI https://<APP_DOMAIN>/_next/static/media/<file>` using a name from
   the Network panel.

   A tab left open across an upgrade still asks for the old hashed file names,
   so its next call shows "Couldn't start noise suppression… Reload the page"
   and falls back to the browser's own filter. Reloading fixes it. Nothing on
   the server needs changing. See [docs/NOISE_SUPPRESSION.md](NOISE_SUPPRESSION.md).

## Calls on restrictive networks (TURN)

The ports above carry calls for most networks. Some corporate networks block all
UDP and every TCP port but 443, and then a browser there cannot reach LiveKit at
all. If tests from such a network fail, add a TURN/TLS endpoint: copy
`livekit.production.yaml` to `livekit.local.yaml`, set
`LIVEKIT_CONFIG=./livekit.local.yaml` in `.env.production`, configure LiveKit's
TURN server or an external one in that file (see LiveKit's documentation), open
the ports it uses in the firewall, and start with the usual command. Add TURN
only when user tests show it is needed.
