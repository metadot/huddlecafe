import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { renderBootstrap } from "../scripts/release/render-release.mjs";

// The installer bootstrap (scripts/release/install.sh, as a release renders it)
// against a stand-in curl that serves a release from a directory, with id and
// uname stubbed. What it downloads, what it refuses, and what it leaves on the
// server. Real GitHub downloads are not claimed.

const root = process.cwd();
const template = readFileSync(path.join(root, "scripts/release/install.sh"), "utf8");
const ORIGIN = "https://github.com/metadot/huddlecafe/releases/download/v0.2.0/";
const STAGED = ["release.json", "docker-compose.production.yml", "Caddyfile", "livekit.production.yaml"];
const SYSTEM_TOOLS = ["bash", "sh", "awk", "sed", "head", "cut", "tr", "cat", "cp", "mkdir", "chmod", "rm", "mv", "mktemp", "install", "sha256sum", "env", "find"];
const which = (name) => ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].map((dir) => path.join(dir, name)).find((file) => existsSync(file));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

const STUBS = {
  id: '#!/bin/sh\necho "${FAKE_UID:-0}"\n',
  uname: '#!/bin/sh\necho "${FAKE_ARCH:-x86_64}"\n',
  // Serves <release>/<name> for this release's URLs, and records every URL asked for.
  curl: `#!/bin/bash
out=""; url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift ;;
    --proto) [ -z "\${PROTOS:-}" ] || echo "$2" >> "$PROTOS"; shift ;;
    -L) [ -z "\${FOLLOWS:-}" ] || echo "-L" >> "$FOLLOWS" ;;
    -w|--retry|--connect-timeout|--max-time) shift ;;
    https://*|http://*) url=$1 ;;
  esac
  shift
done
echo "$url" >> "$CALLS"
name=\${url##*/}
# A transport failure, as curl reports one: 000 for the status, its error on stderr, a non-zero exit.
if [ "$name" = "\${CURL_FAIL_FOR:-}" ]; then echo "curl: (6) Could not resolve host: github.com" >&2; printf '000'; exit 6; fi
if [ "$name" = "\${CURL_STATUS_FOR:-}" ]; then printf 'busy' > "$out"; printf '503'; exit 0; fi
if [ "$name" = "\${CURL_CUT_FOR:-}" ]; then printf 'part' > "$out"; echo "curl: (18) transfer closed with outstanding read data remaining" >&2; printf '200'; exit 18; fi
case "$url" in "\${SERVE_ORIGIN:-${ORIGIN}}"*) ;; *) printf '404'; exit 0 ;; esac
[ -f "$RELEASE/$name" ] || { printf 'Not Found' > "$out"; printf '404'; exit 0; }
cp "$RELEASE/$name" "$out"
[ "$name" != "\${CURL_TAMPER:-}" ] || printf 'tampered' >> "$out"
printf '200'
`,
};

/** A release as GitHub would serve it, with a stand-in huddlecafe command that records how it was run. */
function release(dir, { shimVersion = 1, drop = null, shim = null, origin = undefined } = {}) {
  const files = {
    huddlecafe: shim ?? `#!/usr/bin/env bash\nSHIM_VERSION=${shimVersion}\nif [ "\${1:-}" = --shim-version ]; then echo "huddlecafe shim ${shimVersion}"; exit 0; fi\nprintf 'shim ran: %s\\n' "$*" >> "$CALLS"\n`,
    "release.json": '{"schema":1,"tag":"v0.2.0"}\n',
    "docker-compose.production.yml": "services: {}\n",
    Caddyfile: "{$APP_DOMAIN} {}\n",
    "livekit.production.yaml": "port: 7880\n",
  };
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  writeFileSync(path.join(dir, "install.sh"), renderBootstrap(template, "v0.2.0", origin));
  writeFileSync(path.join(dir, "SHA256SUMS"), Object.entries(files).filter(([name]) => name !== drop).map(([name, text]) => `${sha256(text)}  ${name}\n`).join(""));
  return files;
}

function server(t, options = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-bootstrap-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dirs = Object.fromEntries(["bin", "release", "etc", "usrbin", "tmp"].map((name) => [name, path.join(base, name)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(STUBS)) writeFileSync(path.join(dirs.bin, name), text, { mode: 0o755 });
  for (const name of SYSTEM_TOOLS) symlinkSync(which(name), path.join(dirs.bin, name));
  const files = release(dirs.release, options);
  const calls = path.join(base, "calls");
  writeFileSync(calls, "");
  return {
    ...dirs,
    files,
    script: path.join(dirs.release, "install.sh"),
    run(args = [], env = {}, script = path.join(dirs.release, "install.sh")) {
      const result = spawnSync("bash", [script, ...args], {
        encoding: "utf8",
        input: "",
        env: { PATH: dirs.bin, HC_CONFIG_DIR: dirs.etc, HUDDLECAFE_BIN_DIR: dirs.usrbin, TMPDIR: dirs.tmp, RELEASE: dirs.release, CALLS: calls, ...env },
      });
      return { ...result, calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) };
    },
  };
}

// Value: protects=an install downloads only this release's files from the hard-coded origin, checks each against
// SHA256SUMS, installs the huddlecafe command, keeps the release files private to root, then runs
// `huddlecafe install` with the caller's arguments (`huddlecafe restore --install` after a leading "restore");
// fails_when=a download leaves the origin or the tag, a file
// is staged unchecked or world-readable, the shim is not installed, or the arguments are lost; why_new=new
// bootstrap; seam=stub curl, id and uname; no_claim=GitHub's own redirects
test("the bootstrap checks every file, installs the command, stages the release and runs install", (t) => {
  const s = server(t);
  const result = s.run(["install", "--yes", "--app-domain", "office.example.com"]);
  assert.equal(result.status, 0, result.stderr);
  const urls = result.calls.filter((line) => line.startsWith("https://"));
  assert.deepEqual(urls, ["SHA256SUMS", "huddlecafe", ...STAGED].map((name) => `${ORIGIN}${name}`), "only this release's files, from the origin");
  assert.equal(result.calls.at(-1), "shim ran: install --yes --app-domain office.example.com", "a leading install is not passed twice");
  assert.equal(readFileSync(path.join(s.usrbin, "huddlecafe"), "utf8"), s.files.huddlecafe);
  assert.equal(statSync(path.join(s.usrbin, "huddlecafe")).mode & 0o777, 0o755);
  const staged = path.join(s.etc, "release");
  assert.deepEqual(readdirSync(staged).sort(), ["SHA256SUMS", ...STAGED].sort());
  for (const name of STAGED) {
    assert.equal(readFileSync(path.join(staged, name), "utf8"), s.files[name]);
    assert.equal(statSync(path.join(staged, name)).mode & 0o777, 0o600, `${name} is root's only`);
  }
  assert.equal(statSync(staged).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(s.tmp), [], "the downloads are removed before huddlecafe runs");
  assert.match(result.stderr, /Checked every file against SHA256SUMS/);

  // Without "install", the arguments are still install's; a second run replaces the staged release whole.
  writeFileSync(path.join(staged, "left-over"), "x");
  const again = s.run(["--yes"]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.calls.at(-1), "shim ran: install --yes");
  assert.ok(!existsSync(path.join(staged, "left-over")), "nothing of an earlier release is left");
  assert.ok(!existsSync(path.join(s.etc, "release.new")) && !existsSync(path.join(s.etc, "release.old")));

  // A leading "restore" sets this new server up from a backup archive instead.
  const restored = s.run(["restore", "/root/huddlecafe-20261120T033000Z.tar.gz", "--yes"]);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(restored.calls.at(-1), "shim ran: restore --install /root/huddlecafe-20261120T033000Z.tar.gz --yes");
  const flagsFirst = s.run(["restore", "--yes", "/root/huddlecafe-20261120T033000Z.tar.gz"]);
  assert.equal(flagsFirst.calls.at(-1), "shim ran: restore --install --yes /root/huddlecafe-20261120T033000Z.tar.gz", "the archive may follow flags");
});

// Value: protects=a file that does not match SHA256SUMS, a failed download and a checksum list missing a file
// each stop the install before anything is installed, naming what failed; fails_when=a mismatch is accepted, the
// message drops the URL, status or checksums, or the shim or release files are written first; why_new=new
// bootstrap; seam=stub curl; no_claim=none
test("a tampered, missing or unlisted file stops the bootstrap and changes nothing", (t) => {
  const tampered = server(t);
  const bad = tampered.run([], { CURL_TAMPER: "Caddyfile" });
  assert.equal(bad.status, 3);
  assert.match(bad.stderr, /^error\[HC_BOOTSTRAP_DOWNLOAD\]: Caddyfile does not match the release's checksum\.$/m);
  assert.match(bad.stderr, new RegExp(`Expected SHA-256: ${sha256(tampered.files.Caddyfile)}`));
  assert.match(bad.stderr, new RegExp(`Actual SHA-256: +${sha256(`${tampered.files.Caddyfile}tampered`)}`));
  assert.match(bad.stderr, /URL: https:\/\/github\.com\/metadot\/huddlecafe\/releases\/download\/v0\.2\.0\/Caddyfile/);
  assert.match(bad.stderr, /side effects: none/);
  assert.match(bad.stderr, /do not bypass this check\. Run the command once more; if it fails again, report it/);
  assert.match(bad.stderr, /Release: https:\/\/github\.com\/metadot\/huddlecafe\/releases\/tag\/v0\.2\.0/);
  for (const s of [tampered]) {
    assert.ok(!existsSync(path.join(s.usrbin, "huddlecafe")), "no command installed");
    assert.ok(!existsSync(path.join(s.etc, "release")), "no release staged");
    assert.ok(!bad.calls.some((line) => line.startsWith("shim ran")));
  }

  const busy = server(t).run([], { CURL_STATUS_FOR: "release.json" });
  assert.equal(busy.status, 3);
  assert.match(busy.stderr, /could not download release\.json\.\n {2}URL: https:\/\/github\.com\/metadot\/huddlecafe\/releases\/download\/v0\.2\.0\/release\.json\n {2}HTTP status: 503/);

  // Value: protects=a download that fails in transport (no answer at all) stops with HC_BOOTSTRAP_DOWNLOAD, status
  // 000 and curl's own error, before anything is installed; fails_when=the curl failure escapes the status capture
  // and set -e ends the script with curl's exit and no message; why_new=only HTTP answers were covered; seam=stub
  // curl; no_claim=real curl's wording for each network error
  const offline = server(t);
  const down = offline.run([], { CURL_FAIL_FOR: "docker-compose.production.yml" });
  assert.equal(down.status, 3, down.stderr);
  assert.match(down.stderr, /^error\[HC_BOOTSTRAP_DOWNLOAD\]: could not download docker-compose\.production\.yml\.$/m);
  assert.match(down.stderr, /HTTP status: 000, curl exit 6 \(curl: \(6\) Could not resolve host: github\.com \)/);
  assert.match(down.stderr, /side effects: none/);
  assert.ok(!existsSync(path.join(offline.usrbin, "huddlecafe")) && !existsSync(path.join(offline.etc, "release")), "nothing installed");
  assert.deepEqual(readdirSync(offline.tmp), [], "the partial downloads are removed");
  // Found in review: a transfer cut off after a 200 is a download failure, never reported as a checksum mismatch.
  const cut = server(t).run([], { CURL_CUT_FOR: "Caddyfile" });
  assert.equal(cut.status, 3, cut.stderr);
  assert.match(cut.stderr, /could not download Caddyfile\.\n {2}URL: [^\n]+\n {2}HTTP status: 200, curl exit 18 \(curl: \(18\)/);
  assert.doesNotMatch(cut.stderr, /does not match the release's checksum/);

  const unlisted = server(t, { drop: "livekit.production.yaml" });
  const missing = unlisted.run();
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /the release's SHA256SUMS lists no checksum for livekit\.production\.yaml/);
  assert.ok(!existsSync(path.join(unlisted.usrbin, "huddlecafe")) && !existsSync(path.join(unlisted.etc, "release")));
  assert.deepEqual(readdirSync(unlisted.tmp), [], "the downloads are removed on failure too");
});

// Value: protects=the bootstrap refuses, before any download, to run unrendered, without root, on another
// architecture or for another command, and never replaces a newer huddlecafe command with an older one;
// fails_when=a refusal moves after a download or a change, or the version check is dropped; why_new=new
// bootstrap; seam=stub id, uname and curl; no_claim=none
test("the bootstrap refuses early, and keeps a newer huddlecafe command", (t) => {
  for (const [args, env, code, exit, message] of [
    [[], { FAKE_UID: "1000" }, "HC_SHIM_NOT_ROOT", 3, /as root/],
    [[], { FAKE_ARCH: "riscv64" }, "HC_BOOTSTRAP_ARCH", 3, /architecture is riscv64/],
    [["update"], {}, "HC_USAGE", 2, /only installs or restores; it was given "update"/],
    [["restore"], {}, "HC_USAGE", 2, /restore needs the archive's path/],
    [["restore", "--yes"], {}, "HC_USAGE", 2, /restore needs the archive's path/],
  ]) {
    const result = server(t).run(args, env);
    assert.equal(result.status, exit, code);
    assert.match(result.stderr, new RegExp(`^error\\[${code}\\]: `, "m"));
    assert.match(result.stderr, message);
    assert.deepEqual(result.calls, [], `${code}: nothing downloaded`);
  }
  // Value: protects=a server without curl or sha256sum is refused with HC_BOOTSTRAP_TOOL naming the tool, before any
  // download; fails_when=the tool check is dropped or moved after the downloads (a missing sha256sum then ends the
  // script mid-way with no coded message); why_new=no test removed a tool; seam=PATH without the tool; no_claim=apt
  for (const tool of ["curl", "sha256sum"]) {
    const bare = server(t);
    rmSync(path.join(bare.bin, tool));
    const result = bare.run(["--yes"]);
    assert.equal(result.status, 3, `${tool}: ${result.stderr}`);
    assert.match(result.stderr, new RegExp(`^error\\[HC_BOOTSTRAP_TOOL\\]: ${tool} is not installed\\.$`, "m"));
    assert.deepEqual(result.calls, [], `${tool}: nothing downloaded`);
    assert.ok(!existsSync(path.join(bare.usrbin, "huddlecafe")) && !existsSync(path.join(bare.etc, "release")));
  }

  // Value: protects=both supported architectures install, under either name uname may report (the images ship
  // amd64 and arm64); fails_when=an accepted name is dropped from the architecture check, refusing arm64 servers;
  // why_new=only x86_64 ran and riscv64 was refused; seam=stub uname; no_claim=the images running on that hardware
  for (const arch of ["amd64", "aarch64", "arm64"]) {
    const result = server(t).run(["--yes"], { FAKE_ARCH: arch });
    assert.equal(result.status, 0, `${arch}: ${result.stderr}`);
    assert.equal(result.calls.at(-1), "shim ran: install --yes", arch);
  }

  const s = server(t);
  const unrendered = path.join(s.tmp, "..", "template.sh");
  writeFileSync(unrendered, template);
  const result = s.run([], {}, unrendered);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^error\[HC_BOOTSTRAP_TEMPLATE\]: /m);
  assert.deepEqual(result.calls, []);

  const newer = server(t);
  writeFileSync(path.join(newer.usrbin, "huddlecafe"), '#!/usr/bin/env bash\nif [ "$1" = --shim-version ]; then echo "huddlecafe shim 2"; exit 0; fi\nprintf \'newer ran: %s\\n\' "$*" >> "$CALLS"\n', { mode: 0o755 });
  const kept = newer.run(["--yes"]);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stderr, /Keeping the newer huddlecafe command .* \(version 2\)/);
  assert.equal(kept.calls.at(-1), "newer ran: install --yes");
});

// Value: protects=the bootstrap reads the real huddlecafe command's version both ways: from the shipped file's
// SHIM_VERSION line and from an installed one's --shim-version; fails_when=scripts/huddlecafe changes either
// format, so every install refuses the shim or an older release replaces a newer command; why_new=the other tests
// use a stand-in shim; seam=stub curl, id and uname; no_claim=the real command's install (it stops: no Docker)
test("the bootstrap understands the real huddlecafe command's version", (t) => {
  const real = readFileSync(path.join(root, "scripts/huddlecafe"), "utf8");
  const shipped = server(t, { shim: real });
  const result = shipped.run(["--yes"]);
  assert.doesNotMatch(result.stderr, /has no version/);
  assert.match(result.stderr, /Checked every file against SHA256SUMS/);
  assert.equal(readFileSync(path.join(shipped.usrbin, "huddlecafe"), "utf8"), real, "the real command is installed");

  // Installed: the real command, and a release shipping version 0 must keep it.
  const installed = server(t, { shimVersion: 0 });
  writeFileSync(path.join(installed.usrbin, "huddlecafe"), real, { mode: 0o755 });
  const kept = installed.run(["--yes"]);
  const version = real.match(/^SHIM_VERSION=(\d+)$/m)?.[1];
  assert.ok(version, "scripts/huddlecafe has a SHIM_VERSION line");
  assert.match(kept.stderr, new RegExp(`Keeping the newer huddlecafe command .* \\(version ${version}\\)`));
  assert.equal(readFileSync(path.join(installed.usrbin, "huddlecafe"), "utf8"), real, "the newer command is not replaced");
});

// Value: protects=the bootstrap downloads from GitHub over https only, unless the CI job's test harness file names a
// local release server (plain http allowed only on 127.0.0.1); any other origin in that file stops the bootstrap
// before a download; fails_when=a real server's download can be redirected or downgraded to http, the harness origin
// is ignored (CI cannot install), or a bad origin is followed; why_new=the CI job's release origin;
// seam=stub curl recording each URL and its --proto; no_claim=curl's own enforcement of --proto
test("the bootstrap downloads from GitHub over https, or from the CI harness's local server", (t) => {
  const s = server(t);
  const protos = path.join(s.tmp, "..", "protos");
  const plainFollows = path.join(s.tmp, "..", "plain-follows");
  const plain = s.run(["--yes"], { PROTOS: protos, FOLLOWS: plainFollows });
  assert.match(readFileSync(plainFollows, "utf8"), /^-L$/m, "GitHub's own redirects are followed");
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(plain.calls.filter((line) => /^https?:/.test(line)).every((url) => url.startsWith(ORIGIN)));
  assert.deepEqual([...new Set(readFileSync(protos, "utf8").trim().split("\n"))], ["=https"], "https only on a real server");
  assert.doesNotMatch(plain.stderr, /Test harness/);

  // Quoted as the CLI also reads it (found in review).
  writeFileSync(path.join(s.etc, "test-harness"), "RELEASE_ORIGIN=http://127.0.0.1:8099/\nTLS=\"hostname-only\"\n", { mode: 0o600 });
  writeFileSync(protos, "");
  const follows = path.join(s.tmp, "..", "follows");
  writeFileSync(follows, "");
  const local = s.run(["--yes"], { PROTOS: protos, FOLLOWS: follows, SERVE_ORIGIN: "http://127.0.0.1:8099/releases/download/v0.2.0/" });
  assert.equal(readFileSync(follows, "utf8"), "", "found in review: no redirect is followed off the harness's local server");
  assert.equal(local.status, 0, local.stderr);
  const urls = local.calls.slice(plain.calls.length).filter((line) => /^https?:/.test(line));
  assert.deepEqual(urls, ["SHA256SUMS", "huddlecafe", ...STAGED].map((name) => `http://127.0.0.1:8099/releases/download/v0.2.0/${name}`));
  assert.deepEqual([...new Set(readFileSync(protos, "utf8").trim().split("\n"))], ["=http,https"]);
  assert.match(local.stderr, /Test harness: .*test-harness is present; this is not a real install\./);

  // The CLI's rules (scripts/cli/test-harness.mjs): each refused before any download.
  let before = local.calls.length;
  for (const [text, mode, why] of [["RELEASE_ORIGIN=http://releases.example.org\n", 0o600, /RELEASE_ORIGIN=http:\/\/releases\.example\.org, which is not allowed/],
    ["RELEASE_ORIGIN=http://127.0.0.1:x\n", 0o600, /which is not allowed/],
    ["RELEASE_ORIGN=http://127.0.0.1:8099\n", 0o600, /sets RELEASE_ORIGN, which is not a test harness setting/],
    ["RELEASE_ORIGIN=https://releases.example.org\n", 0o600, /which is not allowed/],
    ["TLS=off\n", 0o600, /sets TLS=off, which is not allowed/],
    ["CADDY=admin 0.0.0.0:2019\n", 0o600, /sets CADDY=admin 0\.0\.0\.0:2019, which is not allowed/],
    ["TLS=hostname-only\n", 0o666, /is writable by other users/]]) {
    writeFileSync(path.join(s.etc, "test-harness"), text, { mode });
    chmodSync(path.join(s.etc, "test-harness"), mode);
    const refused = s.run(["--yes"]);
    assert.equal(refused.status, 3, text);
    assert.match(refused.stderr, /error\[HC_TEST_HARNESS\]/);
    assert.match(refused.stderr, why);
    assert.deepEqual(refused.calls.slice(before), [], "nothing downloaded or run");
    before = refused.calls.length;
  }
  // A link to nothing is not "no file" (found in review): refused before anything changes.
  rmSync(path.join(s.etc, "test-harness"));
  symlinkSync(path.join(s.tmp, "..", "nowhere"), path.join(s.etc, "test-harness"));
  const dangling = s.run(["--yes"]);
  assert.equal(dangling.status, 3);
  assert.match(dangling.stderr, /test-harness is not a plain file/);
  assert.deepEqual(dangling.calls.slice(before), []);
  // A link to a file elsewhere is not the file (found in review).
  rmSync(path.join(s.etc, "test-harness"));
  writeFileSync(path.join(s.tmp, "..", "elsewhere"), "TLS=hostname-only\n", { mode: 0o600 });
  symlinkSync(path.join(s.tmp, "..", "elsewhere"), path.join(s.etc, "test-harness"));
  const linked = s.run(["--yes"]);
  assert.equal(linked.status, 3);
  assert.match(linked.stderr, /test-harness is not a plain file/);
  assert.deepEqual(linked.calls.slice(before), []);
});

// Value: protects=a release published from another repository (a private rehearsal) has its bootstrap download
// every file from that repository, never the public one; fails_when=the rendered origin is ignored or a download
// goes to the public repository; why_new=release rehearsal (10e); seam=stub curl; no_claim=GitHub's own redirects
test("a release published elsewhere downloads every file from its own repository", (t) => {
  const origin = "https://github.com/example-owner/huddlecafe-rehearsal";
  const s = server(t, { origin });
  const served = `${origin}/releases/download/v0.2.0/`;
  const result = s.run(["--yes"], { SERVE_ORIGIN: served });
  assert.equal(result.status, 0, result.stderr);
  const urls = result.calls.filter((line) => /^https?:/.test(line));
  assert.deepEqual(urls, ["SHA256SUMS", "huddlecafe", ...STAGED].map((name) => `${served}${name}`), "only the rehearsal repository");
  assert.match(result.stderr, new RegExp(`downloading the release files from ${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});
