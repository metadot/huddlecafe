// Every code the CLI and the shim (scripts/huddlecafe) print, with its exit code
// and the fix it suggests. Each has a heading in docs/TROUBLESHOOTING.md, which a
// test checks. Codes are HC_<AREA>_<NAME>.

/** Exit codes (docs/CLI.md). */
export const EXIT = {
  done: 0,
  unexpected: 1,
  usage: 2,
  preflight: 3,
  dns: 4,
  mail: 5,
  health: 6,
  awaiting: 7,
  rolledBack: 10,
  recoveryFailed: 11,
  partial: 12,
  lockTimeout: 13,
};

export const CODES = {
  HC_USAGE: { exit: EXIT.usage, fix: "Run huddlecafe <command> --help for the arguments it takes." },
  HC_NO_TTY: { exit: EXIT.usage, fix: "Pass the answer as a flag (the message names it), or run the command from a terminal." },
  HC_PROMPT_IN_EXECUTE: { exit: EXIT.unexpected, fix: "This is a bug: report it with the run log." },
  HC_UNEXPECTED: { exit: EXIT.unexpected, fix: "Read the run log the message names, and report it if the cause is not clear." },
  HC_NOT_INSTALLED: { exit: EXIT.preflight, fix: "Install Huddle Cafe first, or set INSTALL_DIR in /etc/huddlecafe/install.conf." },
  HC_TEST_HARNESS: { exit: EXIT.preflight, fix: "Remove /etc/huddlecafe/test-harness: it is only for the project's CI job, never a real install." },
  HC_STATE_UNREADABLE: { exit: EXIT.preflight, fix: "Check that the file the message names is readable by root and holds key=value lines." },
  HC_JOURNAL_UNFINISHED: { exit: EXIT.recoveryFailed, fix: "An earlier operation stopped part-way. Run huddlecafe status to see which, then follow docs/TROUBLESHOOTING.md." },
  HC_COMPOSE_FAILED: { exit: EXIT.unexpected, fix: "Run huddlecafe logs and read the error above it." },
  HC_COMPOSE_LEFTOVER: { exit: EXIT.preflight, fix: "Check the container with sudo docker ps -a; once it is stopped and not needed, remove it with sudo docker rm <name> and run the command again." },
  HC_APP_NOT_RUNNING: { exit: EXIT.health, fix: "Start the stack (huddlecafe status shows what is down), then run the command again." },
  HC_LOGIN_LINK_REFUSED: { exit: EXIT.preflight, fix: "Read the reason above: only an INSTANCE_ADMINS address with an active account (or none yet) gets a link." },
  HC_ENV_VALUE: { exit: EXIT.usage, fix: "A value cannot hold a line break, and a name cannot hold '='." },
  HC_LOCK_TIMEOUT: { exit: EXIT.lockTimeout, fix: "Wait for the other operation to finish (huddlecafe status shows it), then run the command again." },
  // backup
  HC_BACKUP_AT: { exit: EXIT.usage, fix: "Set BACKUP_AT in /etc/huddlecafe/install.conf to HH:MM (the server's local time) or off, then run sudo huddlecafe backup --schedule." },
  HC_BACKUP_TIMER: { exit: EXIT.preflight, fix: "Read systemctl's message, fix the cause, then run sudo huddlecafe backup --schedule." },
  HC_BACKUP_DEST: { exit: EXIT.preflight, fix: "Pass a --dest (or set BACKUP_DIR in /etc/huddlecafe/install.conf) that root can create and write." },
  HC_BACKUP_NO_SPACE: { exit: EXIT.unexpected, fix: "Free some space (or lower --keep), or back up to another disk with --dest, then run it again." },
  HC_BACKUP_FAILED: { exit: EXIT.unexpected, fix: "Read the reason above and the run log; nothing was kept from this attempt." },
  HC_COPY_HOST_KEY: { exit: EXIT.preflight, fix: "Add the server's host key to /root/.ssh/known_hosts after checking its fingerprint (ssh-keyscan <host>)." },
  HC_COPY_FAILED: { exit: EXIT.partial, fix: "The local backup is saved: fix the cause, then copy it again with the scp command shown." },
  // restore
  HC_RESTORE_ARCHIVE: { exit: EXIT.preflight, fix: "Use an archive huddlecafe backup wrote, copied whole (check its size against the original)." },
  HC_RESTORE_TOO_LARGE: { exit: EXIT.preflight, fix: "Free space on the install's disk (the archive is unpacked there first), then run it again." },
  HC_RESTORE_FORMAT: { exit: EXIT.preflight, fix: "Use an archive written by huddlecafe backup, or a huddlecafe that reads its format." },
  HC_RESTORE_CHECKSUM: { exit: EXIT.preflight, fix: "The archive changed since it was written: copy it again from where it is kept, then run it again." },
  HC_RESTORE_DATABASE: { exit: EXIT.preflight, fix: "The archive's database is damaged: restore an older archive." },
  HC_RESTORE_NEWER: { exit: EXIT.preflight, fix: "Update this install to the archive's version or later first, then restore." },
  HC_RESTORE_IMAGE: { exit: EXIT.preflight, fix: "Check the server can reach the container registry, then run it again." },
  HC_RESTORE_UNTRUSTED_CONFIG: { exit: EXIT.preflight, fix: "Read the files the message names in the archive's config/ and caddy-sites.tar, then pass --trust-archive-config to use them." },
  HC_RESTORE_OVERRIDE: { exit: EXIT.preflight, fix: "Restore without that override: edit it out of a copy of the archive, or restore an older archive." },
  HC_RESTORE_FAILED: { exit: EXIT.unexpected, fix: "Read the run log; the install was put back as it was." },
  HC_RESTORE_ROLLED_BACK: { exit: EXIT.rolledBack, fix: "Read the reason above and the run log; the install runs as it was before, so nothing was lost." },
  HC_RESTORE_ROLLBACK_FAILED: { exit: EXIT.recoveryFailed, fix: "Run sudo huddlecafe restore --undo with the name the message gives, after fixing the cause." },
  // update
  HC_UPDATE_RELEASE: { exit: EXIT.preflight, fix: "Check the server can reach github.com, then run the update again; a file that does not match its checksum was not used." },
  HC_UPDATE_NOT_RELEASE: { exit: EXIT.preflight, fix: "An install built from source is updated with its own deploy, not huddlecafe update (docs/MANUAL-INSTALL.md#upgrade)." },
  HC_UPDATE_DOWNGRADE: { exit: EXIT.preflight, fix: "To go back to an older release, restore an archive taken on it: sudo huddlecafe restore <archive>" },
  HC_UPDATE_SPAN: { exit: EXIT.preflight, fix: "Update through the release the message names first, then to the one you want." },
  HC_UPDATE_SHIM: { exit: EXIT.preflight, fix: "Install the release's huddlecafe command first (the message says how), then run the update again." },
  HC_UPDATE_LOCAL_EDITS: { exit: EXIT.preflight, fix: "Move the change to docker-compose.override.yml, LIVEKIT_CONFIG or a Caddy site, or pass --replace-local-edits (a copy is kept)." },
  HC_UPDATE_OVERRIDE: { exit: EXIT.preflight, fix: "Remove the image lines from /etc/huddlecafe/install.conf to let the update choose the images." },
  HC_UPDATE_NO_SPACE: { exit: EXIT.preflight, fix: "Free the space the message names, then run the update again." },
  HC_PLAN_STALE: { exit: EXIT.preflight, fix: "Run the same command again: it plans from what is there now." },
  HC_UPDATE_STALE: { exit: EXIT.preflight, fix: "Another operation changed the install since this update was planned; run sudo huddlecafe update again." },
  HC_UPDATE_CLEANUP: { exit: EXIT.partial, fix: "Run sudo huddlecafe update again: it finishes tidying up." },
  HC_UPDATE_ROLLED_BACK: { exit: EXIT.rolledBack, fix: "Run sudo huddlecafe status; the old release runs with the data from before the update." },
  HC_UPDATE_ROLLBACK_FAILED: { exit: EXIT.recoveryFailed, fix: "Fix the cause, then run sudo huddlecafe update again: it finishes putting the old release back first." },
  HC_UPDATE_AFTER_COMMIT: { exit: EXIT.health, fix: "Read sudo huddlecafe logs; the new release is the install now and is not undone automatically." },
  // status --env-check
  HC_SHIM_OLD: { exit: EXIT.preflight, fix: "Install the huddlecafe command of the release this install runs: download its huddlecafe asset, check it against its SHA256SUMS, and install it as /usr/local/bin/huddlecafe." },
  HC_ENV_ROLLED_BACK: { exit: EXIT.rolledBack, fix: "Compare your edited file (the message names it) with .env.production, correct it, then run sudo huddlecafe status --env-check again." },
  HC_ENV_ROLLBACK_FAILED: { exit: EXIT.recoveryFailed, fix: "Read sudo huddlecafe logs app, correct .env.production, then run sudo huddlecafe status --env-check again." },
  HC_ENV_NOT_SERVED: { exit: EXIT.awaiting, fix: "Check the domain's DNS and certificate (sudo huddlecafe status); once it answers, run sudo huddlecafe status --env-check again." },
  HC_ENV_MAIL: { exit: EXIT.mail, fix: "Fix the SMTP_* settings in .env.production (docs/OPERATIONS.md#mail), then run sudo huddlecafe status --env-check again." },
  HC_RESTORE_VOLUMES: { exit: EXIT.preflight, fix: "Look inside the volumes the message names, and remove them only if nothing there is needed; a restore onto a new server creates its own." },
  HC_RESTORE_UNDO: { exit: EXIT.preflight, fix: "Use the pre-restore-<time> name a restore printed (ls /opt/huddlecafe shows them)." },
  // install
  HC_ALREADY_INSTALLED: { exit: EXIT.preflight, fix: "Nothing to install: sudo huddlecafe status shows the install." },
  HC_RELEASE_ORIGIN: { exit: EXIT.preflight, fix: "Check the origin= line of the install's VERSION file: it names the GitHub repository the install's releases come from (https://github.com/<owner>/<repository>). Correct it, or remove it to use the public repository, then run the command again." },
  HC_NO_RELEASE: { exit: EXIT.preflight, fix: "Run the installer from a release (install.sh), which stages the release files in /etc/huddlecafe/release/." },
  HC_NO_PUBLIC_IP: { exit: EXIT.preflight, fix: "Pass this server's public IPv4 address with --public-ip." },
  HC_DNS_NOT_READY: { exit: EXIT.dns, fix: "Create or correct the records above in your DNS provider, then run the installer again (--dns-wait gives it longer)." },
  HC_IMAGE_PULL: { exit: EXIT.preflight, fix: "Check the server's network access to the container registry, then run the installer again." },
  HC_VOLUME_GUARD: { exit: EXIT.preflight, fix: "This server already has a Huddle Cafe install: keep and upgrade that one (docs/MANUAL-INSTALL.md#upgrade-checklist) instead of installing beside it." },
  HC_MAIL_TEST_FAILED: { exit: EXIT.mail, fix: "Fix the mail settings (the hint above names where), or pass --skip-mail-test to install with mail unconfirmed." },
  HC_ENV_CHECK: { exit: EXIT.preflight, fix: "Read the deploy check's lines above; the install was undone, so run the installer again with corrected answers." },
  HC_START_FAILED: { exit: EXIT.health, fix: "Read the app's log lines in the run log the message names; the install was undone, so run the installer again." },
  HC_HOST_DAEMON_JSON: { exit: EXIT.preflight, fix: "Fix /etc/docker/daemon.json by hand (it must be one JSON object), or move it aside, then run the installer again." },
  // The shim's own failures, distinct from the CLI's.
  HC_SHIM_NOT_ROOT: { exit: EXIT.preflight, fix: "Run it with sudo." },
  HC_SHIM_DOCKER_MISSING: { exit: EXIT.preflight, fix: "Install Docker Engine with the Compose plugin." },
  HC_SHIM_DOCKER_DOWN: { exit: EXIT.preflight, fix: "Start Docker: sudo systemctl start docker" },
  HC_SHIM_NO_SYSTEMD: { exit: EXIT.preflight, fix: "Operations that change the install run as systemd units; use a host with systemd." },
  HC_SHIM_NO_CLI_IMAGE: { exit: EXIT.preflight, fix: "The install's VERSION file names no CLI image: install or update Huddle Cafe first." },
  HC_SHIM_IMAGE_MISSING: { exit: EXIT.preflight, fix: "The CLI image could not be pulled: check the server's network access to the registry." },
  HC_SHIM_UNSUPPORTED_OS: { exit: EXIT.preflight, fix: "Use Ubuntu 22.04, 24.04 or 26.04, or Debian 12. For other systems, install by hand (docs/MANUAL-INSTALL.md)." },
  HC_SHIM_LOW_MEMORY: { exit: EXIT.preflight, fix: "Use a server with 2 GB of memory, or pass --allow-low-memory." },
  HC_SHIM_LOW_DISK: { exit: EXIT.preflight, fix: "Free some space or grow the disk to 20 GB free." },
  HC_SHIM_PORT_TAKEN: { exit: EXIT.preflight, fix: "Stop the program the message names, or install by hand behind it (docs/MANUAL-INSTALL.md)." },
  HC_SHIM_DOCKER_INSTALL: { exit: EXIT.preflight, fix: "Install Docker Engine by hand (https://docs.docker.com/engine/install/), then run the installer again." },
  HC_SHIM_DOCKER_OLD: { exit: EXIT.preflight, fix: "Upgrade Docker Engine to 24 or newer, then run the installer again." },
  HC_SHIM_DOCKER_RUN: { exit: EXIT.unexpected, fix: "Docker could not start the CLI container (exit 125, 126 or 127): read the Docker error above." },
  // The installer bootstrap's (scripts/release/install.sh), before the huddlecafe command exists.
  HC_BOOTSTRAP_TEMPLATE: { exit: EXIT.usage, fix: "Download install.sh from a release, not from the repository." },
  HC_BOOTSTRAP_ARCH: { exit: EXIT.preflight, fix: "Use a server with an x86_64 (amd64) or aarch64 (arm64) processor." },
  HC_BOOTSTRAP_TOOL: { exit: EXIT.preflight, fix: "Install the tool the message names, then run the installer again." },
  HC_BOOTSTRAP_DOWNLOAD: { exit: EXIT.preflight, fix: "Do not bypass the check: run the installer once more, and report it if it fails again." },
};

export class CliError extends Error {
  /** `code` must be a key of CODES; `detail` is extra context for the message, never a secret. */
  constructor(code, message, { exit, fix } = {}) {
    super(message);
    if (!CODES[code]) throw new Error(`unknown CLI code ${code}`);
    this.code = code;
    this.exit = exit ?? CODES[code].exit;
    this.fix = fix ?? CODES[code].fix;
  }
}
