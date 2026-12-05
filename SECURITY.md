# Security policy

## Reporting a vulnerability

Report it privately. Do not open a public issue, pull request or discussion for it.

1. Use GitHub's private vulnerability reporting: open the repository's **Security** tab and
   click **Report a vulnerability**, or go straight to
   <https://github.com/metadot/huddlecafe/security/advisories/new>. Only the maintainers see
   the report.
2. If you cannot use GitHub, email Daniel Guermeur (daniel@metadot.com).

## What to include

- The version or commit you found it in. A running server answers both at `/api/health`, and
  the app container logs `Huddle Cafe <version> (commit <sha>)` when it starts. From a clone,
  `git rev-parse --short HEAD` gives the commit.
- How you run it: `make dev`, the installer or the Docker Compose stack in
  [PRODUCTION.md](PRODUCTION.md), or something else.
- What an attacker can do, and what they need first (an account, workspace membership, an
  admin role, nothing at all).
- The steps that reproduce it, and a proof of concept if you have one.
- Whether anyone else knows about it, and whether you plan to publish it, and when.

Remove passwords, keys, tokens, session cookies and real hostnames from anything you send.

## What happens next

Metadot handles security reports. You will hear whether the report was reproduced, and,
when it is fixed, which release carries the fix. A fix ships with a GitHub security advisory
that credits you, unless you ask not to be named.

## Supported versions

Only the latest minor release gets security fixes, as a new patch
release of it (while 0.2 is the latest, a fix ships as 0.2.x). Older minor releases get none:
the fix for you is to update.

| Version | Security fixes |
| --- | --- |
| The latest minor release (its newest patch) | Yes |
| Any older minor release | No |

Fixes are announced as [GitHub security advisories](https://github.com/metadot/huddlecafe/security/advisories)
on the repository, beside the release that carries them. To hear about them, watch the
repository for security alerts (**Watch → Custom → Security alerts**), or for releases.

## What the operator looks after

A self-hosted install is yours to keep safe. The project ships the fixes; on your server:

- **Update** when a release carries a security fix: `sudo huddlecafe update`
  ([docs/OPERATIONS.md](docs/OPERATIONS.md#update-with-the-huddlecafe-command)).
- **Keep the server itself updated**: the operating system, Docker and anything else you run
  on it.
- **Keep the firewall to the ports the stack needs**, with SSH open only to your own
  addresses ([Open ports](docs/INSTALL.md#open-ports)).
- **Keep the secrets secret**: `.env.production`, the backup archives (which hold every secret
  of the install) and the SMTP account. Rotate a secret after it is exposed
  ([Rotate secrets](docs/OPERATIONS.md#rotate-secrets)).
- **Keep backups off the server**, so a lost or compromised server is not also the loss of its
  data. On an install made with the installer, set `BACKUP_COPY_TO` and every
  `huddlecafe backup`, the nightly one included, is copied to another server; the archive an
  update writes first stays on this one, so run `sudo huddlecafe backup` before an update for an
  off-server copy of that moment
  ([Back up with the huddlecafe command](docs/OPERATIONS.md#back-up-with-the-huddlecafe-command)).
  On an install made by hand, the backup script writes a local archive only: copy each one off
  the server yourself ([Back up](docs/MANUAL-INSTALL.md#back-up)).

## Things that are not vulnerabilities

- **Development mode is not a server.** `make dev` has no site gate and one-click sign-in as
  the seeded admin. It listens on this machine only by default; opening it to a network with
  `DEV_HOST=0.0.0.0` exposes all of that by design.
- **Public sign-in is intentional.** Account creation follows Instance settings; sessions and
  workspace membership protect data. `/api/health` is a public, minimal liveness probe.
- **Your own server.** The TLS setup, firewall, SMTP account and LiveKit deployment in a
  self-hosted install are the operator's. Report a flaw in LiveKit, Caddy or another upstream
  project to that project.

## Private operator API

`ADMIN_API_TOKEN` grants installation-wide authority, including deletion. It is unrelated to
browser sessions or workspace roles. A distinct read credential cannot write; X-Actor is
only an asserted audit label. Keep both credentials private and rotate them after exposure.

The shipped Caddy configuration rejects `/api/admin`, its descendants and normalized variants.
The app's published port binds only to loopback. Host processes can reach `127.0.0.1:3000`;
trusted Compose peers can reach `app:3000`. These remain privileged network surfaces. Custom
proxies must preserve the deny rule, and container networks/host access must be controlled.
Do not publish the app port on wildcard/public interfaces. Compose preflight validates published
host bindings; the container start check cannot inspect host network metadata.

See [Admin API](docs/ADMIN_API.md) for authentication, signed-handoff privacy and recovery.
