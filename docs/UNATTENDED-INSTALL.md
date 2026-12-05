# Install Huddle Cafe unattended

The same install as [Install](INSTALL.md), from a provisioning script: every answer is a flag,
and nothing is asked. The server needs the same things (two DNS names, a mail provider, the open
ports); [Before you start](INSTALL.md#before-you-start) lists them.

Every answer is a flag (`sudo huddlecafe install --help` lists them), and the SMTP password
comes from a file, never the command line (`HUDDLECAFE_SMTP_PASSWORD` works too, but `sudo`
drops it unless you run `sudo --preserve-env=HUDDLECAFE_SMTP_PASSWORD`).

The script runs as root, as provisioning scripts usually do. It downloads the installer into a
new directory only root can write (so no other account can swap the file before it runs) and
runs it only once the download succeeded: piped straight into `bash`, a download that fails
part-way feeds `bash` an empty or cut-short script, and the pipeline can still exit 0, so a
script would take a server with nothing installed for a ready one. Exit 7 also means installed
(HTTPS not answering yet), so the script treats it as success; the status is caught on the
command itself, so this works under `set -e` too:

```bash
dir=$(mktemp -d) || exit 1
curl -fsSL -o "$dir/install.sh" https://github.com/metadot/huddlecafe/releases/latest/download/install.sh || exit 1
status=0
bash "$dir/install.sh" install --yes \
  --app-domain office.example.com --admin-email you@example.com \
  --smtp-preset resend --smtp-from noreply@example.com --smtp-password-file /root/smtp-password || status=$?
rm -rf "$dir"
case $status in
  0|7) echo "Huddle Cafe is installed" ;;
  *) echo "the install failed (exit $status)" >&2; exit "$status" ;;
esac
```

To check the download as well, fetch `SHA256SUMS` from the same release and run
`sha256sum -c SHA256SUMS --ignore-missing` in `$dir`, beside `install.sh`, before running it.

Without a terminal the installer prints no sign-in link: once it has finished, run
`sudo huddlecafe login-link` from a terminal, or from the script
`huddlecafe login-link --to-file` and read the first line of `/etc/huddlecafe/login-link`
(then delete the file).

## What to pass

- `--yes` answers every confirmation, including the change to Docker's `daemon.json`, which
  restarts Docker.
- `--app-domain` and `--admin-email` are required. `--livekit-domain` defaults to
  `livekit.<app domain>`, and `--public-ip` to the address the server detects.
- `--smtp-from`, the password or API key in `--smtp-password-file`, and the provider with what
  it needs besides:

  | `--smtp-preset` | Also pass |
  | --- | --- |
  | `resend`, `postmark`, `sendgrid` | nothing more |
  | `mailgun` | `--smtp-user` (the domain's SMTP login, for example `postmaster@mg.example.com`), and `--smtp-region us` or `--smtp-region eu` (asked otherwise when a terminal is attached) |
  | `ses` | `--smtp-user` (the SES SMTP user name, not an IAM access key) and `--smtp-region` (for example `us-east-1`) |
  | `other` | `--smtp-host`, `--smtp-port`, `--smtp-secure` (`tls`, `starttls` or `none`) and `--smtp-user` (`--smtp-user -` for a mail server that takes no user name; it takes no password then, and one given is refused) |

  With no terminal, a missing one (or a missing `--yes`, address or password) stops the install
  before it changes anything on the server, Docker included, with `HC_NO_TTY` (exit 2) naming
  every missing flag.
- `--json` prints one result object on stdout, for the script to read.

[docs/CLI.md](CLI.md#install) lists every flag.

## What the script should expect

- **DNS.** Without a terminal the installer does not wait for DNS (`--dns-wait` defaults to 0).
  If the two names do not point at the server yet, it installs nothing and exits 4
  (`HC_DNS_NOT_READY`): create the records, then run it again, or pass `--dns-wait <minutes>`
  to wait for them up front. Once they point here it installs; if HTTPS does not answer yet (the
  certificate is still being issued), it exits 7, installed. Caddy finishes the certificate on
  its own; when `sudo huddlecafe status` shows a certificate, run `sudo huddlecafe login-link`.
- **Mail.** It sends a test email to `--admin-email` and refuses to install (exit 5,
  `HC_MAIL_TEST_FAILED`) when the relay does not accept it. `--skip-mail-test` installs with
  mail unconfirmed; check it later with `sudo huddlecafe status --env-check`.
- **Exit codes.**
  - 0 installed; 7 installed, HTTPS not answering yet.
  - 4 DNS does not point here yet, 5 the test email was refused, 3 a check refused, 2 a missing
    answer: nothing was installed.
  - 6 the app did not come up healthy. If `sudo huddlecafe status` shows an install, it was kept
    (it runs, degraded: the message names why, and its nightly backup is set up); if not, it was
    undone and the installer can run again.
  - 13 another operation held the lock: run it again later. Every code is in
  [docs/CLI.md](CLI.md#exit-codes), and every error in
  [docs/TROUBLESHOOTING.md](TROUBLESHOOTING.md).
- **The nightly backup** is set up as for any install (one kept at exit 6 included), at `BACKUP_AT` (03:30 server time). A
  `BACKUP_AT` already in `/etc/huddlecafe/install.conf` before the install is kept, so a
  provisioning script can set its own time or `off`.
