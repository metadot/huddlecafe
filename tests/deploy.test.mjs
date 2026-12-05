import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = process.cwd();
const deployScript = readFileSync(path.join(root, "scripts/deploy.sh"), "utf8");
const composeFile = readFileSync(path.join(root, "docker-compose.production.yml"), "utf8");
// A value in the server's .env.production that must never reach the terminal.
const SECRET = "server-secret-4d1f";
const makefile = readFileSync(path.join(root, "Makefile"), "utf8");

// Run scripts/deploy.sh against stub ssh/rsync/curl binaries in a throwaway
// git repo, so verbosity is proven by the transcript, not by reading strings.
// The stubs emulate the real tools' silences: an ssh build whose output is
// redirected to a remote log prints nothing locally, and rsync without
// --stats prints no transfer summary.
//
// Every ssh and curl call is appended to calls.log, so a test can assert the
// order things happened in on the server, not only what was printed.
//
// The call that asks Compose where the LiveKit config is really runs: the ssh
// stub runs it in a local directory standing in for the server's deploy
// directory, where a docker stub plays Compose (reading .env.production as
// Compose does and resolving paths against the server's deploy directory) and
// runs `docker run ... node ...` on the local Node. livekitConfig and appDomainRaw are
// the raw text after LIVEKIT_CONFIG= and APP_DOMAIN= in that .env.production,
// whose lines end in CRLF.
//
// The same call resolves symlinks on the server with cd and pwd -P, and those
// run for real. By default the server's filesystem is a local directory (root/),
// so /opt/dropin is root/opt/dropin: the stub runs the call with cd and pwd
// mapped into it. With realServer ({ serverDir, link }) => ({ prodDir, livekitConfig }),
// the server is this machine: PROD_DIR is a real local path, link is a symlink to
// the deploy directory, the call runs as it is, and Compose resolves paths against
// the directory it was started in, as the shell spells it ($PWD), as Compose does.
function runDeploy({
  buildFails = false,
  checkFails = false,
  upFails = false,
  healthCommit = "HEAD",
  extraEnv = {},
  livekitConfig = null,
  composeFails = false,
  trackedFiles = {},
  serverFiles = null,
  appDomainRaw = '"office.example.test"',
  realServer = null,
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-deploy-test-"));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const counter = path.join(dir, "curl-attempts");
  writeFileSync(counter, "0");
  const callLog = path.join(dir, "calls.log");
  writeFileSync(callLog, "");

  const fsRoot = path.join(dir, "root");
  const serverDir = path.join(fsRoot, "opt/dropin");
  mkdirSync(serverDir, { recursive: true });
  // pwd -P names the real directory; a temporary directory may be behind a symlink itself.
  const realFsRoot = realpathSync(fsRoot);
  const link = path.join(dir, "link");
  symlinkSync(serverDir, link);
  const real = realServer ? realServer({ serverDir, link }) : null;
  if (real) livekitConfig = real.livekitConfig;
  writeFileSync(path.join(serverDir, ".env.production"),
    `GATE_PASSWORD=${SECRET}\r\nAPP_DOMAIN=${appDomainRaw}\r\n${livekitConfig === null ? "" : `LIVEKIT_CONFIG=${livekitConfig}\r\n`}`);

  const sshStub = `#!/usr/bin/env bash
args="$*"
printf 'ssh %s\\n' "$args" >> "${callLog}"
command="\${@: -1}"
case "$args" in
  *"check-production-env"*)
    # The mounts as the server's shell splits the words and Docker reads them.
    eval "set -- \${command#*docker run }"
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --mount) node "${path.join(dir, "mount-stub.mjs")}" "$2" >> "${callLog}" || exit 125; shift 2 ;;
        -v) printf 'volume %s\\n' "$2" >> "${callLog}"; shift 2 ;;
        node:*) break ;;
        *) shift ;;
      esac
    done
    ${checkFails
      ? `echo "error[PROD_ENV_PLACEHOLDER]: LIVEKIT_API_SECRET still holds an example value. Nothing was built or started; the running version is unchanged." >&2; echo "Fix: set each one in .env.production" >&2; exit 1`
      : `echo "Production environment check passed."`} ;;
  *" -f - config "*)
    ${real ? `exec bash -c "$command"` : `# The server's deploy directory, however PROD_DIR spells it, is /opt/dropin to
    # Compose, as the real one's working directory is. Every path the call enters is
    # under root/, and pwd -P names it without root/.
    prelude='cd() { builtin cd "${fsRoot}$1"; }; pwd() { local at; at="$(builtin pwd -P)"; at="\${at#"${realFsRoot}"}"; printf "%s\\n" "\${at:-/}"; }; '
    DEPLOY_TEST_PROJECT_DIR=/opt/dropin exec bash -c "$prelude$command"`} ;;
  *" build"*)
    # A build redirected to a remote log prints nothing locally, but a
    # failing remote build still fails the ssh call.
    case "$args" in *"deploy-build.log"*) ;; *) echo "stub build: step 1/2 compiling"; echo "stub build: step 2/2 done" ;; esac
    ${buildFails ? "exit 3" : "exit 0"} ;;
  *"up -d"*)
    ${upFails
      ? `echo "container huddlecafe-app-1 is unhealthy" >&2; exit 1`
      : `printf 'dropin-app-1\\tUp 2 seconds (healthy)\\ndropin-caddy-1\\tUp 2 seconds\\n'`} ;;
  *"test -f"*) printf 'stub-host\\nDocker version 27.0.0\\nCompose version v2.29.0\\n' ;;
  *) echo "ssh-stub: $args" ;;
esac
case "$args" in
  *"cat REVISION"*) git -C "$DEPLOY_TEST_REPO" rev-parse HEAD ;;
esac
exit 0
`;
  // Compose, as far as the deploy uses it before the sync: the compose file comes
  // on stdin, values lose surrounding space, a CR, one pair of quotes and an
  // inline comment, and a relative path is resolved against the deploy directory.
  const composeStub = `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2).join(" ");
if (args !== "--env-file .env.production -f - config --format json") {
  console.error("compose-stub: unexpected arguments: " + args);
  process.exit(2);
}
if (!fs.readFileSync(0, "utf8").includes(":/etc/livekit.yaml:ro")) {
  console.error("compose-stub: the release's compose file did not arrive on stdin");
  process.exit(2);
}
if (${composeFails}) {
  console.error("error while interpolating services.app.environment.SMTP_HOST: required variable SMTP_HOST is missing a value");
  process.exit(15);
}
const env = {};
for (const line of fs.readFileSync(".env.production", "utf8").split("\\n")) {
  const at = line.indexOf("=");
  if (at < 0) continue;
  const value = line.slice(at + 1).trim();
  const quoted = value.match(/^(["'])(.*)\\1/);
  env[line.slice(0, at)] = quoted ? quoted[2] : value.replace(/\\s+#.*$/, "");
}
const source = path.posix.resolve(process.env.DEPLOY_TEST_PROJECT_DIR || process.env.PWD, env.LIVEKIT_CONFIG || "./livekit.production.yaml");
console.log(JSON.stringify({ name: "dropin", services: {
  // docker-compose.production.yml derives the app's address from its domain.
  app: { environment: { GATE_PASSWORD: env.GATE_PASSWORD, APP_URL: "https://" + env.APP_DOMAIN } },
  livekit: { volumes: [{ type: "bind", source, target: "/etc/livekit.yaml", read_only: true, bind: {} }] },
} }));
`;
  writeFileSync(path.join(dir, "compose-stub.mjs"), composeStub);
  // docker run --mount, as Docker reads it: one CSV record (Go's encoding/csv, where a
  // field may be quoted and "" is a quote inside one), each field key=value or a flag.
  // Logs "mount <source> -> <target>" for a read-only bind; anything else fails as Docker does.
  const mountStub = `const value = process.argv[2];
const fail = (message) => { console.error("invalid argument for --mount flag: " + message); process.exit(125); };
const fields = [];
for (let i = 0; i <= value.length; i += 1) {
  let field = "";
  if (value[i] === '"') {
    for (i += 1; ; i += 1) {
      if (i >= value.length) fail('extraneous or missing " in quoted-field');
      if (value[i] === '"') {
        if (value[i + 1] !== '"') { i += 1; break; }
        i += 1;
      }
      field += value[i];
    }
    if (i < value.length && value[i] !== ",") fail('extraneous or missing " in quoted-field');
  } else {
    for (; i < value.length && value[i] !== ","; i += 1) {
      if (value[i] === '"') fail('bare " in non-quoted-field');
      field += value[i];
    }
  }
  fields.push(field);
}
const mount = {};
for (const field of fields) {
  const at = field.indexOf("=");
  if (at === -1) {
    if (field !== "readonly" && field !== "ro") fail("invalid field '" + field + "' must be a key=value pair");
    mount.readonly = "true";
  } else {
    mount[field.slice(0, at).toLowerCase()] = field.slice(at + 1);
  }
}
if (mount.type !== "bind" || !mount.source || !mount.target || mount.readonly !== "true") fail(JSON.stringify(mount));
console.log("mount " + mount.source + " -> " + mount.target);
`;
  writeFileSync(path.join(dir, "mount-stub.mjs"), mountStub);
  const dockerStub = `#!/usr/bin/env bash
printf 'docker %s\\n' "$*" >> "${callLog}"
case "$1" in
  compose) shift; exec node "${path.join(dir, "compose-stub.mjs")}" "$@" ;;
  run)
    shift
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --rm | -i) shift ;;
        --network | -v | --mount) shift 2 ;;
        *) break ;;
      esac
    done
    shift # the image; what follows runs on the local Node
    exec "$@" ;;
esac
echo "docker-stub: unexpected: $*" >&2
exit 2
`;

  // With serverFiles, the sync is real: the stub hands the same flags to the real
  // rsync with a local directory standing in for the server's deploy directory.
  if (serverFiles) {
    for (const [file, text] of Object.entries(serverFiles)) {
      mkdirSync(path.dirname(path.join(serverDir, file)), { recursive: true });
      writeFileSync(path.join(serverDir, file), text);
    }
  }
  const realRsync = serverFiles
    ? spawnSync("sh", ["-c", "command -v rsync"], { encoding: "utf8" }).stdout.trim()
    : "";
  const rsyncStub = `#!/usr/bin/env bash
printf 'rsync %s\\n' "$*" >> "${callLog}"
echo "rsync-stub invoked: $*"
${serverFiles ? `args=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    -e) shift ;;
    deploy@stub-host:*) args+=(${real ? `"\${1#deploy@stub-host:}"` : `"${serverDir}/"`}) ;;
    *) args+=("$1") ;;
  esac
  shift
done
# Without the stubs on PATH: a local rsync starts its other half as "rsync".
PATH="${process.env.PATH}" exec "${realRsync}" "\${args[@]}"` : ""}
case "$*" in
  *"--stats"*) printf 'Number of files: 3\\nNumber of files transferred: 3\\nTotal transferred file size: 1234 B\\n' ;;
esac
exit 0
`;
  // The app answers from the third attempt, naming the commit it runs; any other
  // URL never answers, as a misread one would not.
  const curlStub = `#!/usr/bin/env bash
printf 'curl %s\\n' "$*" >> "${callLog}"
[ "\${@: -1}" = "https://office.example.test/api/health" ] || { echo "curl: (6) Could not resolve host" >&2; exit 6; }
n=$(cat "${counter}")
n=$((n + 1))
echo "$n" > "${counter}"
[ "$n" -ge 3 ] || exit 7
commit="${healthCommit}"
[ "$commit" = HEAD ] && commit="$(git -C "$DEPLOY_TEST_REPO" rev-parse HEAD)"
printf '{"ok":true,"version":"0.1.0","commit":"%s"}' "$commit"
echo "curl-ok" >> "${callLog}"
`;
  // The poll's pauses are real time the tests do not need to spend.
  const sleepStub = "#!/usr/bin/env bash\nexit 0\n";
  for (const [name, body] of [["ssh", sshStub], ["docker", dockerStub], ["rsync", rsyncStub], ["curl", curlStub], ["sleep", sleepStub]]) {
    const file = path.join(bin, name);
    writeFileSync(file, body);
    chmodSync(file, 0o755);
  }

  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  writeFileSync(path.join(repo, "app.txt"), "hello\n");
  writeFileSync(path.join(repo, "docker-compose.production.yml"), composeFile);
  for (const [file, text] of Object.entries(trackedFiles)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  }
  const git = (args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  git(["init", "-q"]);
  git(["config", "user.email", "deploy-test@example.test"]);
  git(["config", "user.name", "Deploy Test"]);
  git(["add", "."]);
  git(["commit", "-qm", "deploy test commit"]);

  const result = spawnSync("bash", [path.join(root, "scripts/deploy.sh")], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PROD_HOST: "deploy@stub-host",
      PROD_KEY: "/tmp/stub-key",
      PROD_DIR: real ? real.prodDir : "/opt/dropin",
      DEPLOY_TEST_REPO: repo,
      ...extraEnv,
    },
  });
  const calls = readFileSync(callLog, "utf8").split("\n").filter(Boolean);
  const revision = git(["rev-parse", "HEAD"]).stdout.trim();
  return { ...result, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`, dir, counter, calls, revision, serverDir, link };
}

// The index of the first call matching pattern, or -1.
const callIndex = (calls, pattern) => calls.findIndex((call) => pattern.test(call));
const writesRevision = /> REVISION/;

test("make deploy is not silenced and forwards VERBOSE to the deploy script", () => {
  const deployTarget = makefile.slice(makefile.indexOf("\ndeploy:"), makefile.indexOf("\nprod-status:"));
  assert.doesNotMatch(deployTarget, /^\t@PROD_HOST=/m, "deploy recipe must echo its own invocation");
  assert.match(deployTarget, /VERBOSE=/, "deploy recipe must forward VERBOSE to scripts/deploy.sh");
  assert.match(deployScript, /VERBOSE/, "deploy script must honour VERBOSE");
});

test("deploy announces every command it runs, with per-step timing", () => {
  const { status, output } = runDeploy();
  assert.equal(status, 0, output);
  for (let stepNo = 1; stepNo <= 7; stepNo += 1) {
    assert.match(output, new RegExp(`\\[${stepNo}/7\\]`), `step ${stepNo} banner missing`);
  }
  // Each finished step reports how long it took, and the run reports a total.
  assert.match(output, /ok \(\d+s\)/, "a step must report its elapsed time");
  assert.match(output, /in \d+s\./, "the final line must report the total elapsed time");
  // The exact commands are shown before they run, not just step titles.
  assert.match(output, /\$ rsync /, "the rsync command must be printed");
  assert.match(output, /\$ ssh /, "the ssh commands must be printed");
  assert.match(output, /git archive HEAD/, "the packaging command must be printed");
});

test("deploy shows what the sync and the remote build are doing", () => {
  const { status, output } = runDeploy();
  assert.equal(status, 0, output);
  assert.match(deployScript, /--stats/, "rsync must print a transfer summary");
  assert.match(output, /Total transferred file size/, "rsync stats must reach the terminal");
  assert.match(output, /files from/, "packaging must report the shipped file count");
  assert.match(output, /stub build: step 1\/2/, "build output must stream to the terminal, not only to a remote log");
  assert.doesNotMatch(deployScript, /> \/root\/deploy-build\.log/, "build output must not be hidden in a remote log file");
});

test("deploy narrates the health check instead of polling in silence", () => {
  const { status, output } = runDeploy();
  assert.equal(status, 0, output);
  assert.match(output, /attempt 1\/30/, "first poll attempt must be announced");
  assert.match(output, /attempt 3\/30/, "polling must keep announcing attempts until the app responds");
  assert.match(output, /https:\/\/office\.example\.test\/api\/health/,
    "the polled URL must be printed, without the quotes, CR or trailing slash the env file may hold");
});

// Value: protects=a bad .env.production never takes the site down: the deploy stops
// before building, and the running containers are left as they are; fails_when=the check
// runs after the build or the start, or its refusal does not stop the deploy; why_new=E7/E8;
// seam=stub ssh; no_claim=the check's own rules (tests/production-env.test.mjs)
test("a refused environment stops the deploy before anything is built or started", () => {
  const { status, output, calls } = runDeploy({ checkFails: true });
  assert.notEqual(status, 0, output);
  assert.match(output, /error\[PROD_ENV_PLACEHOLDER\]/, "the check's own message reaches the terminal");
  assert.match(output, /previous version is still running/i);
  assert.notEqual(callIndex(calls, /check-production-env/), -1, "the check ran");
  assert.equal(callIndex(calls, / build/), -1, "nothing was built");
  assert.equal(callIndex(calls, /up -d/), -1, "nothing was started");
  assert.equal(callIndex(calls, writesRevision), -1, "REVISION still names the running version");
});

// Value: protects=REVISION names what is actually serving, and the image is tagged with
// the commit health reports; fails_when=REVISION is written with `up`, before the app
// answers, or the build or start runs without COMMIT; why_new=E7; seam=stub ssh and curl;
// no_claim=Compose's --wait behaviour on a real server
test("the deploy checks, builds and starts by commit, and writes REVISION only once health answers with it", () => {
  const { status, output, calls, revision } = runDeploy();
  assert.equal(status, 0, output);
  const check = callIndex(calls, /check-production-env/);
  const build = callIndex(calls, / build/);
  const up = callIndex(calls, /up -d/);
  const healthy = callIndex(calls, /^curl-ok$/);
  const record = callIndex(calls, writesRevision);
  assert.ok(check !== -1 && check < build, "the environment is checked before the build");
  assert.ok(build < up && up < healthy && healthy < record, `order: ${calls.join(" | ")}`);
  assert.match(calls[check], /config --format json \| docker run --rm -i/);
  assert.match(calls[build], new RegExp(`COMMIT=${revision} `), "the image is built with its commit");
  assert.match(calls[up], new RegExp(`COMMIT=${revision} `), "the stack starts the image of this commit");
  assert.match(calls[up], /up -d --wait/, "up waits for the healthcheck");
  assert.match(calls[record], new RegExp(`echo ${revision} > REVISION`));
});

test("a deploy that never answers health with this commit fails and leaves REVISION alone", () => {
  const stale = runDeploy({ healthCommit: "0123456789abcdef" });
  assert.notEqual(stale.status, 0, stale.output);
  assert.match(stale.output, /attempt 30\/30/);
  assert.match(stale.output, /REVISION was not written/);
  assert.equal(callIndex(stale.calls, writesRevision), -1);

  const unhealthy = runDeploy({ upFails: true });
  assert.notEqual(unhealthy.status, 0, unhealthy.output);
  assert.match(unhealthy.output, /FAILED at step 6\/7/);
  assert.match(unhealthy.output, /REVISION still names the previously deployed commit/);
  assert.equal(callIndex(unhealthy.calls, writesRevision), -1);
});

// Value: protects=an operator's own LiveKit config (LIVEKIT_CONFIG in .env.production)
// is not deleted by the next deploy, which would leave Docker to mount an empty directory
// in its place and LiveKit restarting forever while /api/health still passes;
// fails_when=the sync's --delete reaches the file Compose mounts, because the deploy read
// LIVEKIT_CONFIG itself and kept the space, quotes or comment Compose drops, or the
// exclude is not anchored to that one path; why_new=found in review;
// seam=stub ssh running a stub Compose, real rsync into a local directory;
// no_claim=rsync over ssh, Compose's own .env parser (probed by hand against Compose v5)
test("the sync keeps the LiveKit config Compose mounts, however .env.production spells it, and *.local.yaml files", () => {
  const serverFiles = {
    "livekit.local.yaml": "operator's own\n",
    "conf/livekit.yaml": "operator's other\n",
    "conf/turn.local.yaml": "kept by convention\n",
    "stale.txt": "from an older release\n",
    "nested/conf/livekit.yaml": "same name, another path\n",
  };
  for (const livekitConfig of [
    "./livekit.local.yaml",
    "livekit.local.yaml",
    "'/opt/dropin/conf/livekit.yaml'",
    "\"./conf/livekit.yaml\"",
    "./conf/livekit.yaml ",
    " ./conf/livekit.yaml",
    "\"./conf/livekit.yaml\" ",
    "./conf/livekit.yaml # the operator's copy",
  ]) {
    const { status, output, calls, serverDir } = runDeploy({ livekitConfig, serverFiles });
    assert.equal(status, 0, output);
    const read = (file) => readFileSync(path.join(serverDir, file), "utf8");
    assert.equal(read("app.txt"), "hello\n", "the tree was synced");
    assert.equal(existsSync(path.join(serverDir, "stale.txt")), false, "--delete still removes what the release dropped");
    assert.equal(read("conf/turn.local.yaml"), "kept by convention\n", "*.local.yaml is never deleted");
    const named = livekitConfig.includes("conf/") ? "conf/livekit.yaml" : "livekit.local.yaml";
    assert.equal(existsSync(path.join(serverDir, named)) && read(named), serverFiles[named],
      `[${livekitConfig}]: the file Compose mounts survives --delete`);
    assert.equal(existsSync(path.join(serverDir, "nested/conf/livekit.yaml")), false,
      `[${livekitConfig}]: the exclude matches only that one path`);
    assert.doesNotMatch(output, new RegExp(SECRET), "the resolved configuration is never printed");
    const resolve = callIndex(calls, / -f - config /);
    assert.ok(resolve !== -1 && resolve < callIndex(calls, /^rsync /), "Compose is asked before the sync");
  }
});

// Value: protects=an operator's LiveKit config whose name holds an rsync wildcard (*, ? or [)
// survives --delete, and the exclude keeps that one file and no other; fails_when=the path
// goes into --exclude as written, so rsync reads [prod] as a character class (or * and ? as
// wildcards) and the config is deleted while a sibling the pattern happens to match is kept,
// or a backslash in a name with no wildcard is escaped, which rsync then reads as two;
// why_new=found in review; seam=stub ssh running a stub Compose, real rsync into a local
// directory; no_claim=the server's rsync (GNU rsync 3.x reads these patterns the same way,
// checked by hand)
test("the sync keeps a LiveKit config whose name holds an rsync wildcard, and only that file", () => {
  for (const [name, sibling] of [
    ["livekit[prod].yaml", "livekitp.yaml"],
    ["livekit*.yaml", "livekit-old.yaml"],
    ["livekit?.yaml", "livekitX.yaml"],
    ["live\\kit[a].yaml", "livekita.yaml"],
    ["live\\kit.yaml", null],
  ]) {
    const serverFiles = { [`conf/${name}`]: "operator's own\n", "stale.txt": "old\n" };
    if (sibling) serverFiles[`conf/${sibling}`] = "from an older release\n";
    const { status, output, serverDir } = runDeploy({ livekitConfig: `./conf/${name}`, serverFiles });
    assert.equal(status, 0, `[${name}]: ${output}`);
    assert.equal(readFileSync(path.join(serverDir, "app.txt"), "utf8"), "hello\n", `[${name}]: the tree was synced`);
    assert.equal(existsSync(path.join(serverDir, "conf", name)), true, `[${name}]: the file Compose mounts survives --delete`);
    assert.equal(existsSync(path.join(serverDir, "stale.txt")), false, `[${name}]: --delete still runs`);
    if (sibling) {
      assert.equal(existsSync(path.join(serverDir, "conf", sibling)), false, `[${name}]: ${sibling} is not kept by the exclude`);
    }
  }
});

// Value: protects=the operator's LiveKit config survives a deploy whatever way PROD_DIR is
// spelled; fails_when=the path Compose resolved (always absolute and clean) is compared with
// PROD_DIR as written, so /opt/dropin/, /opt//dropin or /opt/./dropin never match, no exclude
// is added and --delete removes the config; why_new=found in review; seam=stub ssh running a
// stub Compose, real rsync into a local directory; no_claim=symlinks in PROD_DIR
test("a PROD_DIR with a trailing slash, a doubled slash or a . segment still keeps the LiveKit config", () => {
  for (const prodDir of ["/opt/dropin/", "/opt//dropin", "/opt/./dropin/.", "//opt/dropin//"]) {
    const { status, output, calls, serverDir } = runDeploy({
      livekitConfig: "./conf/livekit.yaml",
      serverFiles: { "conf/livekit.yaml": "operator's own\n", "stale.txt": "old\n" },
      extraEnv: { PROD_DIR: prodDir },
    });
    assert.equal(status, 0, output);
    assert.equal(existsSync(path.join(serverDir, "conf/livekit.yaml")), true,
      `[${prodDir}]: the file Compose mounts survives --delete`);
    assert.equal(existsSync(path.join(serverDir, "stale.txt")), false, "--delete still runs");
    const rsync = calls.find((call) => call.startsWith("rsync "));
    assert.match(rsync, / --exclude \/conf\/livekit\.yaml /, `[${prodDir}]: ${rsync}`);
    assert.match(rsync, / deploy@stub-host:\/opt\/dropin\/$/, `[${prodDir}]: synced to the clean path`);
    const check = calls[callIndex(calls, /check-production-env/)];
    assert.match(check, / -v \/opt\/dropin:\/opt\/dropin:ro node:/, `[${prodDir}]: the deploy directory, and nothing more`);
    assert.match(output, /target {3}deploy@stub-host:\/opt\/dropin$/m);
  }
});

// Value: protects=the operator's LiveKit config survives a deploy when PROD_DIR and the config
// reach the deploy directory by different names: PROD_DIR is a symlink and the config is spelled
// by the directory it points to, or the reverse; fails_when=the path Compose resolved is compared
// with PROD_DIR as text, so no exclude is added and --delete removes the config, or the lookup
// cannot resolve a config that does not exist yet; why_new=found in review; seam=stub ssh running
// the server-side lookup (cd and pwd -P) on a real directory and a real symlink, a stub Compose,
// real rsync through the symlink; no_claim=symlinks below PROD_DIR, Compose's own path handling
test("the sync keeps the LiveKit config when PROD_DIR or the config reaches the deploy directory through a symlink", () => {
  for (const [label, realServer, mountsFor] of [
    ["PROD_DIR is a symlink, the config is spelled by its target",
      ({ serverDir, link }) => ({ prodDir: link, livekitConfig: `${serverDir}/conf/livekit.yaml` }),
      ({ serverDir, link }) => [`volume ${link}:${link}:ro`, `mount ${serverDir}/conf -> ${serverDir}/conf`]],
    ["PROD_DIR is the target, the config is spelled through the symlink",
      ({ serverDir, link }) => ({ prodDir: serverDir, livekitConfig: `${link}/conf/livekit.yaml` }),
      ({ serverDir, link }) => [`volume ${serverDir}:${serverDir}:ro`, `mount ${link}/conf -> ${link}/conf`]],
  ]) {
    const run = runDeploy({ realServer, serverFiles: { "conf/livekit.yaml": "operator's own\n", "stale.txt": "old\n" } });
    assert.equal(run.status, 0, `[${label}]: ${run.output}`);
    assert.equal(readFileSync(path.join(run.serverDir, "app.txt"), "utf8"), "hello\n", `[${label}]: the tree was synced`);
    assert.equal(existsSync(path.join(run.serverDir, "conf/livekit.yaml")), true,
      `[${label}]: the file Compose mounts survives --delete`);
    assert.equal(existsSync(path.join(run.serverDir, "stale.txt")), false, `[${label}]: --delete still runs`);
    const rsync = run.calls.find((call) => call.startsWith("rsync "));
    assert.match(rsync, / --exclude \/conf\/livekit\.yaml /, `[${label}]: ${rsync}`);
    // The check reads the config where Compose spelled it, so the container shows it there.
    assert.deepEqual(run.calls.filter((call) => /^(volume|mount) /.test(call)), mountsFor(run), `[${label}]`);

    // A config that is not there yet still resolves through its directory.
    const missing = runDeploy({ realServer, serverFiles: { "conf/notes.txt": "old\n" } });
    assert.equal(missing.status, 0, `[${label}, no config yet]: ${missing.output}`);
    const missingRsync = missing.calls.find((call) => call.startsWith("rsync "));
    assert.match(missingRsync, / --exclude \/conf\/livekit\.yaml /, `[${label}, no config yet]: ${missingRsync}`);
    assert.equal(existsSync(path.join(missing.serverDir, "conf/notes.txt")), false, "--delete still runs");
  }
});

// Value: protects=a relative PROD_DIR, which ssh would resolve against the deploy user's
// home and Compose would report as an absolute path the deploy cannot match, stops the
// deploy before it touches the server; fails_when=the deploy runs with it and syncs with
// --delete; why_new=found in review; seam=stub ssh; no_claim=none
test("a relative PROD_DIR, or one with a .. segment, is refused before anything reaches the server", () => {
  for (const prodDir of ["opt/dropin", "./dropin", "dropin/", "/opt/x/../dropin", "/"]) {
    const { status, output, calls } = runDeploy({ extraEnv: { PROD_DIR: prodDir } });
    assert.notEqual(status, 0, output);
    assert.match(output, /^error\[DEPLOY_PROD_DIR\]: /m, `[${prodDir}]: ${output}`);
    assert.match(output, /^Fix: /m);
    assert.deepEqual(calls, [], `[${prodDir}]: nothing ran on the server`);
  }
});

// Value: protects=the first deploy to a server that has only .env.production; fails_when=the
// path lookup needs the server's compose file or an earlier tree; why_new=found in
// review; seam=stub ssh running a stub Compose that takes the compose file on stdin;
// no_claim=Compose reading a compose file from stdin (probed by hand)
test("the first deploy, to a server with only .env.production, asks Compose with this release's compose file", () => {
  const { status, output, calls, serverDir } = runDeploy({ livekitConfig: "./conf/livekit.yaml", serverFiles: {} });
  assert.equal(status, 0, output);
  assert.equal(readFileSync(path.join(serverDir, "docker-compose.production.yml"), "utf8"), composeFile, "the tree was synced");
  assert.match(calls[callIndex(calls, / -f - config /)], /docker run --rm -i --network none node:\S+ node -e /,
    "the configuration, which holds secrets, is read in a container with no network");
});

// Value: protects=a configuration Compose cannot resolve stops the deploy before the sync,
// instead of syncing with --delete and no idea which file to keep; fails_when=the lookup's
// failure is ignored; why_new=found in review; seam=stub Compose that fails;
// no_claim=which variables Compose requires
test("a configuration Compose cannot resolve stops the deploy before anything is synced", () => {
  const { status, output, calls } = runDeploy({ livekitConfig: "./conf/livekit.yaml", composeFails: true });
  assert.notEqual(status, 0, output);
  assert.match(output, /required variable SMTP_HOST is missing a value/, "Compose's own message reaches the terminal");
  assert.match(output, /nothing was synced/i);
  assert.equal(callIndex(calls, /^rsync /), -1, "nothing was synced");
  assert.equal(callIndex(calls, / build/), -1, "nothing was built");
});

test("a tracked LiveKit config is still shipped, and one outside the deploy directory is not touched", () => {
  const tracked = runDeploy({
    trackedFiles: { "livekit.production.yaml": "new release\n" },
    serverFiles: { "livekit.production.yaml": "an older release\n" },
  });
  assert.equal(tracked.status, 0, tracked.output);
  assert.equal(readFileSync(path.join(tracked.serverDir, "livekit.production.yaml"), "utf8"), "new release\n",
    "the default config is the repository's, so the deploy updates it");

  for (const livekitConfig of ["/etc/huddlecafe/livekit.yaml", "../shared/livekit.yaml"]) {
    const outside = runDeploy({ livekitConfig, serverFiles: { "stale.txt": "old\n" } });
    assert.equal(outside.status, 0, outside.output);
    const rsync = outside.calls.find((call) => call.startsWith("rsync "));
    assert.doesNotMatch(rsync, /livekit\.yaml/, `${livekitConfig}: rsync never reaches outside the deploy directory`);
    assert.equal(existsSync(path.join(outside.serverDir, "stale.txt")), false, "--delete still runs");
  }
});

// Value: protects=the pre-up check, which runs in a container, sees the LiveKit config
// file at the very path Compose resolved on the host, so it can refuse a missing one;
// fails_when=the container only holds the script, the config's directory outside the
// deploy directory is not shown to it (a ../ path, which only Compose resolves), a config
// at the filesystem root yields an empty source or a "/" target, which docker run refuses,
// or a comma or a quote in the directory splits Docker's --mount fields and stops every
// deploy; why_new=found in review; seam=stub ssh splitting the words as the server's shell
// does, and a stub --mount parser reading them as Docker does (checked by hand against
// Docker 29); no_claim=the check's rule itself (tests/production-env.test.mjs)
test("the environment check sees the deploy directory and the LiveKit config's directory read-only at their host paths", () => {
  const checkMounts = (livekitConfig) => {
    const run = runDeploy({ livekitConfig });
    assert.equal(run.status, 0, `[${livekitConfig}]: ${run.output}`);
    const check = run.calls[callIndex(run.calls, /check-production-env/)];
    assert.match(check, / node \/opt\/dropin\/scripts\/check-production-env\.mjs --raw-env \/opt\/dropin\/\.env\.production --refuse-caddy-global$/,
      "the check also reads the raw file, for leftover build-time URL lines, and refuses the CI-only Caddy setting");
    assert.match(check, /--network none/, "still no network");
    return run.calls.filter((call) => /^(volume|mount) /.test(call));
  };
  assert.deepEqual(checkMounts("./livekit.local.yaml"), ["volume /opt/dropin:/opt/dropin:ro"],
    "the deploy directory, and nothing more");

  for (const [livekitConfig, directory] of [
    ["\"/etc/huddlecafe/livekit.yaml\"", "/etc/huddlecafe"],
    ["/etc/huddlecafe/livekit.yaml ", "/etc/huddlecafe"],
    ["../shared/livekit.yaml", "/opt/shared"],
    ["'../shared/livekit.yaml'", "/opt/shared"],
    ["/srv/huddle,cafe/livekit.yaml", "/srv/huddle,cafe"],
    ["'/srv/huddle,cafe,\"b\"/livekit.yaml'", "/srv/huddle,cafe,\"b\""],
  ]) {
    assert.deepEqual(checkMounts(livekitConfig),
      ["volume /opt/dropin:/opt/dropin:ro", `mount ${directory} -> ${directory}`], `[${livekitConfig}]`);
  }

  // Docker refuses "/" as a mount target, so a config at the root is shown as itself.
  assert.deepEqual(checkMounts("/livekit.yaml"),
    ["volume /opt/dropin:/opt/dropin:ro", "mount /livekit.yaml -> /livekit.yaml"]);
  assert.deepEqual(checkMounts("/live,kit.yaml"),
    ["volume /opt/dropin:/opt/dropin:ro", "mount /live,kit.yaml -> /live,kit.yaml"]);
});

test("the server-side check runs on the Node image the app is built on", () => {
  const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
  const [, nodeImage] = dockerfile.match(/^FROM (node:\S+) AS builder$/m);
  // Found in review: escaped, so the dots and the @ in a pinned reference match only themselves.
  assert.match(deployScript, new RegExp(`^NODE_IMAGE="${nodeImage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"$`, "m"),
    "the check runs on the same pinned Node the app is built on");
});

test("a failed build says which step failed and shows the build tail", () => {
  const { status, output } = runDeploy({ buildFails: true });
  assert.notEqual(status, 0, output);
  assert.match(output, /Build failed/, "build failure must be labelled");
  assert.match(output, /stub build: step 2\/2/, "the tail of the failed build must be shown");
  assert.match(output, /previous version is still running/i, "the operator must be told the old version still runs");
});

test("VERBOSE=1 turns on a shell trace of the deploy", () => {
  const { status, output } = runDeploy({ extraEnv: { VERBOSE: "1" } });
  assert.equal(status, 0, output);
  assert.match(output, /^\+ /m, "VERBOSE=1 must produce xtrace output");
});

// Value: protects=a deploy that came up is recognised as up however .env.production spells the
// app domain; fails_when=the deploy reads APP_DOMAIN itself and keeps an inline comment,
// quotes, spaces or a CR that Compose drops, asks a URL that never answers and reports a healthy
// release as failed, leaving REVISION on the previous commit; why_new=found in review (spaces,
// then an inline comment); seam=stub ssh running a stub Compose, stub curl answering only the
// right URL; no_claim=Compose's own .env parser (probed by hand), real DNS or TLS
test("deploy polls the app URL Compose resolves, however .env.production spells it", () => {
  for (const raw of [
    "office.example.test # the office",
    '"office.example.test" # the office',
    "'office.example.test'",
    '"office.example.test"',
    ' "office.example.test" ',
    ' office.example.test ',
  ]) {
    const { status, output, calls, revision } = runDeploy({ appDomainRaw: raw });
    assert.equal(status, 0, `[${raw}]: ${output}`);
    assert.match(output, /polling https:\/\/office\.example\.test\/api\/health through/, `[${raw}]`);
    assert.match(calls[callIndex(calls, writesRevision)], new RegExp(`echo ${revision} > REVISION`));
    assert.doesNotMatch(output, new RegExp(SECRET), "the resolved configuration is never printed");
    assert.equal(calls.filter((call) => /^ssh .* -f - config /.test(call)).length, 1, "one lookup gives both values");
    assert.equal(callIndex(calls, /sed /), -1, "the deploy never parses .env.production itself");
  }
});

// Value: protects=the instance-settings targets work over SSH and pass only a known value to the
// remote shell; fails_when=exec asks for a terminal SSH does not give (the target fails), or a crafted
// CREATION reaches the server's shell; why_new=review found both; seam=make -n; no_claim=the server itself
test("the instance-settings targets run without a terminal and accept only known values", () => {
  const run = (target, extra = []) => spawnSync("make", ["-n", target, "PROD_HOST=ops@stub-host", "PROD_KEY=/stub/key", "PROD_DIR=/opt/stub", ...extra],
    { cwd: root, encoding: "utf8" });
  const shown = run("prod-instance");
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /exec -T app node scripts\/instance-settings\.mjs"/);
  for (const value of ["everyone", "admins"]) {
    const set = run("prod-workspace-creation", [`CREATION=${value}`]);
    assert.equal(set.status, 0, set.stderr);
    assert.match(set.stdout, new RegExp(`exec -T app node scripts/instance-settings\\.mjs --workspace-creation ${value}"`));
  }
  for (const value of ["", "anyone", "everyone admins", 'x" ; echo injected', "everyone;id"]) {
    const refused = run("prod-workspace-creation", [`CREATION=${value}`]);
    assert.notEqual(refused.status, 0, JSON.stringify(value));
    assert.match(refused.stderr, /Set CREATION=everyone or CREATION=admins/);
    assert.ok(!refused.stdout.includes("ssh"), `nothing reaches the server for ${JSON.stringify(value)}`);
  }
  for (const value of ["invite_only", "open"]) {
    const set = run("prod-signup-policy", [`POLICY=${value}`]);
    assert.equal(set.status, 0, set.stderr);
    assert.match(set.stdout, new RegExp(`exec -T app node scripts/instance-settings\\.mjs --signup-policy ${value}"`));
  }
  for (const value of ["", "domains", "open invite_only", 'open" ; echo injected', "open;id"]) {
    const refused = run("prod-signup-policy", [`POLICY=${value}`]);
    assert.notEqual(refused.status, 0, JSON.stringify(value));
    assert.match(refused.stderr, /Set POLICY=invite_only or POLICY=open/);
    assert.ok(!refused.stdout.includes("ssh"), `nothing reaches the server for ${JSON.stringify(value)}`);
  }
});
