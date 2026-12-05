import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

