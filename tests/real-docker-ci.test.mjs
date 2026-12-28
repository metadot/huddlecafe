import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { testHarness } from "../scripts/cli/test-harness.mjs";

// The real-Docker CI job: .github/workflows/real-docker.yml runs steps of
// scripts/ci/real-docker.sh on a GitHub runner. Running them needs Docker and
// systemd, so here only the wiring is checked; the job itself is the real test.

const script = "scripts/ci/real-docker.sh";
const workflow = readFileSync(".github/workflows/real-docker.yml", "utf8");
const source = readFileSync(script, "utf8");
const steps = source.match(/^\t\t([a-z|-]+)\) ;;$/m)?.[1].split("|") ?? [];

// Value: protects=every step the workflow runs is one the script knows and defines, an unknown step stops before
// anything happens, and the harness file the script writes holds only settings test-harness.mjs accepts;
// fails_when=a renamed step leaves the workflow calling nothing (a silent green), a typo runs a partial job, or the
// script writes a harness file the CLI would refuse; why_new=the real-Docker job; seam=file text and the script run
// with no Docker; no_claim=the steps' behaviour (the CI job runs them)
test("the workflow runs only steps the script defines, and the script writes a harness file the CLI accepts", (t) => {
  assert.ok(steps.length >= 10, "the script lists its steps");
  for (const step of steps) assert.match(source, new RegExp(`^step_${step.replaceAll("-", "_")}\\(\\) \\{$`, "m"), `step ${step} is defined`);
  const called = [...workflow.matchAll(/run: scripts\/ci\/real-docker\.sh ([a-z -]+)$/gm)].flatMap((match) => match[1].trim().split(/\s+/));
  assert.ok(called.length >= 10);
  for (const step of called) assert.ok(steps.includes(step), `the workflow calls ${step}, which the script defines`);
  for (const step of steps.filter((name) => name !== "report")) assert.ok(called.includes(step), `the workflow runs ${step}`);
  // Found in review: every file the CLI image copies is watched, so the filter cannot drift from the image.
  const copied = [...readFileSync("Dockerfile.cli", "utf8").matchAll(/^COPY (.+) \S+$/gm)].flatMap((match) => match[1].trim().split(/\s+/));
  assert.ok(copied.length >= 4);
  const watched = [...workflow.matchAll(/^ {6}- "([^"]+)"$/gm)].map((match) => match[1]);
  for (const file of copied) {
    assert.ok(watched.some((entry) => entry === file || (entry.endsWith("/**") && `${file}/`.startsWith(entry.slice(0, -2)))), `the workflow runs when ${file} (in the CLI image) changes`);
  }
  // A change to what the job checks runs the job (candidate mail lives in these).
  for (const watched of ["scripts/cli/**", "scripts/huddlecafe", "scripts/release/**", "scripts/ci/real-docker.sh", "src/instrumentation.ts", "src/lib/mail/**", "drizzle/**", "Dockerfile", "Dockerfile.cli", "Caddyfile", "docker-compose.production.yml"]) {
    assert.ok(workflow.includes(`      - "${watched}"`), `the workflow runs when ${watched} changes`);
  }

  const work = mkdtempSync(path.join(tmpdir(), "huddlecafe-ci-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const unknown = spawnSync("bash", [script, "install", "instal"], { encoding: "utf8", env: { PATH: process.env.PATH, HC_CI_WORK: work, GITHUB_ACTIONS: "true" } });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /FAIL: unknown step instal/);
  assert.doesNotMatch(unknown.stdout, /== install/, "nothing runs before the bad step is found");
  const usage = spawnSync("bash", [script], { encoding: "utf8", env: { PATH: process.env.PATH, HC_CI_WORK: work } });
  assert.equal(usage.status, 2);
  // Found in review: outside a CI runner nothing runs, wipes included.
  const outside = spawnSync("bash", [script, "fresh-server"], { encoding: "utf8", env: { PATH: process.env.PATH, HC_CI_WORK: work } });
  assert.notEqual(outside.status, 0);
  assert.match(outside.stderr, /runs only on a GitHub Actions runner/);
  assert.doesNotMatch(outside.stdout, /== wipe/);

  const harness = source.match(/printf '(RELEASE_ORIGIN=%s\\nTLS=hostname-only\\nCADDY=local_certs\\n)' "\$ORIGIN"/)?.[1];
  const origin = source.match(/^ORIGIN=(\S+)$/m)?.[1];
  assert.ok(harness && origin, "the host step writes the harness file");
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-ci-harness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "test-harness");
  writeFileSync(file, harness.replaceAll("\\n", "\n").replace("%s", origin), { mode: 0o600 });
  assert.deepEqual({ ...testHarness({ HC_CONFIG_DIR: dir }), file: null }, { file: null, origin, tls: "hostname-only", caddy: "local_certs" });
});

// Value: protects=on a runner whose own proxy holds port 443 the job stops it and puts DNS back, and any other
// listener is left for the installer to report; fails_when=the job reaches the installer with the proxy on 443, stops a
// program it does not know, or goes on when the proxy comes back; why_new=GitHub's outbound-proxy on some runners;
// seam=the script run with fake host commands; no_claim=the real proxy's behaviour (the CI job meets it)
test("free-port stops only the runner's own proxy, and fails when the port stays taken", (t) => {
  const listening = (name) => `LISTEN 0 4096 127.0.0.2:443 0.0.0.0:* users:(("${name}",pid=1937,fd=4))`;
  const run = (listener, { respawns = false } = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-ci-port-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const state = path.join(dir, "listener");
    const log = path.join(dir, "log");
    if (listener) writeFileSync(state, listening(listener));
    const fake = (name, body) => writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fake("sudo", 'exec "$@"');
    fake("ss", `[ ! -f "${state}" ] || cat "${state}"`);
    fake("ln", `echo "ln $*" >> "${log}"`);
    fake("pkill", `echo "pkill $*" >> "${log}"${respawns ? "" : `\n[ "$2" != outbound-proxy ] || rm -f "${state}"`}`);
    fake("getent", "echo 192.0.2.1 api.github.com");
    fake("sleep", ":");
    const result = spawnSync("bash", [script, "free-port"], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, HC_CI_WORK: path.join(dir, "work"), GITHUB_ACTIONS: "true" } });
    return { ...result, did: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
  };

  const proxy = run("outbound-proxy");
  assert.equal(proxy.status, 0, proxy.stderr);
  assert.deepEqual(proxy.did, ["ln -sfn /run/systemd/resolve/stub-resolv.conf /etc/resolv.conf", "pkill -x dns-resolver", "pkill -x outbound-proxy"]);
  assert.match(proxy.stdout, /port 443 is free/);

  for (const other of [null, "nginx"]) {
    const result = run(other);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.did, [], `${other ?? "a free port"} is left alone`);
  }

  const back = run("outbound-proxy", { respawns: true });
  assert.equal(back.status, 1);
  assert.match(back.stderr, /FAIL: port 443 is still taken after stopping outbound-proxy/);
});

// Value: protects=the interrupted-update check kills the update at the step it names, and says why when it could not;
// fails_when=a finished update (no journal) ends the job without a message, or another step is taken for the wanted
// one; why_new=the job missed the short candidate step and stopped silently; seam=the script's function run with fake
// host commands and a journal file; no_claim=how long the real step lasts (the CI job meets it)
test("kill_unit_at_step kills at the named step, and says so when the operation finished first", (t) => {
  const watcher = source.match(/^kill_unit_at_step\(\) \{\n[\s\S]*?^\}$/m)?.[0];
  assert.ok(watcher, "the script defines kill_unit_at_step");
  const run = (first, next) => {
    const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-ci-kill-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const journal = path.join(dir, "journal");
    const log = path.join(dir, "log");
    const entry = (step) => `${JSON.stringify({ op: "update", step, reached: step }, null, 2)}\n`;
    if (first) writeFileSync(journal, entry(first));
    if (next) writeFileSync(path.join(dir, "next"), entry(next));
    const fake = (name, body) => writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fake("sudo", 'exec "$@"');
    fake("systemctl", `echo "systemctl $*" >> "${log}"`);
    // Each look is followed by a sleep: the operation moves on (or finishes) there, so no timing is involved.
    fake("sleep", `if [ -f "${dir}/next" ]; then mv "${dir}/next" "${journal}"; else rm -f "${journal}"; fi`);
    const result = spawnSync("bash", ["-euo", "pipefail", "-c", `${watcher}\nkill_unit_at_step the-unit candidate "${journal}"`], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}` } });
    return { ...result, did: existsSync(log) ? readFileSync(log, "utf8").trim() : "" };
  };

  for (const steps of [["candidate"], ["files", "candidate"]]) {
    const killed = run(...steps);
    assert.equal(killed.status, 0, killed.stderr);
    assert.equal(killed.did, "systemctl kill --signal=KILL the-unit");
  }

  for (const [steps, last] of [[["files", "validate"], "validate"], [[], "none"]]) {
    const missed = run(...steps);
    assert.equal(missed.status, 1);
    assert.equal(missed.did, "", "nothing is killed at another step");
    assert.match(missed.stderr, new RegExp(`finished before it was seen at step candidate \\(last step seen: ${last}\\)`));
  }
});
