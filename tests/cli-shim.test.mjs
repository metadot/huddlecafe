import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, realpathSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

// The host shim (scripts/huddlecafe) against stand-ins for id, docker,
// systemd-run, flock and journalctl on PATH: the checks it makes, the
// containers it starts, the lock and unit around an operation, and what it does
// with the execute phase's result and secret files. A real systemd host is not
// needed and not claimed.

const root = process.cwd();
const shim = path.join(root, "scripts/huddlecafe");
const DIGEST = `sha256:${"b".repeat(64)}`;
const CLI_IMAGE = `ghcr.io/metadot/huddlecafe-cli@${DIGEST}`;
// Found in review: the host's own /usr/bin (with a real docker on CI) must not leak in. Only these tools are
// linked into the stub directory, from wherever the host keeps them.
const SYSTEM_TOOLS = ["bash", "sh", "tr", "grep", "tail", "head", "date", "od", "mkdir", "chmod", "find", "touch", "cat", "sleep", "rm", "cut", "mktemp", "dirname", "mv", "awk", "sed", "install", "cp", "basename", "readlink"];
const which = (name) => ["/usr/bin", "/bin"].map((dir) => path.join(dir, name)).find((file) => existsSync(file));

const STUBS = {
  id: `#!/bin/sh\necho "\${FAKE_UID:-0}"\n`,
  docker: `#!/bin/bash
echo "docker $*" >> "$CALLS"
case "$1" in
  # DOCKER_ROOT: where Docker keeps its data (docker info --format {{.DockerRootDir}}).
  info) [ -z "\${DOCKER_ROOT:-}" ] || [[ " $* " != *DockerRootDir* ]] || echo "$DOCKER_ROOT"; exit "\${DOCKER_INFO_EXIT:-0}" ;;
  image) [ -z "\${IMAGE_MISSING:-}" ] || exit 1; exit 0 ;;
  pull) [ -z "\${IMAGE_MISSING:-}" ] || { echo "Error response from daemon: denied" >&2; exit 1; }; exit 0 ;;
  version) echo "\${DOCKER_VERSION:-27.3.1}" ;;
  ps) if [[ " $* " == *" -a "* ]]; then [ -z "\${PS_ALL:-}" ] || echo "$PS_ALL"; else [ -z "\${PS_PORTS:-}" ] || echo "$PS_PORTS"; fi ;;
  run)
    args=" $* "
    if [[ "$args" == *" host-config daemon "* ]]; then
      [ -z "\${DAEMON_CHANGE:-}" ] && exit 0
      printf '{"userland-proxy": false}\\n' > "$HC_CONFIG_DIR/ops/daemon.json.proposed"; echo userland-proxy; exit 0
    fi
    op=$(printf '%s\\n' "$@" | grep -A1 -x -- --op | tail -n 1)
    if [[ "$args" == *" --phase plan "* ]]; then
      # A restore --install's plan unpacks the archive beside the install (.restore-<op>).
      if [[ "$args" == *" restore "* ]] && [[ "$args" == *" --install "* ]]; then idir=$(printf '%s\\n' "$@" | sed -n 's/^HC_INSTALL_DIR=//p' | head -n 1); mkdir -p "$idir/.restore-$op/content"; touch "$idir/.restore-$op/data.tar" "$idir/.restore-$op/content/data.tar"; [ -z "\${STAGED_KB:-}" ] || { echo "$STAGED_KB" > "$idir/.restore-$op/data.tar.size"; echo "$STAGED_KB" > "$idir/.restore-$op/content/data.tar.size"; }; fi
      # An update handing a newer huddlecafe command to the shim (only before the shim updated itself).
      if [ -n "\${SHIM_HANDOFF:-}" ] && { [ -n "\${SHIM_HANDOFF_ALWAYS:-}" ] || [[ "$args" != *" HC_SHIM_UPDATED=1 "* ]]; }; then cp "$SHIM_HANDOFF" "$HC_CONFIG_DIR/ops/$op.shim"; echo v0.2.1 > "$HC_CONFIG_DIR/ops/$op.shim-tag"; fi
      if [[ "$args" == *" --to-file "* ]]; then plan='{"toFile":true}'; else plan='{}'; fi
      [ "\${PLAN_EXIT:-0}" != 0 ] || printf '%s\\n' "$plan" > "$HC_CONFIG_DIR/ops/$op.json"
      # A plan that refuses prints its result object with --json, as the CLI does.
      [ -z "\${PLAN_STDOUT:-}" ] || printf '%s\\n' "$PLAN_STDOUT"
      exit "\${PLAN_EXIT:-0}"
    fi
    if [[ "$args" == *" --phase execute "* ]]; then
      to_file=no; grep -q toFile "$HC_CONFIG_DIR/ops/$op.json" 2>/dev/null && to_file=yes
      rm -f "$HC_CONFIG_DIR/ops/$op.json"
      printf '{"operation":"login-link","result":"ok"}\\n' > "$HC_CONFIG_DIR/ops/$op.result.json"
      if [ -n "\${SECRET:-}" ]; then
        if [ "$to_file" = yes ]; then printf '%s\\n' "$SECRET" > "$HC_CONFIG_DIR/login-link"; else printf '%s\\n' "$SECRET" > "$HC_CONFIG_DIR/ops/$op.secret"; fi
      fi
      # EXEC_VERSION: the execute wrote VERSION (an install kept, as at exit 6 with the app degraded).
      if [ -n "\${EXEC_VERSION:-}" ]; then idir=$(printf '%s\\n' "$@" | sed -n 's/^HC_INSTALL_DIR=//p' | head -n 1); printf 'tag=v0.2.0\\n' > "$idir/VERSION"; fi
      exit "\${EXEC_EXIT:-0}"
    fi
    echo "read-only ran"; exit "\${RUN_EXIT:-0}" ;;
esac
`,
  "systemd-run": `#!/bin/bash
echo "systemd-run $*" >> "$CALLS"
[ -z "\${SYSTEMD_EXIT:-}" ] || exit "$SYSTEMD_EXIT"
while [ "$1" != "--" ]; do shift; done; shift
"$@"
`,
  flock: `#!/bin/bash
echo "flock $*" >> "$CALLS"
if [ "$1" = -n ]; then exit "\${FLOCK_BUSY:-0}"; fi
# flock -w <seconds> <fd>: the shim holding the lock around install's host settings.
# fd 8 is the lock a nightly run's plan holds: FLOCK_TIMEOUT times it out (flock's own exit, 1).
if [ "$1" = -w ] && [ "$#" = 3 ]; then if [ "$3" = 8 ] && [ -n "\${FLOCK_TIMEOUT:-}" ]; then exit 1; fi; exit "\${FLOCK_HOST_EXIT:-0}"; fi
[ -z "\${FLOCK_TIMEOUT:-}" ] || exit 13
# flock -w <seconds> [-E <code>] <file> [command…]: run the command, if any, as holding the lock.
shift 2
[ "$1" != -E ] || shift 2
shift
[ "$#" = 0 ] || "$@"
`,
  journalctl: "#!/bin/sh\nexec sleep 30\n",
  // Host tools the install's preflight and host settings use.
  ss: `#!/bin/sh
[ -n "\${SS_BUSY:-}" ] || exit 0
case "$*" in *"sport = :$SS_BUSY"*) echo 'tcp LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=812,fd=6))' ;; esac
`,
  df: `#!/bin/sh
echo "df $*" >> "$CALLS"
# DF_AFTER_PLAN: the free space once the plan has run (it pulled the images).
free=\${DF_FREE:-52428800}
if [ -n "\${DF_AFTER_PLAN:-}" ] && grep -q -- "--phase plan" "$CALLS" 2>/dev/null; then free=$DF_AFTER_PLAN; fi
printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/sda1 100 10 %s 10%% /\\n' "$free"
`,
  curl: `#!/bin/bash
echo "curl $*" >> "$CALLS"
out=""; url=""
while [ "$#" -gt 0 ]; do case "$1" in -o) out=$2; shift ;; https://*) url=$1 ;; esac; shift; done
case "$url" in
  https://api.ipify.org) echo "\${PUBLIC_IP:-203.0.113.7}" ;;
  # PUBLIC_IP2: the second service answers otherwise (detection then fails).
  https://ipv4.icanhazip.com) echo "\${PUBLIC_IP2:-\${PUBLIC_IP:-203.0.113.7}}" ;;
  https://get.docker.com) printf '#!/bin/sh\\necho "get-docker ran" >> "$CALLS"\\ncp "$DOCKER_LATER" "$STUB_BIN/docker"\\n' > "$out" ;;
  *) exit 22 ;;
esac
`,
  systemctl: `#!/bin/sh
echo "systemctl $*" >> "$CALLS"
# SYSTEMCTL_FAIL=enable: systemd refuses to enable a unit.
if [ -n "\${SYSTEMCTL_FAIL:-}" ] && [ "$1" = "\${SYSTEMCTL_FAIL}" ]; then echo "Failed to enable unit: Access denied" >&2; exit 1; fi
`,
  // du -sk <path>: the size a test gave a staged file (STAGED_KB, through the plan stub's <file>.size), or a few KB.
  du: `#!/bin/sh
f=$2; if [ -f "$f.size" ]; then printf '%s\\t%s\\n' "$(cat "$f.size")" "$f"; else printf '4\\t%s\\n' "$f"; fi
`,
  sysctl: `#!/bin/sh
echo "sysctl $*" >> "$CALLS"
`,
};

function host(t, { stubs = Object.keys(STUBS), conf = null, version = `tag=v0.2.0\ncli_image=${CLI_IMAGE}\n` } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-shim-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const bin = path.join(base, "bin");
  const configDir = path.join(base, "etc");
  const installDir = path.join(base, "opt");
  // Where the nightly backup's units go: never the real /etc/systemd/system.
  const systemdDir = path.join(base, "systemd");
  for (const dir of [bin, configDir, installDir]) mkdirSync(dir);
  for (const name of stubs) {
    writeFileSync(path.join(bin, name), STUBS[name]);
    chmodSync(path.join(bin, name), 0o755);
  }
  for (const tool of SYSTEM_TOOLS) if (!existsSync(path.join(bin, tool))) symlinkSync(which(tool), path.join(bin, tool));
  writeFileSync(path.join(configDir, "install.conf"), conf ?? `INSTALL_DIR=${installDir}\n`);
  if (version) writeFileSync(path.join(installDir, "VERSION"), version);
  const calls = path.join(base, "calls");
  const run = (args, env = {}) => {
    const result = spawnSync(path.join(bin, "bash"), [shim, ...args], {
      // Found in review: detached, so the shim never opens this terminal's /dev/tty (it would take the run as attended).
      env: { PATH: bin, HC_CONFIG_DIR: configDir, HC_SYSTEMD_DIR: systemdDir, CALLS: calls, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], detached: true, timeout: 20_000,
    });
    return { ...result, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
  };
  return { run, configDir, installDir, bin, calls, base, systemdDir };
}

// Value: protects=the shim's own failures are coded and distinct from the CLI's: not root, Docker missing or
// stopped, no CLI image, an image that cannot be pulled, Docker unable to start the container; fails_when=a check
// is skipped or exits with the wrong code; why_new=the shim; seam=stub commands; no_claim=a real Docker
test("the shim refuses with its own codes before running anything", (t) => {
  const cases = [
    [{ env: { FAKE_UID: "1000" } }, "HC_SHIM_NOT_ROOT", 3],
    [{ stubs: ["id"] }, "HC_SHIM_DOCKER_MISSING", 3],
    [{ version: "tag=v0.2.0\ncli_image=ghcr.io/metadot/huddlecafe-cli:latest\n" }, "HC_SHIM_NO_CLI_IMAGE", 3],
    [{ env: { DOCKER_INFO_EXIT: "1" } }, "HC_SHIM_DOCKER_DOWN", 3],
    [{ version: "tag=v0.2.0\n" }, "HC_SHIM_NO_CLI_IMAGE", 3],
    [{ env: { IMAGE_MISSING: "1" } }, "HC_SHIM_IMAGE_MISSING", 3],
    [{ env: { RUN_EXIT: "125" } }, "HC_SHIM_DOCKER_RUN", 1],
  ];
  for (const [options, code, exit] of cases) {
    const h = host(t, options);
    const result = h.run(["status"], options.env);
    assert.equal(result.status, exit, `${code}: ${result.stderr}`);
    assert.match(result.stderr, new RegExp(`^error\\[${code}\\]: .*\\nFix: `, "m"), code);
  }
  // Found in review: a container that cannot start (125) on a Docker without its init helper says so; with the helper
  // where Docker keeps it, the message stays the plain one.
  const noInit = host(t);
  const empty = path.join(noInit.base, "libexec");
  mkdirSync(empty);
  const named = noInit.run(["status"], { RUN_EXIT: "125", HC_DOCKER_LIBEXEC: empty });
  assert.match(named.stderr, /^error\[HC_SHIM_DOCKER_RUN\]: docker could not start the CLI container \(exit 125\), and Docker's init helper, docker-init, was not found where Docker keeps it\.\nFix: Read the Docker error above\. If it names docker-init/m);
  writeFileSync(path.join(empty, "docker-init"), "#!/bin/sh\n");
  chmodSync(path.join(empty, "docker-init"), 0o755);
  const plain = noInit.run(["status"], { RUN_EXIT: "125", HC_DOCKER_LIBEXEC: empty });
  assert.match(plain.stderr, /^error\[HC_SHIM_DOCKER_RUN\]: docker could not start the CLI container \(exit 125\)\.\nFix: Read the Docker error above\./m);
});

// Value: protects=a read-only command runs the CLI image once with the Docker socket, the install and the config
// at the same paths, on the host network, with no stdin and without the lock or a systemd unit; fails_when=a mount
// is missing, -i is passed without a question, or status takes the lock; why_new=the shim; seam=stub commands;
// no_claim=Docker's handling of the flags
test("a read-only command runs the CLI image directly, without the lock", (t) => {
  const h = host(t);
  const result = h.run(["status", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "read-only ran\n");
  const run = result.calls.find((line) => line.startsWith("docker run"));
  assert.ok(run.includes(`-v /var/run/docker.sock:/var/run/docker.sock -v ${h.installDir}:${h.installDir} -v ${h.configDir}:${h.configDir}`), run);
  assert.ok(run.includes("--init --network host") && run.endsWith(`${CLI_IMAGE} status --json`), run);
  assert.ok(!/ -i | -t /.test(run), "no terminal flags without a terminal");
  assert.ok(!result.calls.some((line) => /^(systemd-run|flock)/.test(line)), "no lock, no unit");
});

// Value: protects=a mutating command plans in the foreground, then executes as a transient systemd unit that waits
// up to 10 minutes for the lock (exit 13 on timeout) and runs the CLI with no log driver; the secret file is shown
// and deleted, --json prints the result, and no operation file is left; fails_when=the execute phase runs
// outside the unit or the lock, the secret stays on disk or never shows, or --json loses the result;
// why_new=the plan/execute split; seam=stub commands; no_claim=systemd and flock on a real host
test("a mutating command plans, then executes under the lock in a systemd unit", (t) => {
  const h = host(t);
  const result = h.run(["--json", "login-link", "--to-file"], { SECRET: "https://office.example.com/auth/verify?token=abc" });
  assert.equal(result.status, 0, result.stderr);
  const plan = result.calls.find((line) => line.includes("--phase plan"));
  const opId = plan.match(/--op (login-link-\d{8}T\d{6}Z-[0-9a-f]{6})$/)[1];
  const unit = result.calls.find((line) => line.startsWith("systemd-run"));
  assert.match(unit, new RegExp(`^systemd-run --unit=huddlecafe-op-${opId} --description=huddlecafe login-link --collect --quiet --wait --service-type=exec -p ExecStopPost=-\\S+sh -c "\\S+docker rm -f huddlecafe-op-${opId} >/dev/null 2>&1" -p ExecStopPost=-\\S+sh -c "rm -f '\\S+/ops/${opId}\\.json'; grep -qF '\\.restore-${opId}' '\\S+/journal' 2>/dev/null \\|\\| rm -rf '\\S+/\\.restore-${opId}'" -- flock -w 600 -E 13 ${h.configDir}/\\.lock docker run --rm --init `),
    "found in review: the unit's own stop step removes the plan and an unjournaled restore archive, so a dropped session still does");
  assert.ok(unit.endsWith(`--name huddlecafe-op-${opId} --log-driver none ${CLI_IMAGE} login-link --json --phase execute --op ${opId}`), unit);
  assert.ok(result.calls.indexOf(plan) < result.calls.indexOf(unit), "plan first");
  assert.ok(plan.includes("--to-file"), "found in review: the plan carries --to-file, so the execute phase writes the file itself");
  assert.equal(result.stdout, "{\"operation\":\"login-link\",\"result\":\"ok\"}\n", "stdout carries only the result; never the link");
  const linkFile = path.join(h.configDir, "login-link");
  assert.equal(readFileSync(linkFile, "utf8"), "https://office.example.com/auth/verify?token=abc\n");
  assert.equal(statSync(linkFile).mode & 0o777, 0o600);
  assert.match(result.stderr, /Sign-in link written to .*login-link \(readable by root only; delete it after use\)/);
  assert.deepEqual(readdirSync(path.join(h.configDir, "ops")), [], "plan, result and secret files are removed");
  assert.equal(statSync(h.configDir).mode & 0o777, 0o700, "found in review: the config directory is private");
  assert.equal(statSync(path.join(h.configDir, ".lock")).mode & 0o777, 0o600, "so no other user can hold the lock");
});

// Value: protects=a plan that refuses stops before the unit, the unit's exit is the command's exit, a held lock is
// announced at once, and a lock timeout is HC_LOCK_TIMEOUT with exit 13; fails_when=execute runs after a failed
// plan, exit codes are lost, or a timeout looks like success; why_new=the lock; seam=stub commands; no_claim=flock
test("a refused plan, a failing execute and a lock held by another operation", (t) => {
  const out = () => ["--to-file"];
  const r1 = host(t);
  const refused = r1.run(["login-link", ...out(r1)], { PLAN_EXIT: "6" });
  assert.equal(refused.status, 6);
  assert.ok(!refused.calls.some((line) => line.startsWith("systemd-run")), "no execute after a refused plan");

  const r2 = host(t);
  const failing = r2.run(["login-link", ...out(r2)], { EXEC_EXIT: "3" });
  assert.equal(failing.status, 3);

  const h = host(t);
  mkdirSync(path.join(h.configDir, "ops"), { recursive: true });
  writeFileSync(path.join(h.configDir, "ops", "current"), "update 2026-11-24T14:05:00.000Z update-20261124T140500Z-abcdef\n");
  const waited = h.run(["login-link", ...out(h)], { FLOCK_BUSY: "1", FLOCK_TIMEOUT: "1" });
  assert.equal(waited.status, 13, waited.stderr);
  assert.match(waited.stderr, /^Another huddlecafe update is running \(since 14:05 UTC\); waiting up to 10 min/m);
  assert.match(waited.stderr, /^error\[HC_LOCK_TIMEOUT\]: /m);

  const r3 = host(t, { stubs: ["id", "docker", "flock", "journalctl"] });
  const noSystemd = r3.run(["login-link", ...out(r3)]);
  assert.equal(noSystemd.status, 3);
  assert.match(noSystemd.stderr, /error\[HC_SHIM_NO_SYSTEMD\]/);
});

// Value: protects=the shim reads install.conf and VERSION as data, never as shell, and honours an install.conf
// CLI image; fails_when=a value is executed or the override is ignored; why_new=the shim; seam=stub commands;
// no_claim=none
test("state files are read as data, not run", (t) => {
  const marker = path.join(tmpdir(), `huddlecafe-shim-ran-${process.pid}`);
  const h = host(t, { conf: `INSTALL_DIR=/nonexistent\r\nHUDDLECAFE_CLI_IMAGE = "huddlecafe-cli:local" \r\n$(touch ${marker})\n` });
  const result = h.run(["status"]);
  assert.equal(result.status, 0, result.stderr);
  const run = result.calls.find((line) => line.startsWith("docker run"));
  assert.ok(run.includes(" huddlecafe-cli:local status"), "spaces around = and CRLF read as the CLI reads them");
  assert.ok(run.includes("-v /nonexistent:/nonexistent "), run);
  assert.ok(!existsSync(marker), "nothing in install.conf was executed");
  assert.equal(spawnSync("shellcheck", [shim]).status ?? 0, 0, "shellcheck-clean (where shellcheck is installed)");
});

// Value: protects=the shim finds the command as the CLI does (a leading flag cannot route a changing command
// around the lock), --phase and --op cannot come from the caller, --help and --version never take the lock, a
// link needs a terminal or --output, backups outside the install are mounted read-only, and $ reaches the CLI
// intact through systemd; fails_when=any of these regresses; why_new=found in review (four reviewers);
// seam=stub commands; no_claim=systemd's own expansion (the $$ escape follows its documented rule)
test("the shim routes, refuses and passes arguments as the CLI expects", (t) => {
  const h = host(t);
  const user = h.run(["login-link", "--phase", "execute", "--op", "x"]);
  assert.equal(user.status, 2);
  assert.match(user.stderr, /error\[HC_USAGE\]: --phase and --op are set by huddlecafe itself/);
  assert.equal(user.calls.length, 0, "refused before anything runs");

  const help = host(t).run(["login-link", "--help"]);
  assert.equal(help.status, 0);
  assert.ok(!help.calls.some((line) => /^(systemd-run|flock)/.test(line)), "help takes no lock");

  const noTerminal = host(t).run(["login-link"]);
  assert.equal(noTerminal.status, 2);
  assert.match(noTerminal.stderr, /error\[HC_NO_TTY\]: .*\nFix: Pass --to-file: the link is written alone on the first line of .*login-link, readable by root only/);
  assert.ok(!noTerminal.calls.some((line) => line.includes("--phase plan")), "refused before planning");

  // Found in review: the execute phase reads the address from the plan, so the unit's command line (which
  // systemctl and ps show) never carries it.
  const fresh = host(t);
  const valueFirst = fresh.run(["--email", "ops@example.com", "login-link", "--to-file"]);
  assert.equal(valueFirst.status, 0, valueFirst.stderr);
  assert.ok(valueFirst.calls.find((line) => line.includes("--phase plan")).includes("--email ops@example.com login-link"), "found in review: a value flag before the command is not the command");
  assert.ok(!valueFirst.calls.find((line) => line.startsWith("systemd-run")).includes("ops@example.com"), "no address on the unit's command line");
  const backups = path.join(h.base, "backups");
  mkdirSync(backups);
  const outside = host(t, { conf: `INSTALL_DIR=${h.installDir}\nBACKUP_DIR=${backups}\n` }).run(["status"]);
  assert.ok(outside.calls.find((line) => line.startsWith("docker run")).includes(`-v ${backups}:${backups}:ro`));
});

// Value: protects=a shim interrupted while its unit runs (Ctrl-C, an SSH drop) leaves the unit's files for it and
// says where the operation went, instead of deleting the plan under it; fails_when=the EXIT cleanup removes the
// plan after the unit started; why_new=found in review (three reviewers); seam=stub commands and a real signal;
// no_claim=systemd keeping the unit alive (it does by design)
test("an interrupted shim leaves the running operation its files", async (t) => {
  const h = host(t);
  const pidFile = path.join(h.base, "unit.pid");
  writeFileSync(path.join(h.bin, "systemd-run"), `#!/bin/bash\necho "systemd-run $*" >> "$CALLS"\necho $$ > "${pidFile}"\nexec sleep 30\n`);
  // Found in review: stop only this test's stand-in unit, whatever happens.
  t.after(() => { try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* already gone */ } });
  const child = spawn(path.join(h.bin, "bash"), [shim, "login-link", "--to-file"], {
    env: { PATH: h.bin, HC_CONFIG_DIR: h.configDir, HC_SYSTEMD_DIR: h.systemdDir, CALLS: h.calls }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  for (let i = 0; i < 100 && !(existsSync(h.calls) && readFileSync(h.calls, "utf8").includes("systemd-run")); i++) await new Promise((r) => setTimeout(r, 50));
  child.kill("SIGTERM");
  // exit, not close: the stand-in unit (sleep) still holds stderr, as a real unit outlives the shim.
  const status = await new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(status, 130);
  assert.match(stderr, /The operation continues as systemd unit huddlecafe-op-login-link-/);
  assert.equal(readdirSync(path.join(h.configDir, "ops")).filter((name) => name.endsWith(".json")).length, 1, "the plan is left for the unit");
});

// Value: protects=systemd's $-expansion cannot change the paths the execute phase gets (a $ in the config or
// install path reaches the unit as $$); fails_when=the escaping goes; why_new=found in review; seam=stub commands;
// no_claim=systemd's expansion itself (its documented rule)
test("a $ in a path reaches the systemd unit escaped", (t) => {
  const h = host(t);
  const odd = path.join(h.base, "etc$X");
  mkdirSync(odd);
  writeFileSync(path.join(odd, "install.conf"), `INSTALL_DIR=${h.installDir}\n`);
  const result = h.run(["login-link", "--to-file"], { HC_CONFIG_DIR: odd });
  assert.equal(result.status, 0, result.stderr);
  const unit = result.calls.find((line) => line.startsWith("systemd-run"));
  assert.ok(unit.includes("etc$$X/.lock") && unit.includes("HC_CONFIG_DIR=") && unit.includes("etc$$X"), unit);
  assert.ok(!/etc\$X[^$]/.test(unit.replace(/etc\$\$X/g, "")), "no bare $ left");
});

// Value: protects=with --json, a refusal by the shim itself still prints the failed result object scripts read,
// and a run refused before the lock never removes the link another run saved; fails_when=fail() stops printing
// JSON or the shim deletes the link file outside the lock; why_new=found in review (threads on the PR);
// seam=stub commands; no_claim=the execute phase's own removal (tests/cli.test.mjs covers it)
test("shim refusals print a --json result, and leave another run's saved link alone", (t) => {
  const notRoot = host(t).run(["--json", "status"], { FAKE_UID: "1000" });
  assert.equal(notRoot.status, 3);
  assert.deepEqual(JSON.parse(notRoot.stdout), { operation: "status", stage: "preflight", result: "failed", code: "HC_SHIM_NOT_ROOT", fix: "Run it with sudo.", recovery: { action: "none", side_effects: "none", reconcile: false }, log: null, data: null });
  assert.match(notRoot.stderr, /^error\[HC_SHIM_NOT_ROOT\]/m, "the readable error stays on stderr");
  const noTerminal = host(t).run(["login-link", "--json"]);
  assert.equal(JSON.parse(noTerminal.stdout).code, "HC_NO_TTY");
  assert.equal(host(t).run(["status"], { FAKE_UID: "1000" }).stdout, "", "no JSON without --json");

  const h = host(t);
  // Another run's execute phase saved this link; a second request that fails its plan (outside the lock)
  // must not delete it.
  writeFileSync(path.join(h.configDir, "login-link"), "https://office.example.com/auth/verify?token=saved\n");
  const refused = h.run(["login-link", "--to-file"], { PLAN_EXIT: "6" });
  assert.equal(refused.status, 6);
  assert.ok(existsSync(path.join(h.configDir, "login-link")), "the saved link survives a refused run");
});

/** A fresh server the bootstrap prepared: a staged release, Ubuntu 24.04, 4 GB, no install yet. */
/** A VERSION as a finished install writes it: every key, the images pinned, the last line ended. */
const WHOLE_VERSION = ["tag=v0.2.0", "commit=c0ffee", "app_image=a", `cli_image=${CLI_IMAGE}`, ...["livekit", "caddy", "redis"].map((name) => `${name}_image=example.com/${name}:1`), ""].join("\n");

/** The answers an unattended install needs as flags (docs/UNATTENDED-INSTALL.md), for tests that are not about them. */
const UNATTENDED = { "--app-domain": "office.example.com", "--admin-email": "ops@example.com", "--smtp-preset": "resend", "--smtp-from": "noreply@example.com" };

function freshHost(t, options = {}) {
  const h = host(t, { version: null, ...options });
  mkdirSync(path.join(h.configDir, "release"), { recursive: true });
  writeFileSync(path.join(h.configDir, "release", "release.json"), `${JSON.stringify({ tag: "v0.2.0", images: { app: "x", cli: CLI_IMAGE } }, null, 2)}\n`);
  const os = path.join(h.base, "os-release");
  writeFileSync(os, 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\n');
  const meminfo = path.join(h.base, "meminfo");
  writeFileSync(meminfo, "MemTotal:        4015772 kB\n");
  const dockerDir = path.join(h.base, "docker-etc");
  const sysctlDir = path.join(h.base, "sysctl.d");
  const env = { HC_OS_RELEASE: os, HC_MEMINFO: meminfo, HC_DOCKER_DIR: dockerDir, HC_SYSCTL_DIR: sysctlDir, STUB_BIN: h.bin };
  // With no terminal (as here) every install answer must be a flag (the shim refuses a missing one before it touches
  // the host): the ones a test does not give are filled in, after its own.
  const answers = (args) => Object.entries(UNATTENDED).filter(([flag]) => !args.includes(flag)).flat();
  return { ...h, os, meminfo, dockerDir, sysctlDir, env, install: (args, extra = {}) => h.run(["install", ...args, ...answers(args)], { HUDDLECAFE_SMTP_PASSWORD: "test-password", ...env, ...extra }) };
}

// Value: protects=every supported server release reaches the install plan; fails_when=the shim rejects a
// supported VERSION_ID; why_new=Ubuntu 26.04 was refused; seam=stub os-release and host tools; no_claim=a real VPS
test("install accepts the supported Ubuntu LTS releases and Debian 12", (t) => {
  for (const [id, version] of [["ubuntu", "22.04"], ["ubuntu", "24.04"], ["ubuntu", "26.04"], ["debian", "12"]]) {
    const h = freshHost(t);
    writeFileSync(h.os, `ID=${id}\nVERSION_ID="${version}"\n`);
    const result = h.install(["--yes"]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.calls.some((line) => line.includes("--phase plan")));
  }
});

// Value: protects=install refuses on an unsupported system, too little memory or disk, a port another program
// holds (named), an existing install or no staged release, before Docker, daemon.json or anything else is touched;
// fails_when=a check is skipped, moves after a change, or misnames its cause; why_new=install's preflight; seam=stub
// host tools and files; no_claim=a real Ubuntu or Debian
test("install refuses before any change when the host is not fit", (t) => {
  const cases = [
    [(h) => writeFileSync(h.os, "ID=centos\nVERSION_ID=9\n"), {}, "HC_SHIM_UNSUPPORTED_OS", /runs centos 9\.\nFix: Use Ubuntu 22\.04, 24\.04 or 26\.04, or Debian 12/],
    [(h) => writeFileSync(h.os, "ID=ubuntu\nVERSION_ID=26.10\n"), {}, "HC_SHIM_UNSUPPORTED_OS", /runs ubuntu 26\.10/],
    [(h) => writeFileSync(h.meminfo, "MemTotal:        1009000 kB\n"), {}, "HC_SHIM_LOW_MEMORY", /985 MB of memory/],
    [() => {}, { DF_FREE: String(8 * 1024 * 1024) }, "HC_SHIM_LOW_DISK", /only 8 GB is free/],
    [() => {}, { SS_BUSY: "80" }, "HC_SHIM_PORT_TAKEN", /port 80\/tcp is in use by nginx\.\nFix: Stop and disable it \(sudo systemctl disable --now nginx\)/],
    [(h) => writeFileSync(path.join(h.installDir, "VERSION"), "tag=v0.2.0\n"), {}, "HC_ALREADY_INSTALLED", /Huddle Cafe v0\.2\.0 is already installed/],
    [(h) => rmSync(path.join(h.configDir, "release"), { recursive: true }), {}, "HC_NO_RELEASE", /there is no release/],
  ];
  for (const [setup, env, code, message] of cases) {
    const h = freshHost(t);
    setup(h);
    const result = h.install(["--yes"], env);
    assert.equal(result.status, 3, `${code}: ${result.stderr}`);
    assert.match(result.stderr, new RegExp(`^error\\[${code}\\]: `, "m"));
    assert.match(result.stderr, message);
    assert.ok(!result.calls.some((line) => /^(docker run|systemctl|sysctl|curl https:\/\/get)/.test(line)), `${code}: nothing changed: ${result.calls.join(" | ")}`);
  }
  const low = freshHost(t);
  writeFileSync(low.meminfo, "MemTotal:        1009000 kB\n");
  const allowed = low.install(["--yes", "--allow-low-memory"]);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stderr, /warning: this server has 985 MB of memory/);
  // No terminal and no answers: refused before anything, naming every missing flag, --yes included (found in 10d).
  const quiet = freshHost(t);
  const noTty = spawnSync(path.join(quiet.bin, "bash"), [shim, "install"], {
    env: { PATH: quiet.bin, HC_CONFIG_DIR: quiet.configDir, HC_SYSTEMD_DIR: quiet.systemdDir, CALLS: quiet.calls, HC_OS_RELEASE: quiet.os }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], detached: true, timeout: 20_000,
  });
  assert.equal(noTty.status, 2, noTty.stderr);
  assert.match(noTty.stderr, /^error\[HC_NO_TTY\]: there is no terminal to ask on, and these answers are missing: --app-domain --admin-email --smtp-from --smtp-preset --smtp-password-file --yes; nothing was changed\./m);
});

// Value: protects=install merges daemon.json through the CLI (backup kept, Docker restarted only when it changes),
// sets the LiveKit sysctl, passes the detected public address, runs the release's CLI image, and gives the SMTP
// password to the plan phase only (a read-only mount, or the variable by name), never to the execute unit;
// fails_when=daemon.json is replaced without a backup, Docker restarts for nothing, the password reaches an argument
// or the unit, or the image comes from anywhere but the staged release; why_new=install's host steps; seam=stub
// docker, curl, systemctl and sysctl; no_claim=a real dockerd restart
test("install prepares the host, then plans with the password and executes without it", (t) => {
  const h = freshHost(t);
  mkdirSync(h.dockerDir);
  writeFileSync(path.join(h.dockerDir, "daemon.json"), '{"dns":["1.1.1.1"]}\n');
  const passwordFile = path.join(h.base, "smtp-password");
  writeFileSync(passwordFile, "re_123\n");
  const result = h.install(["--yes", "--app-domain", "office.example.com", "--smtp-password-file", passwordFile], { DAEMON_CHANGE: "1", HUDDLECAFE_SMTP_PASSWORD: "from-env" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(h.dockerDir, "daemon.json"), "utf8"), '{"userland-proxy": false}\n');
  assert.equal(readdirSync(h.dockerDir).filter((name) => name.startsWith("daemon.json.bak-")).length, 1, "a backup of the old file");
  assert.ok(result.calls.includes("systemctl restart docker"));
  assert.equal(readFileSync(path.join(h.sysctlDir, "90-livekit.conf"), "utf8"), "net.core.rmem_max=5242880\nnet.core.wmem_max=5242880\n");
  assert.equal(statSync(path.join(h.sysctlDir, "90-livekit.conf")).mode & 0o777, 0o644);
  assert.ok(result.calls.some((line) => line.startsWith("sysctl -p ")));
  const plan = result.calls.find((line) => line.includes("--phase plan"));
  assert.ok(plan.includes(`-v ${passwordFile}:/run/huddlecafe/smtp-password:ro -e HUDDLECAFE_SMTP_PASSWORD`), plan);
  assert.ok(plan.includes("-e TERM=dumb"), "redirected output gets plain URLs even if Docker allocates a terminal");
  assert.ok(plan.includes(`${CLI_IMAGE} install --yes --app-domain office.example.com --smtp-password-file /run/huddlecafe/smtp-password --admin-email ops@example.com --smtp-preset resend --smtp-from noreply@example.com --public-ip 203.0.113.7 --phase plan`), plan);
  assert.ok(!plan.includes("from-env") && !plan.includes("re_123"));
  const unit = result.calls.find((line) => line.startsWith("systemd-run"));
  assert.ok(unit.includes("--description=huddlecafe install") && unit.endsWith(`${CLI_IMAGE} install --phase execute --op ${plan.match(/--op (\S+)$/)[1]}`), unit);
  assert.ok(!unit.includes("smtp-password") && !unit.includes("HUDDLECAFE_SMTP_PASSWORD"), "the execute phase never gets the password");
  assert.ok(result.calls.indexOf(result.calls.find((line) => line.includes("host-config daemon"))) < result.calls.indexOf(plan), "host settings before the questions");
  assert.equal(statSync(h.installDir).mode & 0o777, 0o755);

  // Run again with nothing to change: no restart, no rewrite.
  const quiet = freshHost(t);
  mkdirSync(quiet.sysctlDir);
  writeFileSync(path.join(quiet.sysctlDir, "90-livekit.conf"), "net.core.rmem_max=5242880\nnet.core.wmem_max=5242880\n");
  const again = quiet.install(["--yes", "--public-ip", "198.51.100.4"]);
  assert.equal(again.status, 0, again.stderr);
  assert.ok(!again.calls.some((line) => /^systemctl restart|^sysctl -p|^curl https:\/\/api\.ipify/.test(line)), again.calls.join(" | "));
});

// Value: protects=Docker missing on a fresh server is installed with Docker's own script after a yes, and an old
// Docker is refused; fails_when=the script runs without consent, or Docker 20 passes; why_new=install's Docker step;
// seam=stub curl and docker; no_claim=get.docker.com's behaviour
test("install installs Docker when it is missing, and refuses an old one", (t) => {
  const h = freshHost(t, { stubs: Object.keys(STUBS).filter((name) => name !== "docker") });
  const later = path.join(h.base, "docker-later");
  writeFileSync(later, STUBS.docker, { mode: 0o755 });
  const result = h.install(["--yes"], { DOCKER_LATER: later });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some((line) => /^curl -fsSL --proto =https https:\/\/get\.docker\.com -o \S+$/.test(line)), result.calls.join(" | "));
  assert.ok(result.calls.includes("get-docker ran"));
  assert.ok(result.calls.includes("systemctl enable --now docker"));

  const old = freshHost(t);
  const refused = old.install(["--yes"], { DOCKER_VERSION: "20.10.24" });
  assert.equal(refused.status, 3);
  assert.match(refused.stderr, /^error\[HC_SHIM_DOCKER_OLD\]: Docker 20\.10\.24 is installed; the installer needs Docker 24 or newer/m);
});

// Value: protects=--dir is install's alone and absolute, the preflight and both phases use it (a trailing slash
// dropped), and install --help on a fresh server runs the staged release's CLI image without the preflight or the
// lock; fails_when=--dir moves another command's install, a relative path is taken, the preflight checks the default
// directory, or --help needs a VERSION; why_new=--dir and fresh --help were untested; seam=stub commands;
// no_claim=Docker's mounts on a real host
test("install --dir is install's own and absolute, and install --help works before anything is installed", (t) => {
  const other = host(t).run(["status", "--dir", "/srv/huddlecafe"]);
  assert.equal(other.status, 2);
  assert.match(other.stderr, /^error\[HC_USAGE\]: --dir is only for huddlecafe install and restore --install\./m);
  assert.equal(other.calls.length, 0, "refused before anything runs");

  const relative = freshHost(t).install(["--yes", "--dir", "srv/huddlecafe"]);
  assert.equal(relative.status, 2);
  assert.match(relative.stderr, /^error\[HC_USAGE\]: --dir takes an absolute path\./m);
  assert.equal(relative.calls.length, 0);

  const taken = freshHost(t);
  const elsewhere = path.join(taken.base, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(path.join(elsewhere, "VERSION"), "tag=v0.1.9\n");
  const already = taken.install(["--yes", "--dir", `${elsewhere}/`]);
  assert.equal(already.status, 3, already.stderr);
  assert.match(already.stderr, new RegExp(`^error\\[HC_ALREADY_INSTALLED\\]: Huddle Cafe v0\\.1\\.9 is already installed at ${elsewhere}\\.`, "m"));

  const h = freshHost(t);
  const target = path.join(h.base, "srv", "huddlecafe");
  const result = h.install(["--yes", "--dir", `${target}/`]);
  assert.equal(result.status, 0, result.stderr);
  const plan = result.calls.find((line) => line.includes("--phase plan"));
  const unit = result.calls.find((line) => line.startsWith("systemd-run"));
  for (const line of [plan, unit]) assert.ok(line.includes(`-v ${target}:${target} `) && line.includes(`-e HC_INSTALL_DIR=${target} `), line);
  assert.equal(statSync(target).mode & 0o777, 0o755);

  const help = freshHost(t).run(["install", "--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.calls.find((line) => line.startsWith("docker run")).endsWith(`${CLI_IMAGE} install --help`), help.calls.join(" | "));
  assert.ok(!help.calls.some((line) => /^(systemd-run|flock|curl)|host-config/.test(line)), "no preflight, no host settings, no lock");
});

// Value: protects=a private --public-ip is refused by the shim before Docker, daemon.json or anything else changes;
// fails_when=the refusal waits for the CLI's plan, after the host was changed; why_new=found in review (the plan
// audit); seam=stub commands; no_claim=none
test("install refuses a private --public-ip before any change", (t) => {
  const h = freshHost(t);
  const result = h.install(["--yes", "--public-ip", "10.0.0.4"], { DAEMON_CHANGE: "1" });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /^error\[HC_NO_PUBLIC_IP\]: 10\.0\.0\.4 is not a public address/m);
  assert.ok(!result.calls.some((line) => /^(docker run|systemctl|sysctl)/.test(line)), result.calls.join(" | "));
});

// Value: protects=the shim refuses an install made by hand (its .env.production, no VERSION) before Docker or
// anything else is touched, and lets through the directory of an earlier attempt its journal names; fails_when=the
// installer goes on to rewrite another install's settings, or blocks its own retry; why_new=found in review;
// seam=stub commands; no_claim=none
test("install refuses a hand-made install's directory, but not its own earlier attempt", (t) => {
  const h = freshHost(t);
  writeFileSync(path.join(h.installDir, ".env.production"), "APP_DOMAIN=old.example.org\n");
  const refused = h.install(["--yes"]);
  assert.equal(refused.status, 3, refused.stderr);
  assert.match(refused.stderr, /^error\[HC_ALREADY_INSTALLED\]: .* already holds an install \(\.env\.production\), made without the installer/m);
  assert.ok(!refused.calls.some((line) => /^(docker run|systemctl|sysctl)/.test(line)));
  writeFileSync(path.join(h.configDir, "journal"), `${JSON.stringify({ op: "install", step: "start", install_dir: h.installDir }, null, 2)}\n`);
  const retry = h.install(["--yes"]);
  assert.equal(retry.status, 0, retry.stderr);

  // Found in 10d: an install stopped just after it wrote VERSION had finished; its rerun reaches the CLI, which only
  // closes the record, instead of being refused as already installed while the record blocks everything else.
  const done = freshHost(t);
  writeFileSync(path.join(done.installDir, "VERSION"), WHOLE_VERSION);
  writeFileSync(path.join(done.configDir, "journal"), `${JSON.stringify({ op: "install", step: "start", install_dir: done.installDir }, null, 2)}\n`);
  const closing = done.install(["--yes"]);
  assert.equal(closing.status, 0, closing.stderr);
  // Found in review: a VERSION cut short beside that record is refused before the host is touched.
  const cut = freshHost(t);
  writeFileSync(path.join(cut.installDir, "VERSION"), WHOLE_VERSION.slice(0, -10));
  writeFileSync(path.join(cut.configDir, "journal"), `${JSON.stringify({ op: "install", step: "start", install_dir: cut.installDir }, null, 2)}\n`);
  const cutRun = cut.install(["--yes"], { DAEMON_CHANGE: "1" });
  assert.equal(cutRun.status, 3, cutRun.stderr);
  assert.match(cutRun.stderr, /HC_ALREADY_INSTALLED/);
  assert.ok(!cutRun.calls.some((line) => line.includes("host-config") || line.startsWith("systemctl restart docker")));
  assert.ok(closing.calls.some((line) => / install --yes .*--phase plan/.test(line)), "the CLI plan runs");
  // Another operation's record with VERSION there is still an install that exists.
  const other = freshHost(t);
  writeFileSync(path.join(other.installDir, "VERSION"), "tag=v0.2.0\n");
  writeFileSync(path.join(other.configDir, "journal"), `${JSON.stringify({ op: "update", step: "candidate" }, null, 2)}\n`);
  assert.equal(other.install(["--yes"]).status, 3);
});

// Value: protects=before Docker is restarted, the shim refuses Huddle Cafe containers already on the server, a
// container publishing our ports, --dir /, and a directory holding the installer's files; and an earlier attempt's
// rerun skips the port check its own containers would fail; fails_when=these are found only after daemon.json and a
// Docker restart, or the documented retry is blocked; why_new=found in review (red team); seam=stub docker and ss;
// no_claim=Docker's own labels
test("install's container, port and directory checks run before Docker restarts, and a retry passes", (t) => {
  for (const [env, code, message] of [
    [{ PS_ALL: "3f2a1b" }, "HC_ALREADY_INSTALLED", /Huddle Cafe containers already exist/],
    [{ PS_PORTS: "web 0.0.0.0:443->443/tcp" }, "HC_SHIM_PORT_TAKEN", /the Docker container web publishes a port Huddle Cafe needs/],
  ]) {
    const h = freshHost(t);
    const result = h.install(["--yes"], { DAEMON_CHANGE: "1", ...env });
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, new RegExp(`^error\\[${code}\\]: `, "m"));
    assert.match(result.stderr, message);
    assert.ok(!result.calls.some((line) => /^(systemctl|sysctl)|host-config/.test(line)), result.calls.join(" | "));
  }
  const root = freshHost(t);
  assert.equal(root.install(["--yes", "--dir", "/"]).status, 2);
  const taken = freshHost(t);
  writeFileSync(path.join(taken.installDir, "Caddyfile"), "mine\n");
  assert.match(taken.install(["--yes"]).stderr, /already holds an install \(Caddyfile\)/);

  const retry = freshHost(t);
  writeFileSync(path.join(retry.configDir, "journal"), `${JSON.stringify({ op: "install", step: "start", install_dir: retry.installDir }, null, 2)}\n`);
  const again = retry.install(["--yes"], { SS_BUSY: "80", PS_ALL: "3f2a1b" });
  assert.equal(again.status, 0, `found in review: the retry reaches the CLI, which undoes the attempt: ${again.stderr}`);
});

// Value: protects=install changes Docker's settings and restarts Docker only while holding the operation lock, and
// a lock held too long stops it with HC_LOCK_TIMEOUT before anything changes; fails_when=the restart can stop another
// operation's container, or two installs share the proposal file; why_new=found in review (bot thread); seam=stub
// flock; no_claim=flock's own locking
test("install holds the operation lock while it changes Docker's settings", (t) => {
  const h = freshHost(t);
  const result = h.install(["--yes"], { DAEMON_CHANGE: "1" });
  assert.equal(result.status, 0, result.stderr);
  const lock = result.calls.indexOf("flock -w 600 9");
  assert.ok(lock !== -1 && lock < result.calls.findIndex((line) => line.includes("host-config daemon")), result.calls.join(" | "));
  const busy = freshHost(t);
  const waited = busy.install(["--yes"], { DAEMON_CHANGE: "1", FLOCK_HOST_EXIT: "1" });
  assert.equal(waited.status, 13, waited.stderr);
  assert.match(waited.stderr, /^error\[HC_LOCK_TIMEOUT\]/m);
  assert.ok(!waited.calls.some((line) => line.includes("host-config")));
});

// Value: protects=backup runs as an operation (plan, then a unit under the lock) and is the only command that may
// write the backups: BACKUP_DIR read-write for it and read-only for status, --dest created private and mounted, root's
// SSH directory mounted read-only only when the backup copies off the server; fails_when=status can write backups,
// --dest is not mounted, a relative --dest or one on another command passes, or the keys reach a plain backup;
// why_new=backup; seam=stub commands; no_claim=Docker's mounts
test("backup is an operation that alone writes the backups, and gets the SSH keys only to copy", (t) => {
  const backups = path.join(tmpdir(), `huddlecafe-bk-${process.pid}-${Date.now()}`);
  mkdirSync(backups);
  t.after(() => rmSync(backups, { recursive: true, force: true }));
  const h = host(t, { conf: null });
  writeFileSync(path.join(h.configDir, "install.conf"), `INSTALL_DIR=${h.installDir}\nBACKUP_DIR=${backups}\n`);
  const ssh = path.join(h.base, "ssh");
  mkdirSync(ssh);
  const status = h.run(["status"], { HC_SSH_DIR: ssh });
  assert.ok(status.calls.find((line) => line.startsWith("docker run")).includes(`-v ${backups}:${backups}:ro`));

  const plain = h.run(["backup", "--keep", "3"], { HC_SSH_DIR: ssh });
  assert.equal(plain.status, 0, plain.stderr);
  const unit = plain.calls.findLast((line) => line.startsWith("systemd-run"));
  assert.ok(unit.includes(`-v ${backups}:${backups}:rw`) && unit.endsWith(`backup --phase execute --op ${unit.match(/--op (\S+)$/)[1]}`), unit);
  assert.ok(!plain.calls.slice(status.calls.length).some((line) => line.includes(`${ssh}:/root/.ssh`)), "no keys for a local backup");

  const dest = path.join(h.base, "elsewhere");
  const copy = h.run(["backup", "--dest", dest, "--copy-to", "backup@vault.example.com:/srv/b"], { HC_SSH_DIR: ssh });
  assert.equal(copy.status, 0, copy.stderr);
  const plan = copy.calls.findLast((line) => line.includes("--phase plan"));
  assert.ok(plan.includes(`-v ${dest}:${dest}`) && plan.includes(`-v ${ssh}:/root/.ssh:ro`), plan);
  assert.equal(statSync(dest).mode & 0o777, 0o700);

  // Value (extension): protects=BACKUP_COPY_TO in install.conf (the nightly job's copy, no flag) also gets root's SSH
  // directory read-only; fails_when=only --copy-to mounts the keys, so a configured copy fails its host-key check;
  // why_new=only the flag is tested; seam=stub commands; no_claim=Docker's mounts
  writeFileSync(path.join(h.configDir, "install.conf"), `INSTALL_DIR=${h.installDir}\nBACKUP_DIR=${backups}\nBACKUP_COPY_TO=backup@vault.example.com:/srv/b\n`);
  const configured = h.run(["backup"], { HC_SSH_DIR: ssh });
  assert.equal(configured.status, 0, configured.stderr);
  const configuredPlan = configured.calls.findLast((line) => line.includes("--phase plan"));
  assert.ok(configuredPlan.includes(`-v ${ssh}:/root/.ssh:ro`), configuredPlan);

  assert.equal(h.run(["backup", "--dest", "relative"]).status, 2);
  const elsewhere = h.run(["status", "--dest", "/tmp"]);
  assert.equal(elsewhere.status, 2);
  assert.match(elsewhere.stderr, /--dest is only for huddlecafe backup/);
});

// Value: protects=a BACKUP_DIR that does not exist yet is created on the host (private) and mounted before the
// backup runs, so the archive is never written into the container and lost; --dest / is refused; fails_when=the
// directory is created only inside the container; why_new=found in review (every reader); seam=stub commands;
// no_claim=Docker's mounts
test("backup creates and mounts a missing BACKUP_DIR on the host", (t) => {
  const h = host(t, { conf: null });
  const missing = path.join(h.base, "var", "backups");
  writeFileSync(path.join(h.configDir, "install.conf"), `INSTALL_DIR=${h.installDir}\nBACKUP_DIR=${missing}\n`);
  const result = h.run(["backup"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.findLast((line) => line.startsWith("systemd-run")).includes(`-v ${missing}:${missing}:rw`));
  assert.equal(statSync(missing).mode & 0o777, 0o700);
  assert.equal(h.run(["backup", "--dest", "/"]).status, 2);
  // Found in review: Docker refuses a second mount at the same path.
  const same = h.run(["backup", "--dest", `${missing}/`]);
  assert.equal(same.status, 0, same.stderr);
  const unit = same.calls.findLast((line) => line.startsWith("systemd-run"));
  assert.equal(unit.split(` ${missing}:${missing}`).length - 1, 1, unit);
});

// Value: protects=restore is an operation (plan, then a unit under the lock), the archive is mounted read-only at its
// absolute path (a relative one resolved from where the command ran), and a missing archive is refused before Docker
// could create an empty directory in its place; --undo passes its name; fails_when=the archive is writable, not
// mounted, or a missing path reaches docker; why_new=restore; seam=stub commands; no_claim=Docker's mounts
test("restore mounts the archive read-only, and refuses one that is not there", (t) => {
  const h = host(t);
  writeFileSync(path.join(h.base, "huddlecafe-20261120T033000Z.tar.gz"), "x");
  // The shim resolves a relative path from its working directory, the real path (macOS: /private/var).
  const archive = path.join(realpathSync(h.base), "huddlecafe-20261120T033000Z.tar.gz");
  const result = spawnSync(path.join(h.bin, "bash"), [shim, "restore", path.basename(archive), "--yes"], {
    cwd: h.base, env: { PATH: h.bin, HC_CONFIG_DIR: h.configDir, CALLS: h.calls }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = readFileSync(h.calls, "utf8").trim().split("\n");
  const plan = calls.findLast((line) => line.includes("--phase plan"));
  assert.ok(plan.includes(`-v ${archive}:${archive}:ro`) && plan.includes(`restore ${archive} --yes --phase plan`), plan);
  assert.ok(calls.some((line) => line.startsWith("systemd-run") && line.endsWith(`restore --phase execute --op ${plan.match(/--op (\S+)$/)[1]}`)));
  const missing = h.run(["restore", "/nowhere/huddlecafe.tar.gz"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^error\[HC_USAGE\]: \/nowhere\/huddlecafe\.tar\.gz is not a file\./m);
  const undo = h.run(["restore", "--undo", "pre-restore-20261125T100000Z", "--yes"]);
  assert.equal(undo.status, 0, undo.stderr);
  assert.ok(undo.calls.findLast((line) => line.includes("--phase plan")).includes("restore --undo pre-restore-20261125T100000Z --yes --phase plan"));
});

// Value: protects=restore --install runs install's host checks and settings (preflight, daemon.json, the sysctl)
// under the lock, uses --dir and the staged release's CLI image, mounts the archive read-only, and passes --install
// to the execute phase (which otherwise looks for an existing install); it refuses where an install exists, and
// --install belongs to restore alone; fails_when=a new server is restored without the host checks, the execute phase
// reads install.conf instead, or --install is accepted elsewhere; why_new=restore --install; seam=stub commands;
// no_claim=a real host
test("restore --install sets up the host like install, then restores into the new directory", (t) => {
  const h = freshHost(t);
  writeFileSync(h.os, 'ID=ubuntu\nVERSION_ID="26.04"\n');
  writeFileSync(path.join(h.base, "huddlecafe-20261120T033000Z.tar.gz"), "x");
  const archive = path.join(realpathSync(h.base), "huddlecafe-20261120T033000Z.tar.gz");
  const target = path.join(h.base, "srv", "huddlecafe");
  const env = { HC_OS_RELEASE: h.os, HC_MEMINFO: h.meminfo, HC_DOCKER_DIR: h.dockerDir, HC_SYSCTL_DIR: h.sysctlDir, STUB_BIN: h.bin };
  const result = h.run(["restore", "--install", archive, "--yes", "--dir", target], env);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some((line) => line.includes("host-config daemon")), "daemon.json checked as for install");
  assert.ok(existsSync(path.join(h.sysctlDir, "90-livekit.conf")), "the LiveKit sysctl set");
  const plan = result.calls.find((line) => line.includes("--phase plan"));
  const unit = result.calls.find((line) => line.startsWith("systemd-run"));
  for (const line of [plan, unit]) assert.ok(line.includes(`-v ${target}:${target} `) && line.includes(`-e HC_INSTALL_DIR=${target} `) && line.includes(`${archive}:${archive}:ro`), line);
  assert.ok(plan.includes(`${CLI_IMAGE} restore --install ${archive} --yes --dir ${target} --public-ip 203.0.113.7 --phase plan`), plan);
  assert.match(unit, / restore --install --phase execute --op \S+$/);

  const installed = freshHost(t);
  writeFileSync(path.join(installed.installDir, "VERSION"), "tag=v0.2.0\n");
  const refused = installed.run(["restore", "--install", archive, "--yes"], { ...env, HC_OS_RELEASE: installed.os, HC_MEMINFO: installed.meminfo });
  assert.equal(refused.status, 3);
  assert.match(refused.stderr, /^error\[HC_ALREADY_INSTALLED\]: Huddle Cafe v0\.2\.0 is already installed at .*\nFix: Restore into it without --install/m);
  // Found in review: no archive is refused before Docker or its settings are touched.
  const none = freshHost(t).run(["restore", "--install", "--yes"], env);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /^error\[HC_USAGE\]: restore --install needs the archive's path\./m);
  assert.ok(!none.calls.some((line) => /host-config|^systemctl|^docker run/.test(line)), none.calls.join(" | "));
  // Found in review: an attempt stopped after writing VERSION is journaled, and its rerun is let through.
  const retry = freshHost(t);
  writeFileSync(path.join(retry.installDir, "VERSION"), "tag=v0.2.0\n");
  writeFileSync(path.join(retry.configDir, "journal"), `${JSON.stringify({ op: "restore-install", step: "finish", install_dir: retry.installDir }, null, 2)}\n`);
  const again = retry.run(["restore", "--install", archive, "--yes"], { ...env, HC_OS_RELEASE: retry.os, HC_MEMINFO: retry.meminfo });
  assert.equal(again.status, 0, again.stderr);
  // Found in review: install's own rerun never undoes a finished install (VERSION with an install journal). Since
  // 10d it reaches the CLI, which only closes that record (tests/install.test.mjs), rather than being refused while
  // the record blocks every other command.
  const installed2 = freshHost(t);
  writeFileSync(path.join(installed2.installDir, "VERSION"), WHOLE_VERSION);
  writeFileSync(path.join(installed2.configDir, "journal"), `${JSON.stringify({ op: "install", step: "start", install_dir: installed2.installDir }, null, 2)}\n`);
  const closes = installed2.install(["--yes"]);
  assert.equal(closes.status, 0, closes.stderr);
  assert.doesNotMatch(closes.stderr, /HC_ALREADY_INSTALLED/);
  const elsewhere = host(t).run(["status", "--install"]);
  assert.equal(elsewhere.status, 2);
  assert.match(elsewhere.stderr, /^error\[HC_USAGE\]: --install is only for huddlecafe restore\./m);
});

// Value: protects=update is an operation (plan, then a unit under the lock), the CLI learns the shim's version (for a
// release's min_shim), the backups are mounted writable for its pre-update archive, and --to's value is not taken for
// the command; fails_when=the archive could not be written, the shim version is missing, or --to breaks parsing;
// why_new=update; seam=stub commands; no_claim=Docker's mounts
test("update runs as an operation with the backups writable and the shim's version", (t) => {
  const h = host(t);
  const backups = path.join(h.base, "backups");
  writeFileSync(path.join(h.configDir, "install.conf"), `INSTALL_DIR=${h.installDir}\nBACKUP_DIR=${backups}\n`);
  const result = h.run(["update", "--to", "v0.2.1", "--yes"]);
  assert.ok(result.calls.find((line) => line.startsWith("systemd-run")).includes(`-v ${backups}:${backups}:rw`), "the pre-update archive can be written");
  assert.equal(result.status, 0, result.stderr);
  const plan = result.calls.find((line) => line.includes("--phase plan"));
  assert.ok(plan.includes("-e HC_SHIM_VERSION=2 ") && plan.includes("update --to v0.2.1 --yes --phase plan"), plan);
  const unit = result.calls.find((line) => line.startsWith("systemd-run"));
  assert.ok(unit.includes("update --phase execute"), unit);
  const status = h.run(["status"]);
  const statusRun = status.calls.findLast((line) => line.startsWith("docker run"));
  assert.ok(statusRun.includes(`-v ${backups}:${backups}:ro`), `other commands keep the backups read-only: ${statusRun}`);
});

// Value: protects=the shim installs the newer huddlecafe command an update's plan hands over (checked as a bash
// script with a SHIM_VERSION), atomically in its own place, and runs the update again with it once
// (HC_SHIM_UPDATED); a handoff that does not read as a command is refused and changes nothing; status --env-check
// is an operation; fails_when=an unchecked file replaces the command, the update does not continue, or it loops;
// why_new=self-update and env-check; seam=stub commands; no_claim=a real /usr/local/bin
test("the shim installs a newer huddlecafe command an update hands over, and runs the update again with it", (t) => {
  const h = host(t);
  const installed = path.join(h.base, "huddlecafe");
  writeFileSync(installed, readFileSync(shim, "utf8"));
  const handoff = path.join(h.base, "new-shim");
  // Found in review: one version past the shim's own, whatever it is, so the test sees the new command installed.
  const next = Number(readFileSync(shim, "utf8").match(/^SHIM_VERSION=(\d+)$/m)[1]) + 1;
  writeFileSync(handoff, readFileSync(shim, "utf8").replace(/^SHIM_VERSION=\d+$/m, `SHIM_VERSION=${next}`));
  const result = h.run(["update", "--yes"], { SHIM_HANDOFF: handoff, HC_SHIM_PATH: installed });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`Installed version ${next} of the huddlecafe command \\(.*huddlecafe\\); continuing with it\\.`));
  assert.match(readFileSync(installed, "utf8"), new RegExp(`^SHIM_VERSION=${next}$`, "m"));
  assert.equal(statSync(installed).mode & 0o777, 0o755);
  const plans = result.calls.filter((line) => line.includes("--phase plan"));
  assert.equal(plans.length, 2, "the plan ran again with the new command");
  assert.ok(plans[1].includes("-e HC_SHIM_UPDATED=1 ") && !plans[0].includes("HC_SHIM_UPDATED=1"), plans.join("\n"));
  assert.ok(plans[1].includes("update --yes --to v0.2.1 --phase plan"), `found in review: the rerun checks the approved release: ${plans[1]}`);
  assert.ok(result.calls.some((line) => line.startsWith("systemd-run") && line.includes("update --phase execute")));
  assert.deepEqual(readdirSync(path.join(h.configDir, "ops")).filter((name) => /\.shim(-tag)?$/.test(name)), []);

  const bad = host(t);
  const kept = path.join(bad.base, "huddlecafe");
  writeFileSync(kept, readFileSync(shim, "utf8"));
  const junk = path.join(bad.base, "junk");
  writeFileSync(junk, "<html>not a script</html>\n");
  const refused = bad.run(["update", "--yes"], { SHIM_HANDOFF: junk, HC_SHIM_PATH: kept });
  assert.equal(refused.status, 3);
  assert.match(refused.stderr, /^error\[HC_UPDATE_SHIM\]: the release's huddlecafe command does not read as one\./m);
  assert.equal(readFileSync(kept, "utf8"), readFileSync(shim, "utf8"), "the command is untouched");
  assert.ok(!refused.calls.some((line) => line.startsWith("systemd-run")));

  // Found in review: a second handoff after the update is refused (no loop), and only an installed huddlecafe
  // command is replaced (run as "bash -s", $0 is bash).
  const loop = host(t);
  const loopShim = path.join(loop.base, "huddlecafe");
  writeFileSync(loopShim, readFileSync(shim, "utf8"));
  const looped = loop.run(["update", "--yes"], { SHIM_HANDOFF: handoff, SHIM_HANDOFF_ALWAYS: "1", HC_SHIM_PATH: loopShim });
  assert.equal(looped.status, 3, looped.stderr);
  assert.match(looped.stderr, /^error\[HC_UPDATE_SHIM\]: the huddlecafe command was just updated and the release still needs a newer one\./m);
  assert.equal(looped.calls.filter((line) => line.includes("--phase plan")).length, 2);
  assert.deepEqual(readdirSync(path.join(loop.configDir, "ops")).filter((name) => name.endsWith(".shim")), []);
  const notMine = host(t);
  const bashLike = path.join(notMine.base, "bash-like");
  writeFileSync(bashLike, "#!/bin/sh\necho not a huddlecafe command\n");
  const guarded = notMine.run(["update", "--yes"], { SHIM_HANDOFF: handoff, HC_SHIM_PATH: bashLike });
  assert.equal(guarded.status, 3);
  assert.match(guarded.stderr, /^error\[HC_UPDATE_SHIM\]: this huddlecafe command was not run from its installed file/m);
  assert.equal(readFileSync(bashLike, "utf8"), "#!/bin/sh\necho not a huddlecafe command\n");

  // Found in the final review: a symlink is never replaced, and a failed install leaves the command and no handoff.
  const linked = host(t);
  const real = path.join(linked.base, "real-huddlecafe");
  writeFileSync(real, readFileSync(shim, "utf8"));
  const link = path.join(linked.base, "huddlecafe");
  symlinkSync(real, link);
  assert.equal(linked.run(["update", "--yes"], { SHIM_HANDOFF: handoff, HC_SHIM_PATH: link }).status, 3);
  assert.equal(readFileSync(real, "utf8"), readFileSync(shim, "utf8"));
  const locked = host(t);
  const lockedDir = path.join(locked.base, "ro");
  mkdirSync(lockedDir);
  const lockedShim = path.join(lockedDir, "huddlecafe");
  writeFileSync(lockedShim, readFileSync(shim, "utf8"));
  chmodSync(lockedDir, 0o555);
  const failedInstall = locked.run(["update", "--yes"], { SHIM_HANDOFF: handoff, HC_SHIM_PATH: lockedShim });
  chmodSync(lockedDir, 0o755);
  assert.equal(failedInstall.status, 3, failedInstall.stderr);
  assert.match(failedInstall.stderr, /^error\[HC_UPDATE_SHIM\]: the new huddlecafe command could not be installed at /m);
  assert.equal(readFileSync(lockedShim, "utf8"), readFileSync(shim, "utf8"));
  assert.deepEqual(readdirSync(path.join(locked.configDir, "ops")).filter((name) => /\.shim(-tag)?$/.test(name)), []);

  const env = host(t).run(["status", "--env-check", "--yes"]);
  assert.equal(env.status, 0, env.stderr);
  assert.ok(env.calls.some((line) => line.startsWith("systemd-run") && line.endsWith(`status --env-check --phase execute --op ${env.calls.find((l) => l.includes("--phase plan")).match(/--op (\S+)$/)[1]}`)), env.calls.join("\n"));
  assert.equal(host(t).run(["backup", "--env-check"]).status, 2);
});

// Value: protects=the nightly backup's units: written from BACKUP_AT after an install (OnCalendar in the server's
// time, Persistent, a random delay, a start timeout past the lock wait, the installed command with --nightly),
// rewritten only when they change (a rerun restarts nothing), never duplicated by restore --install, removed by
// BACKUP_AT=off, and a time that is not one refused; fails_when=the timer is missing or wrong after an install, a
// rerun restarts it, or a bad BACKUP_AT is written; why_new=10a nightly backup; seam=stand-in systemctl and a
// temporary unit directory; no_claim=a real systemd timer firing (the real-Docker job)
test("an install writes the nightly backup's timer from BACKUP_AT, once, and --schedule rewrites or removes it", (t) => {
  const h = host(t);
  const first = h.run(["backup", "--schedule"]);
  assert.equal(first.status, 0, first.stderr);
  const service = readFileSync(path.join(h.systemdDir, "huddlecafe-backup.service"), "utf8");
  const timer = readFileSync(path.join(h.systemdDir, "huddlecafe-backup.timer"), "utf8");
  assert.match(service, /^ExecStart=\/usr\/local\/bin\/huddlecafe backup --nightly$/m);
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^TimeoutStartSec=4h$/m, "longer than the operation unit's three hours plus the 600 s lock wait");
  assert.match(timer, /^OnCalendar=\*-\*-\* 03:30:00$/m, "the default time");
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^RandomizedDelaySec=/m);
  assert.equal(statSync(path.join(h.systemdDir, "huddlecafe-backup.timer")).mode & 0o777, 0o644);
  assert.ok(first.calls.includes("systemctl enable --now huddlecafe-backup.timer"), first.calls.join(" | "));
  assert.ok(!first.calls.includes("systemctl restart huddlecafe-backup.timer"), "a new timer is started, not restarted");
  assert.ok(!first.calls.some((line) => line.startsWith("docker run")), "--schedule backs nothing up");

  // The same settings again: nothing rewritten, nothing restarted.
  rmSync(h.calls);
  const again = h.run(["backup", "--schedule"]);
  assert.equal(again.status, 0, again.stderr);
  assert.ok(!again.calls.includes("systemctl restart huddlecafe-backup.timer"), again.calls.join(" | "));
  assert.equal(readdirSync(h.systemdDir).length, 2, "one service and one timer");

  // A new time is applied; off removes both units.
  writeFileSync(path.join(h.configDir, "install.conf"), `INSTALL_DIR=${h.installDir}\nBACKUP_AT=22:05\n`);
  rmSync(h.calls);
  const moved = h.run(["backup", "--schedule"]);
  assert.equal(moved.status, 0, moved.stderr);
  assert.match(readFileSync(path.join(h.systemdDir, "huddlecafe-backup.timer"), "utf8"), /^OnCalendar=\*-\*-\* 22:05:00$/m);
  assert.ok(moved.calls.includes("systemctl restart huddlecafe-backup.timer"), "a changed time is restarted so it applies");
  writeFileSync(path.join(h.configDir, "install.conf"), `INSTALL_DIR=${h.installDir}\nBACKUP_AT=off\n`);
  const off = h.run(["backup", "--schedule"]);
  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(readdirSync(h.systemdDir), []);
  assert.ok(off.calls.includes("systemctl disable --now huddlecafe-backup.timer"));

  // A time that is not one is refused, and nothing is written.
  writeFileSync(path.join(h.configDir, "install.conf"), `INSTALL_DIR=${h.installDir}\nBACKUP_AT=3am\n`);
  const bad = h.run(["backup", "--schedule"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /error\[HC_BACKUP_AT\]/);
  assert.deepEqual(readdirSync(h.systemdDir), []);

  // --schedule and --nightly belong to backup.
  assert.equal(h.run(["status", "--schedule"]).status, 2);
});

// Value: protects=restore --install leaves one timer, as install does, and the install path writes it; fails_when=an
// install or a restore onto a new server has no nightly backup, or a second one duplicates it; why_new=10a;
// seam=the stand-in host; no_claim=a real systemd host
test("install and restore --install both leave exactly one nightly backup timer", (t) => {
  const installed = freshHost(t);
  const install = installed.install(["--yes", "--public-ip", "198.51.100.4"]);
  assert.equal(install.status, 0, install.stderr);
  assert.deepEqual(readdirSync(installed.systemdDir).sort(), ["huddlecafe-backup.service", "huddlecafe-backup.timer"]);

  // A new server for the restore, where an earlier attempt already left the units: still one of each, unchanged.
  const h = freshHost(t);
  mkdirSync(h.systemdDir);
  for (const name of readdirSync(installed.systemdDir)) writeFileSync(path.join(h.systemdDir, name), readFileSync(path.join(installed.systemdDir, name)));
  writeFileSync(path.join(h.base, "huddlecafe-20261120T033000Z.tar.gz"), "x");
  const archive = path.join(realpathSync(h.base), "huddlecafe-20261120T033000Z.tar.gz");
  const env = { HC_OS_RELEASE: h.os, HC_MEMINFO: h.meminfo, HC_DOCKER_DIR: h.dockerDir, HC_SYSCTL_DIR: h.sysctlDir, STUB_BIN: h.bin };
  const restored = h.run(["restore", "--install", archive, "--yes", "--dir", path.join(h.base, "srv", "huddlecafe")], env);
  assert.equal(restored.status, 0, restored.stderr);
  assert.deepEqual(readdirSync(h.systemdDir).sort(), ["huddlecafe-backup.service", "huddlecafe-backup.timer"]);
  assert.ok(!restored.calls.includes("systemctl restart huddlecafe-backup.timer"), "the same timer is not restarted");
});

// Value: protects=a nightly run's end is recorded for status, a refusal before the CLI starts (the lock) included,
// and the last success survives a failure; fails_when=status cannot see that the nightly backup failed or stopped;
// why_new=10a visibility; seam=the stand-in host's lock and execute phase; no_claim=the CLI's own codes for each
// failure (their own tests)
test("a nightly run records how it ended, a lock timeout included, and keeps the last success", (t) => {
  const h = host(t);
  const record = () => JSON.parse(readFileSync(path.join(h.configDir, "backup-last.json"), "utf8"));
  const ok = h.run(["backup", "--nightly"]);
  assert.equal(ok.status, 0, ok.stderr);
  const first = record();
  assert.equal(first.exit, 0);
  assert.equal(first.code, null);
  assert.equal(first.copy, "none", "no BACKUP_COPY_TO");
  assert.equal(first.last_success, first.at);
  assert.ok(ok.calls.some((line) => line.includes(" backup --json --phase execute")), "the CLI's result is read as JSON");

  // Another operation holds the lock past the wait: refused before the CLI runs, and recorded.
  rmSync(h.calls);
  const locked = h.run(["backup", "--nightly"], { FLOCK_TIMEOUT: "1" });
  assert.equal(locked.status, 13, locked.stderr);
  // Found in review: refused at the plan's own lock, which it holds through the plan; the plan never ran.
  assert.ok(!locked.calls.some((line) => line.includes("--phase plan")), locked.calls.join("\n"));
  const second = record();
  assert.equal(second.exit, 13);
  assert.equal(second.code, "HC_LOCK_TIMEOUT");
  assert.equal(second.last_success, first.last_success, "the last success is kept");
});

// Value: protects=--schedule is safe to ask about (with --help it changes nothing), answers --json with one result
// object, refuses --nightly beside it, and the unit's stop step sets the timer only after a unit that succeeded;
// an update sets it up and carries that stop step; a systemctl that refuses makes an install warn with
// HC_BACKUP_TIMER and still succeed; a nightly plan's refusal is recorded with its code; fails_when=help changes the
// host, a failed enable reads as success, updated installs get no timer, or a refused nightly run has no code;
// why_new=found in review (10a); seam=the stand-in host; no_claim=a real systemd host (the real-Docker job)
test("--schedule is safe to ask about, the timer is set after updates, and failures are said with their code", (t) => {
  const h = host(t);
  const help = h.run(["backup", "--schedule", "--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.ok(!help.calls.some((line) => line.startsWith("systemctl")), "help changes nothing");
  assert.equal(existsSync(h.systemdDir), false);

  const json = h.run(["backup", "--schedule", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const result = JSON.parse(json.stdout.trim().split("\n").at(-1));
  assert.equal(result.result, "ok");
  assert.equal(result.data.schedule.at, "03:30");

  const both = h.run(["backup", "--schedule", "--nightly"]);
  assert.equal(both.status, 2);
  assert.match(both.stderr, /--schedule and --nightly cannot be used together/);

  rmSync(h.systemdDir, { recursive: true });
  rmSync(h.calls);
  assert.equal(h.run(["backup", "--schedule", "--after-unit"], { SERVICE_RESULT: "exit-code" }).status, 0);
  assert.equal(existsSync(h.systemdDir), false, "a unit that failed sets nothing up");
  assert.equal(h.run(["backup", "--schedule", "--after-unit"], { SERVICE_RESULT: "exit-code", EXIT_STATUS: "1" }).status, 0);
  assert.equal(existsSync(h.systemdDir), false, "nor one that exited 1");
  assert.equal(h.run(["backup", "--schedule", "--after-unit"], { SERVICE_RESULT: "success" }).status, 0);
  assert.ok(existsSync(path.join(h.systemdDir, "huddlecafe-backup.timer")), "a unit that succeeded does");
  // Found in review: an install waiting for DNS or its certificate (7) and an update whose cleanup was partial (12)
  // are installed too.
  for (const status of ["7", "12"]) {
    rmSync(h.systemdDir, { recursive: true });
    assert.equal(h.run(["backup", "--schedule", "--after-unit"], { SERVICE_RESULT: "exit-code", EXIT_STATUS: status }).status, 0);
    assert.ok(existsSync(path.join(h.systemdDir, "huddlecafe-backup.timer")), `a unit that exited ${status} does`);
  }
  // Found in 10d: exit 6 kept the install running (degraded), which VERSION shows; one undone at 6 has none.
  rmSync(h.systemdDir, { recursive: true });
  assert.equal(h.run(["backup", "--schedule", "--after-unit"], { SERVICE_RESULT: "exit-code", EXIT_STATUS: "6" }).status, 0);
  assert.ok(existsSync(path.join(h.systemdDir, "huddlecafe-backup.timer")), "a unit that exited 6 with the install kept does");
  const undone = host(t, { version: null });
  assert.equal(undone.run(["backup", "--schedule", "--after-unit"], { SERVICE_RESULT: "exit-code", EXIT_STATUS: "6" }).status, 0);
  assert.equal(existsSync(undone.systemdDir), false, "one that exited 6 and was undone does not");

  // An update sets it up (installs made before it had none) and carries the stop step for a dropped session.
  const u = host(t);
  const updated = u.run(["update", "--to", "v0.2.1", "--yes"]);
  assert.equal(updated.status, 0, updated.stderr);
  assert.ok(existsSync(path.join(u.systemdDir, "huddlecafe-backup.timer")), "an update sets up the nightly backup");
  assert.ok(updated.calls.find((line) => line.startsWith("systemd-run")).includes("ExecStopPost=-/usr/local/bin/huddlecafe backup --schedule --after-unit"));

  // Found in review: an install that ends waiting for DNS or its certificate (exit 7) gets its nightly backup.
  const waiting = freshHost(t);
  const pending = waiting.install(["--yes", "--public-ip", "198.51.100.4"], { EXEC_EXIT: "7" });
  assert.equal(pending.status, 7, pending.stderr);
  assert.deepEqual(readdirSync(waiting.systemdDir).sort(), ["huddlecafe-backup.service", "huddlecafe-backup.timer"]);
  const failedInstall = freshHost(t);
  assert.equal(failedInstall.install(["--yes", "--public-ip", "198.51.100.4"], { EXEC_EXIT: "1" }).status, 1);
  assert.equal(existsSync(failedInstall.systemdDir), false, "a failed install sets nothing up");
  // Found in 10d: an install kept at exit 6 (running, degraded) gets its nightly backup too.
  const degraded = freshHost(t);
  assert.equal(degraded.install(["--yes", "--public-ip", "198.51.100.4"], { EXEC_EXIT: "6", EXEC_VERSION: "1" }).status, 6);
  assert.deepEqual(readdirSync(degraded.systemdDir).sort(), ["huddlecafe-backup.service", "huddlecafe-backup.timer"]);

  // systemd refuses: the install still succeeds, and says why the nightly backup is not set up.
  const refused = freshHost(t);
  const install = refused.install(["--yes", "--public-ip", "198.51.100.4"], { SYSTEMCTL_FAIL: "enable" });
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stderr, /warning\[HC_BACKUP_TIMER\]: systemctl could not enable huddlecafe-backup\.timer/);
  assert.doesNotMatch(install.stderr, /Nightly backup: every day/);
  const schedule = host(t).run(["backup", "--schedule"], { SYSTEMCTL_FAIL: "enable" });
  assert.equal(schedule.status, 3);
  assert.match(schedule.stderr, /error\[HC_BACKUP_TIMER\]/);

  // A nightly run its plan refused is recorded with the plan's code.
  const n = host(t);
  const planRefused = n.run(["backup", "--nightly"], { PLAN_EXIT: "3", PLAN_STDOUT: '{"operation":"backup","stage":"plan","result":"failed","code":"HC_COPY_HOST_KEY"}' });
  assert.equal(planRefused.status, 3);
  const record = JSON.parse(readFileSync(path.join(n.configDir, "backup-last.json"), "utf8"));
  assert.deepEqual([record.exit, record.code], [3, "HC_COPY_HOST_KEY"]);
});

// Value: protects=the applied schedule's "since" stays while BACKUP_AT stays (so a timer that never runs turns
// stale) and moves when it changes; --nightly --help records nothing; a nightly run's operation unit is stopped
// after three hours; fails_when=since resets on every update, help writes a fake success, or a stalled copy holds the
// lock; why_new=found in review (10a); seam=the stand-in host; no_claim=a real timer
test("the applied schedule keeps its since, help records nothing, and a nightly operation has a time limit", (t) => {
  const h = host(t);
  const since = () => JSON.parse(readFileSync(path.join(h.configDir, "backup-schedule"), "utf8")).since;
  assert.equal(h.run(["backup", "--schedule"]).status, 0);
  const first = since();
  writeFileSync(path.join(h.configDir, "backup-schedule"), JSON.stringify({ at: "03:30", since: "2026-11-01T00:00:00Z" }));
  assert.equal(h.run(["backup", "--schedule"]).status, 0);
  assert.equal(since(), "2026-11-01T00:00:00Z", "the same time keeps its since");
  writeFileSync(path.join(h.configDir, "install.conf"), `INSTALL_DIR=${h.installDir}\nBACKUP_AT=22:05\n`);
  assert.equal(h.run(["backup", "--schedule"]).status, 0);
  assert.notEqual(since(), "2026-11-01T00:00:00Z", "a new time starts its own since");
  assert.ok(first);

  const help = h.run(["backup", "--nightly", "--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(existsSync(path.join(h.configDir, "backup-last.json")), false, "help is not a recorded run");

  const nightly = h.run(["backup", "--nightly"]);
  assert.equal(nightly.status, 0, nightly.stderr);
  assert.ok(nightly.calls.find((line) => line.startsWith("systemd-run")).includes("-p RuntimeMaxSec=3h"));
});

// Value: protects=a unit an admin masked (a link to /dev/null) is never written through or removed, and its target is
// untouched; BACKUP_AT=off with a timer that will not stop is an error, never recorded as off; fails_when=--schedule
// changes /dev/null for the whole host, or reports a timer off that still runs; why_new=found in review (10a);
// seam=a temporary unit directory and stand-in systemctl; no_claim=a real systemd mask
test("--schedule never writes through a masked unit, and off fails when the timer will not stop", (t) => {
  const h = host(t);
  mkdirSync(h.systemdDir);
  const devnull = path.join(h.base, "null");
  writeFileSync(devnull, "");
  chmodSync(devnull, 0o666);
  symlinkSync(devnull, path.join(h.systemdDir, "huddlecafe-backup.service"));
  const masked = h.run(["backup", "--schedule"]);
  assert.equal(masked.status, 3);
  assert.match(masked.stderr, /error\[HC_BACKUP_TIMER\]: .*huddlecafe-backup\.service is a link or not a plain file \(masked\?\)/);
  assert.equal(statSync(devnull).mode & 0o777, 0o666, "the mask's target is untouched");
  assert.equal(readFileSync(devnull, "utf8"), "");

  // Found in review: masked to /dev/null is already off, so BACKUP_AT=off is applied and recorded, the masks kept;
  // a link elsewhere is still refused.
  const m = host(t);
  mkdirSync(m.systemdDir);
  for (const name of ["huddlecafe-backup.service", "huddlecafe-backup.timer"]) symlinkSync("/dev/null", path.join(m.systemdDir, name));
  writeFileSync(path.join(m.configDir, "install.conf"), `INSTALL_DIR=${m.installDir}\nBACKUP_AT=off\n`);
  const maskedOff = m.run(["backup", "--schedule"]);
  assert.equal(maskedOff.status, 0, maskedOff.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(m.configDir, "backup-schedule"), "utf8")).at, "off");
  assert.deepEqual(readdirSync(m.systemdDir).sort().map((name) => readlinkSync(path.join(m.systemdDir, name))), ["/dev/null", "/dev/null"], "the masks are kept");
  assert.ok(!maskedOff.calls.some((line) => line.startsWith("systemctl disable")), maskedOff.calls.join(" | "));
  writeFileSync(path.join(h.configDir, "install.conf"), `INSTALL_DIR=${h.installDir}\nBACKUP_AT=off\n`);
  assert.equal(h.run(["backup", "--schedule"]).status, 3, "a link elsewhere, with off");
  assert.equal(readFileSync(devnull, "utf8"), "");

  const o = host(t);
  assert.equal(o.run(["backup", "--schedule"]).status, 0);
  writeFileSync(path.join(o.configDir, "install.conf"), `INSTALL_DIR=${o.installDir}\nBACKUP_AT=off\n`);
  const stuck = o.run(["backup", "--schedule"], { SYSTEMCTL_FAIL: "disable" });
  assert.equal(stuck.status, 3);
  assert.match(stuck.stderr, /error\[HC_BACKUP_TIMER\]: systemctl could not stop huddlecafe-backup\.timer/);
  assert.equal(JSON.parse(readFileSync(path.join(o.configDir, "backup-schedule"), "utf8")).at, "03:30", "not recorded as off");
});

// Value: protects=with no terminal, an install missing a flag its mail provider needs (or any answer) is refused by
// the shim before Docker is installed, its settings change or it restarts (other containers on the host with it),
// naming every missing flag; a mail server with no user name (other, --smtp-user -) needs no password;
// fails_when=a provisioning script's typo restarts the host's Docker before the CLI's plan finds it; why_new=found in
// 10d final review; seam=stub host tools; no_claim=a real terminal (have_tty)
test("an unattended install missing an answer is refused before the host is touched", (t) => {
  for (const [args, missing] of [
    [["--smtp-preset", "ses"], "--smtp-user --smtp-region"],
    [["--smtp-preset", "mailgun"], "--smtp-user"],
    [["--smtp-preset", "other", "--smtp-host", "relay.example.com"], "--smtp-port --smtp-secure --smtp-user"],
  ]) {
    const h = freshHost(t);
    const refused = h.install(["--yes", ...args], { DAEMON_CHANGE: "1" });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, new RegExp(`^error\\[HC_NO_TTY\\]: there is no terminal to ask on, and these answers are missing: ${missing}; nothing was changed\\.`, "m"));
    assert.ok(!refused.calls.some((line) => /^(docker run|systemctl|sysctl|get-docker)/.test(line)), refused.calls.join(" | "));
    assert.equal(existsSync(path.join(h.dockerDir, "daemon.json")), false, "daemon.json untouched");
  }
  const noUser = freshHost(t);
  const relay = noUser.install(["--yes", "--smtp-preset", "other", "--smtp-host", "relay.example.com", "--smtp-port", "25", "--smtp-secure", "none", "--smtp-user", "-"],
    { HUDDLECAFE_SMTP_PASSWORD: "" });
  assert.equal(relay.status, 0, relay.stderr);
  const noPassword = freshHost(t);
  assert.match(noPassword.install(["--yes"], { HUDDLECAFE_SMTP_PASSWORD: "" }).stderr, /these answers are missing: --smtp-password-file;/);
  // Found in a release rehearsal: no user name with a password (the file or the variable) is refused here, before the
  // host is touched, not by the settings check once Docker was changed and the images downloaded.
  const relayArgs = ["--yes", "--smtp-preset", "other", "--smtp-host", "relay.example.com", "--smtp-port", "25", "--smtp-secure", "none", "--smtp-user", "-"];
  const passwordFile = path.join(freshHost(t).configDir, "..", "smtp-password");
  writeFileSync(passwordFile, "a-password\n");
  for (const [extraArgs, env] of [[[], {}], [["--smtp-password-file", passwordFile], { HUDDLECAFE_SMTP_PASSWORD: "" }]]) {
    const h = freshHost(t);
    const both = h.install([...relayArgs, ...extraArgs], { DAEMON_CHANGE: "1", ...env });
    assert.equal(both.status, 2, both.stderr);
    assert.match(both.stderr, /^error\[HC_USAGE\]: --smtp-user - is a mail server with no user name, which takes no password, but a password was given; nothing was changed\./m);
    assert.ok(!both.calls.some((line) => /^(docker run|systemctl|sysctl|get-docker)/.test(line)), both.calls.join(" | "));
    assert.equal(existsSync(path.join(h.dockerDir, "daemon.json")), false, "daemon.json untouched");
  }
});

// Value: protects=once an operation's unit has ended, its plan (which holds the SMTP password for an install) is gone,
// also when the execute never ran (the container did not start, the lock timed out); fails_when=the plan is left for
// the daily sweep; why_new=found in review (carried to PR 12); seam=a stub systemd-run that fails before the execute;
// no_claim=a real systemd
test("an operation's plan is removed once its unit ends, even when the execute never ran", (t) => {
  const h = host(t);
  for (const exit of ["125", "13"]) {
    const result = h.run(["login-link", "--to-file"], { SYSTEMD_EXIT: exit });
    assert.notEqual(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(path.join(h.configDir, "ops")).filter((name) => /^login-link-.*\.json$/.test(name)), [], `exit ${exit}: no plan left`);
  }
});

// Value: protects=the disk is checked again once the plan has pulled the images (onto Docker's disk, maybe another one),
// before anything is installed, so an install never starts on a disk about to fill; fails_when=the only check is the
// one before the download; why_new=found in review (carried to PR 12); seam=a stub df that answers less after the
// plan; no_claim=real image sizes
test("install checks the disk again after the images are downloaded", (t) => {
  const h = freshHost(t);
  const result = h.install(["--yes"], { DF_AFTER_PLAN: String(6 * 1024 * 1024) });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /^error\[HC_SHIM_LOW_DISK\]: only 6 GB is free under .*; with the release downloaded \(and a restore's archive unpacked\), the install needs 10 GB to run/m);
  assert.ok(!result.calls.some((line) => line.startsWith("systemd-run")), "nothing is installed");
});

// Value: protects=what the release workflow runs before it publishes (the release's own command, the release staged
// in release/, nothing installed): install --help and restore --install --help reach the CLI image release.json names,
// read-only; fails_when=either needs an install, a lock or systemd, and the release gate fails or is dropped;
// why_new=found in review (carried to PR 12: the gate tests the real hand-over); seam=stub docker; no_claim=the
// published image
test("before anything is installed, install --help and restore --install --help run from the staged release", (t) => {
  for (const args of [["install", "--help"], ["restore", "--install", "--help"]]) {
    const h = freshHost(t);
    const result = h.run(args);
    assert.equal(result.status, 0, result.stderr);
    const run = result.calls.find((line) => line.startsWith("docker run"));
    assert.ok(run && run.includes(`${CLI_IMAGE} ${args.join(" ")}`), result.calls.join("\n"));
    assert.ok(!result.calls.some((line) => /^(systemd-run|flock|systemctl)/.test(line)), "read-only");
  }
});

// Value: protects=a rerun that only closes a finished install's record installs nothing, so it is not held to a new
// install's checks (free disk, every answer) and never changes Docker's settings or restarts it; the unattended check
// infers the preset other from --smtp-host and takes an empty --smtp-user as no user, as the CLI does; a public
// address that cannot be detected is refused before the host is touched; a restore refused on disk after its plan
// leaves no unpacked archive; the disk checks look where Docker really keeps its data; fails_when=closing the record
// needs 20 GB or restarts the live install, CI's relay (--smtp-user "") or a --smtp-host script is refused, Docker
// restarts before --public-ip is asked for, or the unpacked archive fills the next attempt's disk; why_new=found in
// review (PR 12 round 1); seam=stub host tools; no_claim=a real terminal
test("the shim's checks match what each run needs, and leave nothing behind when they refuse", (t) => {
  const done = freshHost(t);
  // Whole: every key (found in review: one cut short is not a finished install). Its CLI image is an older one: the
  // rerun must still run the staged release's (which can close the record), and mount no password file.
  writeFileSync(path.join(done.installDir, "VERSION"), ["tag=v0.1.9", "commit=c0ffee", "app_image=a", `cli_image=ghcr.io/metadot/huddlecafe-cli@sha256:${"0".repeat(64)}`, "livekit_image=l:1", "caddy_image=c:1", "redis_image=r:1", ""].join("\n"));
  writeFileSync(path.join(done.configDir, "journal"), `${JSON.stringify({ op: "install", step: "start", install_dir: done.installDir }, null, 2)}\n`);
  const passwordFile = path.join(done.base, "smtp-password");
  writeFileSync(passwordFile, "x\n");
  const closing = done.run(["install", "--yes", "--smtp-password-file", "relative/smtp-password"], { ...done.env, DF_FREE: String(15 * 1024 * 1024), DAEMON_CHANGE: "1" });
  assert.equal(closing.status, 0, closing.stderr);
  const closePlan = closing.calls.find((line) => line.includes("--phase plan"));
  assert.ok(closePlan.includes(`${CLI_IMAGE} install`), `the staged release's CLI: ${closePlan}`);
  assert.ok(!closePlan.includes("/run/huddlecafe/smtp-password:ro"), "no password file mounted");
  assert.ok(!closing.calls.some((line) => /^(systemctl restart docker|sysctl|get-docker)/.test(line) || line.includes("host-config")), closing.calls.join(" | "));
  assert.equal(existsSync(path.join(done.dockerDir, "daemon.json")), false, "Docker's settings untouched");

  const host1 = freshHost(t);
  const inferred = host1.run(["install", "--yes", "--app-domain", "office.example.com", "--admin-email", "ops@example.com", "--smtp-from", "noreply@example.com",
    "--smtp-host", "relay.example.com", "--smtp-port", "25", "--smtp-secure", "none", "--smtp-user", ""], host1.env);
  assert.equal(inferred.status, 0, inferred.stderr);

  const noIp = freshHost(t);
  const refused = noIp.install(["--yes"], { PUBLIC_IP2: "198.51.100.77", DAEMON_CHANGE: "1" });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /^error\[HC_NO_TTY\]: this server's public IPv4 address could not be detected, and there is no terminal to ask on; nothing was changed\./m);
  assert.ok(!refused.calls.some((line) => /^(systemctl restart docker|get-docker)/.test(line) || line.includes("host-config")), refused.calls.join(" | "));

  const tight = freshHost(t);
  const tightArchive = path.join(realpathSync(tight.base), "huddlecafe-20261120T033000Z.tar.gz");
  writeFileSync(tightArchive, "x");
  const restore = tight.run(["restore", "--install", tightArchive, "--yes"], { ...tight.env, DF_AFTER_PLAN: String(6 * 1024 * 1024) });
  assert.equal(restore.status, 3, restore.stderr);
  assert.match(restore.stderr, /HC_SHIM_LOW_DISK\]: only 6 GB is free .*a restore's archive unpacked/);
  assert.deepEqual(readdirSync(tight.installDir).filter((name) => name.startsWith(".restore-")), [], "no unpacked archive left");

  const root = freshHost(t);
  const dockerRoot = path.join(root.base, "docker-data");
  mkdirSync(dockerRoot);
  assert.equal(root.install(["--yes"], { DOCKER_ROOT: dockerRoot }).status, 0);
  assert.ok(readFileSync(root.calls, "utf8").includes(`df -Pk ${dockerRoot}`), "Docker's own data directory is checked");
});

// Value: protects=the round-2 gaps: restore --install needs --yes when the CLI cannot ask (its go-ahead), an empty
// flag value is no answer, a restore's unpacked data must fit Docker's disk with room to spare, and a restore whose
// execute never began leaves no unpacked archive; fails_when=any of these is found only after Docker was changed, or
// leaves the archive's data and secrets on disk; why_new=found in review (PR 12 round 2); seam=stub host tools;
// no_claim=real archive sizes
test("restore --install and empty answers are checked before the host, and a restore cleans up what it unpacked", (t) => {
  const restoreArgs = (h) => {
    const file = path.join(realpathSync(h.base), "huddlecafe-20261120T033000Z.tar.gz");
    writeFileSync(file, "x");
    return ["restore", "--install", file];
  };
  const noYes = freshHost(t);
  const refused = noYes.run(restoreArgs(noYes), { ...noYes.env, DAEMON_CHANGE: "1" });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /^error\[HC_NO_TTY\]: there is no terminal to ask on, and --yes is missing; nothing was changed\./m);
  assert.ok(!refused.calls.some((line) => line.includes("host-config") || line.startsWith("systemctl restart docker")));

  const empty = freshHost(t);
  const emptyRegion = empty.install(["--yes", "--smtp-preset", "ses", "--smtp-user", "ses-user", "--smtp-region", ""]);
  assert.equal(emptyRegion.status, 2, emptyRegion.stderr);
  assert.match(emptyRegion.stderr, /these answers are missing: --smtp-region;/);

  const big = freshHost(t);
  const dockerRoot = path.join(big.base, "docker-data");
  mkdirSync(dockerRoot);
  const sized = big.run([...restoreArgs(big), "--yes"], { ...big.env, DOCKER_ROOT: dockerRoot, DF_AFTER_PLAN: String(11 * 1024 * 1024), STAGED_KB: String(2 * 1024 * 1024) });
  assert.equal(sized.status, 3, sized.stderr);
  assert.match(sized.stderr, /HC_SHIM_LOW_DISK\]: the archive's data is 2048 MB and Docker's disk has 11264 MB free; the restore needs that and 10 GB more there/);
  assert.deepEqual(readdirSync(big.installDir).filter((name) => name.startsWith(".restore-")), []);

  const never = freshHost(t);
  const stopped = never.run([...restoreArgs(never), "--yes"], { ...never.env, SYSTEMD_EXIT: "13" });
  assert.notEqual(stopped.status, 0);
  assert.deepEqual(readdirSync(never.installDir).filter((name) => name.startsWith(".restore-")), [], "no unpacked archive left");
});

// Value: protects=a low-disk refusal before this run has an operation never removes another run's unpacked archive
// (op_id from the environment is ignored), and restore --install needs --public-ip when detection fails, before the
// host is touched; fails_when=an exported op_id makes the shim delete another operation's staging, or a restore with
// no detectable address restarts Docker before the CLI asks for it; why_new=found in review (PR 12 round 2);
// seam=stub host tools; no_claim=none
test("the shim never acts on an inherited operation, and a restore needs --public-ip when it cannot be detected", (t) => {
  const h = freshHost(t);
  mkdirSync(path.join(h.installDir, ".restore-someone-else"));
  const low = h.install(["--yes"], { op_id: "someone-else", DF_FREE: String(8 * 1024 * 1024) });
  assert.equal(low.status, 3, low.stderr);
  assert.ok(existsSync(path.join(h.installDir, ".restore-someone-else")), "another run's staging is left alone");

  const r = freshHost(t);
  const file = path.join(realpathSync(r.base), "huddlecafe-20261120T033000Z.tar.gz");
  writeFileSync(file, "x");
  const noIp = r.run(["restore", "--install", file, "--yes"], { ...r.env, PUBLIC_IP2: "198.51.100.77", DAEMON_CHANGE: "1" });
  assert.equal(noIp.status, 2, noIp.stderr);
  assert.match(noIp.stderr, /^error\[HC_NO_TTY\]: this server's public IPv4 address could not be detected/m);
  assert.ok(!noIp.calls.some((line) => line.includes("host-config") || line.startsWith("systemctl restart docker")));
});

// Value: protects=a finished restore's record closes without a new install's checks (free disk, the public address,
// host settings); a mistyped preset or security mode, and an empty --public-ip, are refused before the host is touched;
// a CLI image that cannot be pulled shows Docker's own message; fails_when=closing a restore needs 20 GB or restarts
// Docker, a typo restarts Docker before the CLI refuses it, or the release gate loses the registry's reason;
// why_new=found in review (PR 12 final); seam=stub host tools; no_claim=a real registry
test("a finished restore closes plainly, typos are refused before the host, and a failed pull says why", (t) => {
  const r = freshHost(t);
  writeFileSync(path.join(r.installDir, "VERSION"), WHOLE_VERSION);
  writeFileSync(path.join(r.configDir, "journal"), `${JSON.stringify({ op: "restore-install", step: "finish", install_dir: r.installDir }, null, 2)}\n`);
  const file = path.join(realpathSync(r.base), "huddlecafe-20261120T033000Z.tar.gz");
  writeFileSync(file, "x");
  const closing = r.run(["restore", "--install", file], { ...r.env, DF_FREE: String(12 * 1024 * 1024), PUBLIC_IP2: "198.51.100.77", DAEMON_CHANGE: "1" });
  assert.equal(closing.status, 0, closing.stderr);
  assert.ok(!closing.calls.some((line) => line.includes("host-config") || line.startsWith("systemctl restart docker")));

  for (const [args, message] of [
    [["--smtp-preset", "Gmail"], /--smtp-preset takes resend, postmark, sendgrid, mailgun, ses or other, not "Gmail"/],
    [["--smtp-preset", "other", "--smtp-host", "relay.example.com", "--smtp-port", "25", "--smtp-secure", "tls1", "--smtp-user", "-"], /--smtp-secure takes tls, starttls or none, not "tls1"/],
    [["--public-ip", ""], /this server's public IPv4 address could not be detected/],
  ]) {
    const h = freshHost(t);
    const refused = h.install(["--yes", ...args], { DAEMON_CHANGE: "1", ...(args.includes("--public-ip") ? { PUBLIC_IP2: "198.51.100.77" } : {}) });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, message);
    assert.ok(!refused.calls.some((line) => line.includes("host-config") || line.startsWith("systemctl restart docker")), refused.calls.join(" | "));
  }

  const pull = host(t);
  const failed = pull.run(["status"], { IMAGE_MISSING: "1" });
  assert.equal(failed.status, 3);
  assert.match(failed.stderr, /Error response from daemon: denied\nerror\[HC_SHIM_IMAGE_MISSING\]: .*could not be pulled \(Docker's message is above\)/);
});

// Value: protects=an empty or several-line --smtp-password-file is refused before the host is touched, as the CLI
// would refuse it after; fails_when=a missing password restarts Docker first; why_new=found in review (PR 12 bot);
// seam=stub host tools; no_claim=none
test("an unusable password file is refused before the host is touched", (t) => {
  // Found in review: a Windows line ending alone is empty too, and a stray \r is a line break the CLI refuses.
  for (const body of ["", "\n", "\r\n", "one\ntwo\n", "one\rtwo\n"]) {
    const h = freshHost(t);
    const file = path.join(h.base, "smtp-password");
    writeFileSync(file, body);
    const refused = h.install(["--yes", "--smtp-password-file", file], { DAEMON_CHANGE: "1", HUDDLECAFE_SMTP_PASSWORD: "" });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /--smtp-password-file must hold the password on one line; nothing was changed/);
    assert.ok(!refused.calls.some((line) => line.includes("host-config") || line.startsWith("systemctl restart docker")), JSON.stringify(body));
  }
  const ok = freshHost(t);
  const file = path.join(ok.base, "smtp-password");
  for (const body of ["re_123\n", "re_123\r\n", "re_123"]) {
    writeFileSync(file, body);
    assert.equal(ok.install(["--yes", "--smtp-password-file", file], { HUDDLECAFE_SMTP_PASSWORD: "" }).status, 0, JSON.stringify(body));
  }
});
