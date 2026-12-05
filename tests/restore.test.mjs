import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { readJournal, recordStep } from "../scripts/cli/journal.mjs";
import { parseKeyValue } from "../scripts/cli/state.mjs";
import { main } from "../scripts/cli/main.mjs";
import { newOpId } from "../scripts/cli/ops.mjs";
import { createPrompter } from "../scripts/cli/prompt.mjs";
import { compareTags } from "../scripts/cli/restore.mjs";
import { gunzipLimited, listTar, safeName, writeCanonical } from "../scripts/cli/tar.mjs";
import { archive, database, image, NEW, OLD, sha, tar, version } from "./support/restore-archive.mjs";

// `huddlecafe restore` against archives built here byte by byte (so broken
// ones can be built too) and a stand-in docker whose volumes are temporary
// directories: the real swap, put-back and sign-out scripts run on them.
// Compose, real containers and the release download are stand-ins.

const root = process.cwd();
/** An install at v0.2.1 with its own data, sites and config; docker is a stand-in over temporary volumes. */
function server(t, { tag = "v0.2.1", missing = [], pullFails = false, upFails = 0, overrideJson = null, sums = "match", healthy = true, releaseImages = 1, probeCommit = null, currentJson = null, leftovers = () => "", servedOrigin = null } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-restore-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const configDir = path.join(base, "etc");
  const installDir = path.join(base, "opt");
  const appData = path.join(base, "vol-app");
  const caddyData = path.join(base, "vol-caddy");
  for (const dir of [configDir, installDir, path.join(appData, "uploads"), path.join(caddyData, "sites-enabled")]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(configDir, "install.conf"), `INSTALL_DIR=${installDir}\nPUBLIC_IP=203.0.113.7\n`);
  const config = { ".env.production": "APP_DOMAIN=dest.example.com\nLIVEKIT_DOMAIN=livekit.dest.example.com\n", VERSION: version(tag, NEW, 2),
    "docker-compose.production.yml": "compose of this install\n", Caddyfile: "caddy of this install\n", "livekit.production.yaml": "livekit of this install\n" };
  for (const [name, body] of Object.entries(config)) writeFileSync(path.join(installDir, name), body);
  writeFileSync(path.join(appData, "huddlecafe.db"), database(base, "dest@example.com"));
  writeFileSync(path.join(appData, "uploads", "new.png"), "new picture");
  writeFileSync(path.join(caddyData, "sites-enabled", "dest.caddy"), "dest site\n");
  const calls = [];
  const fetched = [];
  let ups = 0;
  const run = (program, args, options = {}) => {
    // The leftover check before each start (commands.mjs removeInterruptedRecreates): none here.
    if (args[0] === "ps" && args.includes("{{.ID}} {{.Names}} {{.State}}")) return { status: 0, stdout: leftovers(), stderr: "" };
    calls.push({ program, args, stdinFile: options.stdinFile ?? null });
    if (program === "diff") return spawnSync("diff", args, { encoding: "utf8" });
    if (args[0] === "image") return { status: missing.includes(args[2]) ? 1 : 0, stdout: "", stderr: "" };
    if (args[0] === "pull") return { status: pullFails ? 1 : 0, stdout: "", stderr: "" };
    if (args[0] === "compose") {
      // The archive's settings (staged under .restore-) or this install's own.
      if (args.includes("config")) {
        const archived = args[args.indexOf("-f") + 1].includes(".restore-");
        const current = typeof currentJson === "function" ? currentJson() : currentJson;
        return { status: 0, stdout: (archived ? overrideJson : current) ?? '{"services":{}}', stderr: "" };
      }
      if (args.includes("up") && ups++ < upFails) return { status: 1, stdout: "", stderr: "container failed to start\n" };
      return { status: 0, stdout: "", stderr: "" };
    }
    assert.equal(args[0], "run", args.join(" "));
    const mounts = [];
    const env = {};
    let at = 1;
    let cwd = root;
    while (args[at] !== "--entrypoint") {
      if (args[at] === "-v") {
        const [source, target] = args[at + 1].split(":");
        mounts.push([target, source.endsWith("_app_data") || source === "custom_app" ? appData : source.endsWith("_caddy_data") || source === "custom_caddy" ? caddyData : source]);
        at += 2;
      } else if (args[at] === "-e") {
        const [name, ...value] = args[at + 1].split("=");
        env[name] = value.join("=");
        at += 2;
      } else if (args[at] === "-w") {
        cwd = root;
        at += 2;
      } else at += 1;
    }
    const shell = args[at + 1];
    let script = args[at + 4];
    for (const [target, source] of mounts.sort((a, b) => b[0].length - a[0].length)) script = script.replaceAll(target, source);
    const fd = options.stdinFile ? openSync(options.stdinFile, "r") : null;
    try {
      if (shell === "node") return spawnSync(process.execPath, ["-e", script], { encoding: "utf8", cwd });
      return spawnSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env }, stdio: [fd ?? "ignore", "pipe", "pipe"] });
    } finally {
      if (fd !== null) closeSync(fd);
    }
  };
  let now = 0;
  const hooks = {
    now: () => now, sleep: async (ms) => { now += ms; },
    probe: async () => (healthy ? { ok: true, status: 200, body: { ok: true, commit: probeCommit ?? readFileSync(path.join(installDir, "VERSION"), "utf8").match(/^commit=(.*)$/m)[1] } } : { error: "ECONNREFUSED" }),
    // The release's own files, as GitHub serves them: SHA256SUMS lists release.json too.
    fetchText: async (url) => {
      fetched.push(url);
      if (sums !== "match") return null;
      const tag = url.match(/download\/(v[\d.]+)\//)[1];
      // A release names the repository that publishes it (none: the public one); servedOrigin stands in for a copy.
      const from = url.slice(0, url.indexOf("/releases/"));
      const named = servedOrigin ?? (from === "https://github.com/metadot/huddlecafe" ? undefined : from);
      const release = JSON.stringify({ tag, images: Object.fromEntries(["app", "cli", "livekit", "caddy", "redis"].map((name) => [name, image(name, releaseImages)])), ...(named ? { origin: named } : {}) });
      if (url.endsWith("/release.json")) return release;
      return [...["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml"].map((name) => `${sha(`${name === "docker-compose.production.yml" ? "compose" : name === "Caddyfile" ? "caddy" : "livekit"} of the archive\n`)}  ${name}`),
        `${sha(release)}  release.json`].join("\n");
    },
  };
  const lines = { out: "", err: "" };
  const out = { line: (l) => { lines.err += `${l}\n`; }, error: (code, message, fix) => { lines.err += `error[${code}]: ${message}\n${fix ? `Fix: ${fix}\n` : ""}`; }, mark: { ok: "OK", fail: "FAIL", warn: "WARN" } };
  const restore = async (args, { prompter = (phase) => createPrompter({ phase, isTTY: false }), between = () => {} } = {}) => {
    const op = newOpId("restore");
    const envs = { HC_CONFIG_DIR: configDir };
    const stdout = { write: (text) => { lines.out += text; } };
    const planned = await main(["restore", ...args, "--phase", "plan", "--op", op], { env: envs, run, out, stdout, hooks, prompter });
    if (planned !== 0) return { exit: planned, op };
    between();
    return { exit: await main(["restore", "--phase", "execute", "--op", op], { env: envs, run, out, stdout, hooks, prompter }), op };
  };
  const users = () => {
    const db = new Database(path.join(appData, "huddlecafe.db"), { readonly: true });
    try {
      return { email: db.prepare("SELECT email FROM users").get().email, sessions: db.prepare("SELECT count(*) AS n FROM sessions").get().n,
        links: db.prepare("SELECT id FROM magic_links ORDER BY id").all().map((row) => row.id), mail: db.prepare("SELECT id FROM mail_outbox ORDER BY id").all().map((row) => row.id) };
    } finally {
      db.close();
    }
  };
  return { base, configDir, installDir, appData, caddyData, calls, lines, restore, users, fetched };
}

/** An archive's parts with its manifest changed by `edit`. */
const withManifest = (parts, edit) => {
  const manifest = JSON.parse(parts["manifest.json"]);
  edit(manifest);
  return { ...parts, "manifest.json": Buffer.from(JSON.stringify(manifest)) };
};

const asides = (dir) => readdirSync(dir).filter((name) => /^pre-restore-/.test(name));
const untouched = (s) => {
  assert.equal(s.users().email, "dest@example.com");
  assert.equal(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), version("v0.2.1", NEW, 2));
  assert.ok(existsSync(path.join(s.caddyData, "sites-enabled", "dest.caddy")));
  assert.deepEqual(asides(s.appData), []);
  assert.deepEqual(readdirSync(s.installDir).filter((name) => /^(\.restore-|pre-restore-)/.test(name)), [], "no staging or aside left");
  assert.ok(!existsSync(path.join(s.installDir, "maintenance", "active")));
  assert.equal(readJournal(s.configDir), null);
};

// Value: protects=a restore puts the archive's data, Caddy sites and config in place, keeps the replaced ones aside,
// signs everyone out (sessions, unused links, unsent sign-in mail) before the app starts, keeps install.conf, and
// prints the undo command; --undo puts the replaced state back and signs everyone out again; fails_when=data, sites
// or config are not swapped or not kept, a session survives, used links or other mail are dropped, or undo leaves the
// restored state; why_new=new restore command; seam=stand-in docker over temporary volumes running the real scripts;
// no_claim=Compose and real containers
test("a restore swaps in the archive, signs everyone out, and --undo puts the install back", async (t) => {
  const s = server(t);
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com"), sites: { "blog.caddy": "blog.example.com { respond old }\n" } });
  // Found in review: operator-managed Caddy sites are settings no release vouches for, so they need consent.
  const refused = await s.restore([file, "--yes"]);
  assert.equal(refused.exit, 3);
  assert.match(s.lines.err, /HC_RESTORE_UNTRUSTED_CONFIG\]: the archive holds Caddy sites \(sites-enabled\/blog\.caddy\), which no release can vouch for\./);
  untouched(s);
  const result = await s.restore([file, "--yes", "--trust-archive-config"]);
  assert.equal(result.exit, 0, s.lines.err);
  assert.deepEqual(s.users(), { email: "ops@example.com", sessions: 0, links: ["l2"], mail: ["m2", "m3"] }, "signed out: sessions, unused links and unsent sign-in mail");
  assert.equal(readFileSync(path.join(s.appData, "uploads", "old.png"), "utf8"), "old picture");
  assert.ok(!existsSync(path.join(s.appData, "uploads", "new.png")), "uploads made after the backup are gone from the running install");
  const [aside] = asides(s.appData);
  assert.match(aside, /^pre-restore-\d{8}T\d{6}Z$/);
  assert.equal(readFileSync(path.join(s.appData, aside, "uploads", "new.png"), "utf8"), "new picture", "the replaced data is kept");
  assert.ok(existsSync(path.join(s.caddyData, "sites-enabled", "blog.caddy")) && !existsSync(path.join(s.caddyData, "sites-enabled", "dest.caddy")));
  assert.ok(existsSync(path.join(s.caddyData, aside, "sites-enabled", "dest.caddy")));
  // The archive's release, with this server's own CLI image (found in review: it gets the Docker socket).
  assert.equal(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), `${version("v0.2.0", OLD, 1).replace(/^cli_image=.*\n/m, "")}cli_image=${image("cli", 2)}\n`);
  assert.equal(readFileSync(path.join(s.installDir, "Caddyfile"), "utf8"), "caddy of the archive\n");
  assert.ok(s.calls.some((call) => call.args.includes("up") && call.args.includes("--force-recreate")), "found in review: containers mount the swapped files");
  const check = s.calls.find((call) => call.args.some((arg) => typeof arg === "string" && arg.includes("integrity_check")));
  assert.ok(check.args.includes("--user") && check.args.some((arg) => /:\/check:ro$/.test(arg)), "found in review: the database check reads the private copy as root, read-only");
  const fed = s.calls.filter((call) => call.stdinFile).map((call) => path.relative(s.installDir, call.stdinFile));
  assert.deepEqual(fed.map((file) => file.replace(/^\.restore-[^/]+\//, "")), ["data.tar", "caddy-sites.tar"], "found in review: the volumes get the tar written from checked entries, not the archive's own");
  assert.equal(readFileSync(path.join(s.installDir, aside, "config", "Caddyfile"), "utf8"), "caddy of this install\n");
  assert.match(readFileSync(path.join(s.configDir, "install.conf"), "utf8"), /PUBLIC_IP=203\.0\.113\.7/, "install.conf stays this server's own");
  assert.equal(readJournal(s.configDir), null);
  assert.deepEqual(readdirSync(s.installDir).filter((name) => name.startsWith(".restore-")), [], "staging removed");
  assert.ok(!existsSync(path.join(s.installDir, "maintenance", "active")));
  assert.match(s.lines.err, new RegExp(`To put it back: sudo huddlecafe restore --undo ${aside}`));
  const order = s.calls.map((call) => (call.args[0] === "compose" ? call.args.find((arg) => ["stop", "up", "exec"].includes(arg)) : call.args.includes("node") && call.args.some((a) => a.includes("DELETE FROM sessions")) ? "sign-out" : null)).filter(Boolean);
  assert.deepEqual(order.slice(0, 3), ["stop", "sign-out", "up"], "signed out before the app starts");

  const envFile = path.join(s.installDir, ".env.production");
  assert.equal(readFileSync(`${envFile}.last-good`, "utf8"), readFileSync(envFile, "utf8"), "found in review: the restored settings are the ones to come back to");
  const undone = await s.restore(["--undo", aside, "--yes"]);
  assert.equal(undone.exit, 0, s.lines.err);
  assert.equal(readFileSync(`${envFile}.last-good`, "utf8"), readFileSync(envFile, "utf8"), "found in review: and after --undo, the settings put back");
  assert.equal(s.users().email, "dest@example.com");
  assert.equal(s.users().sessions, 0, "undo signs everyone out too");
  assert.equal(readFileSync(path.join(s.appData, "uploads", "new.png"), "utf8"), "new picture");
  assert.ok(!existsSync(path.join(s.appData, "uploads", "old.png")), "what came after the restore is discarded");
  assert.ok(existsSync(path.join(s.caddyData, "sites-enabled", "dest.caddy")) && !existsSync(path.join(s.caddyData, "sites-enabled", "blog.caddy")));
  assert.equal(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), version("v0.2.1", NEW, 2));
  assert.deepEqual(asides(s.appData), []);
  assert.deepEqual(asides(s.installDir), []);
  assert.equal(readJournal(s.configDir), null);
});

// Value: protects=a restore that fails once started puts data, sites and config back and starts the install as it
// was, exiting 10 with nothing kept aside and the journal cleared; fails_when=a failed restore leaves the archive's
// state, a half swap or a journal behind; why_new=new restore; seam=stand-in compose up failing; no_claim=none
test("a restore that fails after it started puts everything back (exit 10)", async (t) => {
  const s = server(t, { upFails: 1 });
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com") });
  const result = await s.restore([file, "--yes"]);
  assert.equal(result.exit, 10, s.lines.err);
  assert.match(s.lines.err, /error\[HC_RESTORE_ROLLED_BACK\]: the restore failed \(starting the restored install failed: container failed to start\.\); the install is back as it was and running/);
  untouched(s);
  assert.equal(s.users().sessions, 2, "an automatic rollback signs nobody out");
});

// Value: protects=every plan-time refusal changes nothing (no staging left, data, config and sites as they were):
// a path outside the archive, a link, a tampered file, a manifest of another format, a file the manifest does not
// list, a data file off its data.files checksum, Caddy sites outside sites-enabled/, a damaged database, an archive from a newer version, an image
// that cannot be had, untrusted config under --yes, an override that widens access, another operation's journal;
// fails_when=a bad archive gets past the checks, or a refusal leaves anything behind; why_new=new restore;
// seam=forged archives; no_claim=none
test("a bad archive or setting is refused before anything is touched", async (t) => {
  const db = (s) => database(s.base, "ops@example.com");
  const cases = [
    [(s) => archive(s.base, { db: db(s), outerExtra: [{ name: "../escape", data: "x" }] }), {}, [], "HC_RESTORE_ARCHIVE", /names a file outside itself/],
    [(s) => archive(s.base, { db: db(s), outerExtra: [{ name: "config/link", type: "2", linkname: "/etc/shadow" }] }), {}, [], "HC_RESTORE_ARCHIVE", /a link, a device/],
    [(s) => archive(s.base, { db: db(s), outerExtra: [{ name: "extra.txt", data: "x" }] }), {}, [], "HC_RESTORE_ARCHIVE", /holds something a backup never does/],
    [(s) => archive(s.base, { db: db(s), mutate: (parts) => ({ ...parts, "config/Caddyfile": Buffer.from("tampered\n") }) }), {}, [], "HC_RESTORE_CHECKSUM", /config\/Caddyfile in the archive does not match its checksum/],
    // Manifest checks (carried from 7a): its format, its file list, data.files, and the Caddy sites' contents.
    [(s) => archive(s.base, { db: db(s), mutate: (parts) => withManifest(parts, (m) => { m.format = 2; }) }), {}, [], "HC_RESTORE_FORMAT", /format is 2; this huddlecafe reads format 1/],
    // Found in review: an archive from the CI job (or edited to look like one) would bring Caddy configuration in,
    // through .env.production in any form Compose reads or through an override; Compose's resolved view decides.
    [(s) => archive(s.base, { db: db(s), extraConfig: { ".env.production": "APP_DOMAIN=office.example.com\nLIVEKIT_DOMAIN=livekit.office.example.com\nHUDDLECAFE_CADDY_GLOBAL: local_certs\n" } }),
      { overrideJson: JSON.stringify({ services: { caddy: { environment: { HUDDLECAFE_CADDY_GLOBAL: "local_certs" } } } }) }, [], "HC_TEST_HARNESS", /the archive's settings set HUDDLECAFE_CADDY_GLOBAL/],
    [(s) => archive(s.base, { db: db(s), override: "services: {}\n" }),
      { overrideJson: JSON.stringify({ services: { caddy: { environment: ["HUDDLECAFE_CADDY_GLOBAL=admin 0.0.0.0:2019"] } } }) }, ["--trust-archive-config"], "HC_TEST_HARNESS", /the archive's settings set HUDDLECAFE_CADDY_GLOBAL/],
    [(s) => archive(s.base, { db: db(s), mutate: (parts) => withManifest(parts, (m) => { delete m.files["config/livekit.production.yaml"]; }) }), {}, [], "HC_RESTORE_CHECKSUM", /not the ones its manifest lists/],
    [(s) => archive(s.base, { db: db(s), mutate: (parts) => withManifest(parts, (m) => { m.data.files["vapid.json"] = sha("another pair"); }) }), {}, [], "HC_RESTORE_CHECKSUM", /a data file in the archive does not match its checksum/],
    [(s) => archive(s.base, { db: db(s), mutate: (parts) => {
      const sites = tar([{ name: "etc/cron.d/x", data: "* * * * * root sh\n" }]);
      return withManifest({ ...parts, "caddy-sites.tar": sites }, (m) => { m.files["caddy-sites.tar"] = sha(sites); });
    } }), {}, [], "HC_RESTORE_ARCHIVE", /Caddy sites hold something outside sites-enabled/],
    [(s) => archive(s.base, { db: Buffer.from("not a database at all, just text that is long enough") }), {}, [], "HC_RESTORE_DATABASE", /fails SQLite's check/],
    [(s) => archive(s.base, { db: db(s), tag: "v0.3.0" }), {}, [], "HC_RESTORE_NEWER", /from Huddle Cafe v0\.3\.0, newer than this install \(v0\.2\.1\)/],
    [(s) => archive(s.base, { db: db(s) }), { missing: [image("app", 1)], pullFails: true }, [], "HC_RESTORE_IMAGE", /the app image .* could not be pulled\.\nFix: .*--image/],
    [(s) => archive(s.base, { db: db(s) }), { sums: null }, [], "HC_RESTORE_UNTRUSTED_CONFIG", /could not be checked against Huddle Cafe v0\.2\.0's own/],
    [(s) => archive(s.base, { db: db(s), override: "services: {}\n" }), { overrideJson: JSON.stringify({ services: { app: { privileged: true } } }) }, ["--trust-archive-config"],
      "HC_RESTORE_OVERRIDE", /widen what the stack can reach \(app: privileged\)/],
    // Found in review: a named volume can be a host path in disguise.
    [(s) => archive(s.base, { db: db(s), override: "services: {}\n" }), { overrideJson: JSON.stringify({ services: {}, volumes: { root: { driver_opts: { type: "none", o: "bind", device: "/" } } } }) }, ["--trust-archive-config"],
      "HC_RESTORE_OVERRIDE", /\(volume root: driver_opts\)/],
    // Found in review: a forged VERSION could choose any image; the release's release.json decides.
    ...[[{ services: { app: { ipc: "host" } } }, /app: ipc host/], [{ services: { app: { security_opt: ["seccomp=unconfined"] } } }, /app: security_opt/],
      [{ services: { app: { volumes_from: ["other"] } } }, /app: volumes_from/], [{ services: {}, volumes: { data: { driver: "nfs" } } }, /volume data: driver nfs/],
      [{ services: {}, secrets: { key: { file: "/root/.ssh/id_ed25519" } } }, /secrets key: \/root\/\.ssh\/id_ed25519/],
      [{ services: {}, volumes: { app_data: { name: "elsewhere_app" } } }, /volume app_data is elsewhere_app, not huddlecafe_app_data/]]
      .map(([config, message]) => [(s) => archive(s.base, { db: db(s), override: "services: {}\n" }), { overrideJson: JSON.stringify(config) }, ["--trust-archive-config"], "HC_RESTORE_OVERRIDE", message]),
    [(s) => archive(s.base, { db: db(s), mutate: (parts) => { const rest = { ...parts }; delete rest["config/Caddyfile"]; const m = JSON.parse(rest["manifest.json"]); delete m.files["config/Caddyfile"]; return { ...rest, "manifest.json": Buffer.from(JSON.stringify(m)) }; } }),
      {}, [], "HC_RESTORE_ARCHIVE", /has no config\/Caddyfile/],
    [(s) => archive(s.base, { db: db(s), override: "services: {}\n" }), { overrideJson: JSON.stringify({ services: { app: { volumes: [{ type: "volume", source: "other_data", target: "/app/data" }] } } }) }, ["--trust-archive-config"],
      "HC_RESTORE_OVERRIDE", /app does not keep its data in app_data/],
    [(s) => archive(s.base, { db: db(s) }), { releaseImages: 3 }, [], "HC_RESTORE_UNTRUSTED_CONFIG", /the archive's VERSION \(its images\) differ from Huddle Cafe v0\.2\.0's own/],
    [(s) => archive(s.base, { db: db(s) }), { overrideJson: JSON.stringify({ services: { livekit: { volumes: [{ type: "bind", source: "/etc/livekit.yaml" }] } } }) }, [],
      "HC_RESTORE_UNTRUSTED_CONFIG", /a host path outside the install \(livekit mounts \/etc\/livekit\.yaml\)/],
  ];
  for (const [build, options, extra, code, message] of cases) {
    const s = server(t, options);
    const { file } = build(s);
    const result = await s.restore([file, "--yes", ...extra]);
    assert.equal(result.exit, 3, `${code}: ${s.lines.err}`);
    assert.match(s.lines.err, new RegExp(`error\\[${code}\\]: `), code);
    assert.match(s.lines.err, message, code);
    untouched(s);
    assert.ok(!s.calls.some((call) => call.args[0] === "compose" && call.args.includes("stop")), `${code}: nothing stopped`);
  }
  const trusted = server(t, { sums: null });
  assert.equal((await trusted.restore([archive(trusted.base, { db: database(trusted.base, "ops@example.com") }).file, "--yes", "--trust-archive-config"])).exit, 0, trusted.lines.err);

  const busy = server(t);
  recordStep(busy.configDir, { op: "update", step: "candidate" });
  assert.equal((await busy.restore([archive(busy.base, { db: database(busy.base, "ops@example.com") }).file, "--yes"])).exit, 11);
  assert.equal(compareTags("v0.10.0", "v0.9.9"), 1);
  assert.equal(compareTags("dev", "v0.2.0"), null);
});

// Value: protects=without --yes the preview names the source beside the destination, both versions, the backup time
// with its zone and every consequence, and a "no" (the default) changes nothing; fails_when=a consequence is missing
// from the preview, or an empty answer restores; why_new=new restore; seam=scripted answers; no_claim=a real terminal
test("the preview says what a restore does, and the default answer is no", async (t) => {
  const s = server(t);
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com") });
  const prompter = (phase) => createPrompter({ phase, isTTY: true, output: { write: () => {} }, read: async () => "" });
  const result = await s.restore([file], { prompter });
  assert.equal(result.exit, 2);
  for (const line of [/from {4}office\.example\.com \(project huddlecafe, \/srv\/source\)/, /onto {4}dest\.example\.com \(project huddlecafe, /, /version Huddle Cafe v0\.2\.0 \(this install runs v0\.2\.1\)/,
    /made 20 Nov 2026, 03:30 UTC/, /The archive's install directory \/srv\/source maps to /, /The install will answer at office\.example\.com, the archive's address/,
    /Messages and uploads created after this backup will be removed/, /Everyone is signed out, unused sign-in links stop working and queued sign-in mail is dropped/,
    /Accounts deactivated after this backup are active again/]) assert.match(s.lines.err, line);
  untouched(s);
});

// Value: protects=the tar reader refuses names outside the archive, links and devices, truncated archives and a gzip
// that unpacks past its limit, and reads pax and GNU long names; fails_when=any refusal is dropped; why_new=new tar
// reader; seam=forged tars; no_claim=every tar dialect
test("the tar reader refuses what a backup never holds", async (t) => {
  for (const bad of ["/etc/passwd", "a/../../b", "a/./b", "a\\b", "a//b"]) assert.throws(() => safeName(bad), /outside itself/, bad);
  assert.equal(safeName("./config/"), "config");
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-tar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, buf) => { writeFileSync(path.join(dir, name), buf); return path.join(dir, name); };
  for (const type of ["1", "2", "3", "4", "6"]) assert.throws(() => listTar(write(`t${type}`, tar([{ name: "x", type }]))), /a link, a device/, type);
  const good = tar([{ name: "a.txt", data: "hello" }]);
  assert.throws(() => listTar(write("cut", good.subarray(0, 600))), /cut short/);
  const long = "d/".repeat(70) + "file.txt";
  const gnu = tar([{ name: "././@LongLink", type: "L", data: `${long}\0` }, { name: "short", data: "x" }]);
  assert.deepEqual(listTar(write("gnu", gnu)).map((entry) => entry.name), [long]);
  const gz = write("big.gz", zlib.gzipSync(Buffer.alloc(4 * 1024 * 1024)));
  await assert.rejects(gunzipLimited(gz, path.join(dir, "out"), 1024 * 1024), (error) => error.code === "HC_RESTORE_TOO_LARGE");
  assert.ok(!existsSync(path.join(dir, "out")));
});

// Value: protects=a restore interrupted while the current data was moving aside (before every original was aside) is
// put back by --undo without deleting the originals still in place; fails_when=put-back deletes what is at the top
// before knowing every original is aside; why_new=the marker files exist for this; seam=a state built by hand, as a
// crash leaves it; no_claim=a real crash
test("--undo after a restore interrupted mid-move keeps every original", async (t) => {
  const s = server(t);
  const aside = "pre-restore-20261125T100000Z";
  mkdirSync(path.join(s.appData, aside));
  // Crashed after moving uploads aside, before the database and before the marker.
  spawnSync("mv", [path.join(s.appData, "uploads"), path.join(s.appData, aside, "uploads")]);
  mkdirSync(path.join(s.installDir, aside, "config"), { recursive: true });
  recordStep(s.configDir, { op: "restore", step: "data", aside, install_dir: s.installDir });
  const result = await s.restore(["--undo", aside, "--yes"]);
  assert.equal(result.exit, 0, s.lines.err);
  assert.equal(s.users().email, "dest@example.com", "the database that never moved is still there");
  assert.equal(readFileSync(path.join(s.appData, "uploads", "new.png"), "utf8"), "new picture", "the uploads came back");
  assert.deepEqual(asides(s.appData), []);
  assert.equal(readJournal(s.configDir), null);
});

// Value: protects=after a restore whose own rollback could not restart the install (exit 11), the command the error
// prints (restore --undo <aside>) recovers it and clears the journal; fails_when=the put-back removes the aside before
// the restart succeeds, so the advised undo finds nothing and the journal blocks every command; why_new=only a
// successful rollback is tested; seam=stand-in compose up failing twice; no_claim=a real Docker failure
test("a rollback that cannot restart the install leaves an undo that recovers it (exit 11)", async (t) => {
  const s = server(t, { upFails: 2 });
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com") });
  const result = await s.restore([file, "--yes"]);
  assert.equal(result.exit, 11, s.lines.err);
  assert.match(s.lines.err, /error\[HC_RESTORE_ROLLBACK_FAILED\]: /);
  const aside = s.lines.err.match(/restore --undo (pre-restore-\d{8}T\d{6}Z)/)?.[1];
  assert.ok(aside, s.lines.err);
  assert.equal(readJournal(s.configDir)?.op, "restore", "the journal keeps the operation");
  const undone = await s.restore(["--undo", aside, "--yes"]);
  assert.equal(undone.exit, 0, `the command the error printed recovers the install: ${s.lines.err}`);
  assert.equal(s.users().email, "dest@example.com");
  assert.equal(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), version("v0.2.1", NEW, 2));
  assert.equal(readJournal(s.configDir), null);
  assert.ok(!existsSync(path.join(s.installDir, "maintenance", "active")));
});

// Value: protects=a restore and its undo never move or delete what the data volume keeps beside the data (earlier
// pre-restore asides, backup and restore staging, failed-*.db, *.pre-* leftovers); fails_when=the KEEP pattern is
// dropped from the swap or the put-back, nesting an earlier aside in the new one or deleting it; why_new=the happy-path
// test starts from a volume with none of these; seam=stand-in docker over a temporary volume; no_claim=none beyond protects
test("a restore and its undo leave earlier asides, staging and database leftovers where they are", async (t) => {
  const s = server(t);
  const kept = ["pre-restore-20261101T000000Z/uploads/x.png", "backup-stage-abc/huddlecafe.db", "failed-20261101.db", "huddlecafe.db.pre-v0.2.0"];
  for (const name of kept) {
    mkdirSync(path.dirname(path.join(s.appData, name)), { recursive: true });
    writeFileSync(path.join(s.appData, name), name);
  }
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com") });
  assert.equal((await s.restore([file, "--yes"])).exit, 0, s.lines.err);
  const aside = asides(s.appData).find((name) => name !== "pre-restore-20261101T000000Z");
  assert.ok(aside);
  for (const name of kept) assert.ok(existsSync(path.join(s.appData, name)), `${name} stays at the top of the volume`);
  assert.deepEqual(readdirSync(path.join(s.appData, aside)).filter((name) => !name.startsWith(".restore-")).sort(), ["huddlecafe.db", "uploads"]);
  assert.equal((await s.restore(["--undo", aside, "--yes"])).exit, 0, s.lines.err);
  for (const name of kept) assert.ok(existsSync(path.join(s.appData, name)), `${name} survives the undo`);
  assert.equal(s.users().email, "dest@example.com");
});

// Value: protects=an archive of a source build (tag=dev, its app image not pullable) restores with --image <ref>, which
// becomes the install's app image, and is refused without it or with a malformed ref; fails_when=--image is ignored by
// the image check or not written to VERSION; why_new=--image is never passed in other tests; seam=stand-in docker;
// no_claim=that the image matches the archive's data
test("an archive of a source build restores with --image", async (t) => {
  const s = server(t, { missing: [image("app", 1)], pullFails: true, sums: null });
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com"), tag: "dev" });
  const refused = await s.restore([file, "--yes", "--trust-archive-config"]);
  assert.equal(refused.exit, 3);
  assert.match(s.lines.err, /error\[HC_RESTORE_IMAGE\]: the app image/);
  assert.equal((await s.restore([file, "--yes", "--trust-archive-config", "--image", "Not A Ref"])).exit, 2);
  assert.match(s.lines.err, /--image takes an image reference/);
  untouched(s);
  const result = await s.restore([file, "--yes", "--trust-archive-config", "--image", "huddlecafe-app:built"]);
  assert.equal(result.exit, 0, s.lines.err);
  const restored = readFileSync(path.join(s.installDir, "VERSION"), "utf8");
  assert.match(restored, /^app_image=huddlecafe-app:built$/m);
  assert.match(restored, /^tag=dev$/m);
  assert.equal(s.users().email, "ops@example.com");

  // Found in review: --image wins however the archive writes app_image (the reader trims and takes the last).
  const repeated = server(t, { missing: [image("app", 1), image("app", 7)], pullFails: true, sums: null });
  const { file: repeatedFile } = archive(repeated.base, { db: database(repeated.base, "ops@example.com"), tag: "dev",
    extraConfig: { VERSION: `${version("dev", OLD, 1)}  app_image = ${image("app", 7)}\n` } });
  assert.equal((await repeated.restore([repeatedFile, "--yes", "--trust-archive-config", "--image", "huddlecafe-app:built"])).exit, 0, repeated.lines.err);
  assert.equal(parseKeyValue(readFileSync(path.join(repeated.installDir, "VERSION"), "utf8")).app_image, "huddlecafe-app:built");
});

// Value: protects=--undo refuses a name that is not a pre-restore aside, an aside that is not there, and runs over no
// other operation's unfinished journal, stopping nothing; fails_when=the name check or the journal guard is dropped,
// so an undo runs over an interrupted update or another restore; why_new=only matching-journal undo is tested;
// seam=a journal and an aside built by hand; no_claim=none beyond protects
test("--undo refuses a wrong name, a missing aside and another operation's journal", async (t) => {
  const cases = [
    [["--undo", "../etc", "--yes"], null, false, 2, "HC_USAGE"],
    [["--undo", "pre-restore-20261125T100000Z", "--yes"], null, false, 3, "HC_RESTORE_UNDO"],
    [["--undo", "pre-restore-20261125T100000Z", "--yes"], { op: "update", step: "candidate" }, true, 11, "HC_JOURNAL_UNFINISHED"],
    [["--undo", "pre-restore-20261125T100000Z", "--yes"], { op: "restore", step: "data", aside: "pre-restore-20261124T090000Z" }, true, 11, "HC_JOURNAL_UNFINISHED"],
  ];
  for (const [args, journal, withAside, exit, code] of cases) {
    const s = server(t);
    if (withAside) mkdirSync(path.join(s.installDir, "pre-restore-20261125T100000Z", "config"), { recursive: true });
    if (journal) recordStep(s.configDir, journal);
    const result = await s.restore(args);
    assert.equal(result.exit, exit, `${code}: ${s.lines.err}`);
    assert.match(s.lines.err, new RegExp(`error\\[${code}\\]: `), code);
    assert.ok(!s.calls.some((call) => call.args[0] === "compose"), `${code}: nothing stopped`);
    assert.equal(s.users().sessions, 2, `${code}: nobody signed out`);
    if (journal) assert.equal(readJournal(s.configDir).op, journal.op, `${code}: the journal stays`);
  }
});

// Value: protects=a restore that crashed while moving data (before the config step) is recovered by --undo, which
// the journal names, and the stack is stopped before a rollback puts data back; fails_when=--undo refuses the state
// a real crash leaves, or rollback swaps data under a running app; why_new=found in review; seam=a state built as a
// crash leaves it, a stand-in compose; no_claim=a real crash
test("--undo recovers a restore that crashed early, and a rollback stops the app first", async (t) => {
  const s = server(t);
  const aside = "pre-restore-20261125T100000Z";
  mkdirSync(path.join(s.appData, aside));
  spawnSync("mv", [path.join(s.appData, "uploads"), path.join(s.appData, aside, "uploads")]);
  recordStep(s.configDir, { op: "restore", step: "data", aside, install_dir: s.installDir });
  const result = await s.restore(["--undo", aside, "--yes"]);
  assert.equal(result.exit, 0, s.lines.err);
  assert.equal(readFileSync(path.join(s.appData, "uploads", "new.png"), "utf8"), "new picture");
  assert.equal(readJournal(s.configDir), null);

  const failing = server(t, { upFails: 1 });
  assert.equal((await failing.restore([archive(failing.base, { db: database(failing.base, "ops@example.com") }).file, "--yes"])).exit, 10, failing.lines.err);
  const steps = failing.calls.filter((call) => call.args[0] === "compose" || call.args.some((arg) => typeof arg === "string" && arg.includes("restore-out"))).map((call) =>
    call.args[0] === "compose" ? call.args.find((arg) => ["stop", "up"].includes(arg)) : call.args.some((arg) => typeof arg === "string" && arg.includes("rm -f \"$ASIDE/.restore-out\"")) ? "put-back" : "swap");
  const failedUp = steps.indexOf("up");
  assert.deepEqual(steps.slice(failedUp, failedUp + 3), ["up", "stop", "put-back"], `stopped before putting back: ${steps.join(" ")}`);
});

// Value: protects=the helpers use the volumes Compose really mounts (an override may rename them), the archive's CLI
// image is never pulled (the install keeps its own), and an app image named in install.conf is not held to VERSION's
// commit; fails_when=data goes into a volume the app never mounts, a restore fails on an unused CLI image, or an
// override makes every health wait fail; why_new=found in review; seam=stand-ins; no_claim=real Compose naming
test("restore uses the real volume names, never pulls the archive's CLI image, and allows an app image override", async (t) => {
  const custom = JSON.stringify({ services: {}, volumes: { app_data: { name: "custom_app" }, caddy_data: { name: "custom_caddy" } } });
  const s = server(t, { overrideJson: custom, currentJson: custom,
    missing: [image("cli", 1)], pullFails: true, probeCommit: "feedfacefeedface" });
  writeFileSync(path.join(s.configDir, "install.conf"), `INSTALL_DIR=${s.installDir}\nHUDDLECAFE_APP_IMAGE=huddlecafe-app:local\n`);
  const result = await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes"]);
  assert.equal(result.exit, 0, s.lines.err);
  assert.equal(s.users().email, "ops@example.com");
  assert.ok(s.calls.some((call) => call.args[0] === "run" && call.args.includes("custom_app:/app/data")), "the volume Compose names");
  assert.ok(!s.calls.some((call) => call.args.includes(image("cli", 1))), "the archive's CLI image is never looked at");
});

// Value: protects=this install's own override does not stay on top of an archive that has none (and comes back on
// undo), and the tar reader refuses a pax size that disagrees with its header; fails_when=a mixed config runs, undo
// loses the override, or the reader and tar see different entries; why_new=found in review; seam=stand-ins and a
// forged tar; no_claim=Compose merging
test("an override the archive lacks is set aside and comes back on undo; a forged pax size is refused", async (t) => {
  const s = server(t);
  writeFileSync(path.join(s.installDir, "docker-compose.override.yml"), "services: {} # this install's\n");
  assert.equal((await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--trust-archive-config"])).exit, 0, s.lines.err);
  assert.ok(!existsSync(path.join(s.installDir, "docker-compose.override.yml")), "not mixed with the archive's config");
  const [aside] = asides(s.installDir);
  assert.equal((await s.restore(["--undo", aside, "--yes"])).exit, 0, s.lines.err);
  assert.equal(readFileSync(path.join(s.installDir, "docker-compose.override.yml"), "utf8"), "services: {} # this install's\n");

  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-pax-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const record = "11 size=99\n";
  const forged = tar([{ name: "PaxHeader", type: "x", data: record }, { name: "a.txt", data: "hello" }]);
  // The pax header's own data size field must match its record for the reader to get that far.
  writeFileSync(path.join(dir, "pax.tar"), forged);
  assert.throws(() => listTar(path.join(dir, "pax.tar")), /sizes disagree/);
  // Found in review: two name headers for one entry (busybox and this reader would pick different ones).
  writeFileSync(path.join(dir, "two.tar"), tar([{ name: "PaxHeader", type: "x", data: "30 path=sites-enabled/ok.caddy\n" }, { name: "././@LongLink", type: "L", data: "evil\0" }, { name: "x", data: "y" }]));
  assert.throws(() => listTar(path.join(dir, "two.tar")), /two names/);
  // Found in the final review: busybox tar reads on past a lone zero block.
  const hidden = Buffer.concat([tar([{ name: "sites-enabled/ok.caddy", data: "ok" }]).subarray(0, 1024), Buffer.alloc(512), tar([{ name: "caddy/evil", data: "x" }])]);
  writeFileSync(path.join(dir, "hidden.tar"), hidden);
  assert.throws(() => listTar(path.join(dir, "hidden.tar")), /data after its end/);
  // Found in the final red team: busybox reads a file named "d/", or a directory with data, as a directory and its
  // data as more headers; such entries are refused, and the volumes only ever get a tar written from checked entries.
  const inner = tar([{ name: "hidden.txt", data: "x" }]).subarray(0, 1024);
  writeFileSync(path.join(dir, "slash.tar"), tar([{ name: "d/", data: inner }]));
  assert.throws(() => listTar(path.join(dir, "slash.tar")), /named like a directory/);
  const fat = Buffer.from(tar([{ name: "d", type: "5" }]));
  fat.write("00000002000\0", 124);
  let sum = 0;
  fat.write("        ", 148);
  for (let i = 0; i < 512; i++) sum += fat[i];
  fat.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  writeFileSync(path.join(dir, "fat.tar"), Buffer.concat([fat.subarray(0, 512), inner, Buffer.alloc(1024)]));
  assert.throws(() => listTar(path.join(dir, "fat.tar")), /directory that carries data/);
  const original = path.join(dir, "ok.tar");
  writeFileSync(original, tar([{ name: "uploads/", type: "5" }, { name: "uploads/a.png", data: "picture" }]));
  await writeCanonical(original, listTar(original), path.join(dir, "canonical.tar"));
  assert.deepEqual(listTar(path.join(dir, "canonical.tar")).map(({ name, type, size }) => [name, type, size]), [["uploads", "dir", 0], ["uploads/a.png", "file", 7]]);
});

// Value: protects=an archived custom LiveKit file and Caddy sites are shown and need consent before they are used
// (refused under --yes without --trust-archive-config, answered no by default on a terminal), then the LiveKit file is
// written to its LIVEKIT_CONFIG path and --undo puts the old one back; fails_when=archive-controlled settings that no
// release vouches for reach the running services unasked, or the custom file is not restored or not undone;
// why_new=found in review; seam=stand-in docker, a terminal prompter; no_claim=LiveKit reading the file
test("archived Caddy sites and a custom LiveKit file are shown and need consent, then restored", async (t) => {
  const s = server(t);
  const custom = path.join(s.installDir, "livekit.custom.yaml");
  writeFileSync(custom, "port: 7880\n");
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com"), sites: { "shop.caddy": "shop.example.com { file_server }\n" },
    extraConfig: { ".env.production": `APP_DOMAIN=office.example.com\nLIVEKIT_DOMAIN=livekit.office.example.com\nLIVEKIT_CONFIG=${custom}\n`, "livekit-config.yaml": "port: 7881\n" } });
  assert.equal((await s.restore([file, "--yes"])).exit, 3);
  assert.match(s.lines.err, new RegExp(`the archive holds Caddy sites \\(sites-enabled/shop\\.caddy\\) and LiveKit config for ${custom.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, which no release can vouch for`));
  untouched(s);
  assert.equal(readFileSync(custom, "utf8"), "port: 7880\n");

  const prompter = (phase) => createPrompter({ phase, isTTY: true, output: { write: () => {} }, read: async () => "" });
  assert.equal((await s.restore([file], { prompter })).exit, 2, "the default answer is no");
  for (const line of [/-port: 7880/, /\+port: 7881/, /sites-enabled\/shop\.caddy \(from the archive's caddy-sites\.tar\)/, /shop\.example\.com \{ file_server \}/]) assert.match(s.lines.err, line);
  untouched(s);

  assert.equal((await s.restore([file, "--yes", "--trust-archive-config"])).exit, 0, s.lines.err);
  assert.equal(readFileSync(custom, "utf8"), "port: 7881\n");
  assert.ok(existsSync(path.join(s.caddyData, "sites-enabled", "shop.caddy")));
  const [aside] = asides(s.installDir);
  assert.equal((await s.restore(["--undo", aside, "--yes"])).exit, 0, s.lines.err);
  assert.equal(readFileSync(custom, "utf8"), "port: 7880\n");
});

// Value: protects=the restored settings, resolved as they will run, must mount the volumes the data went into, or
// the restore is put back (exit 10); fails_when=the app starts on volumes the archive's settings chose after the
// check; why_new=found in review (restore --install's review: settings resolve differently once written);
// seam=a stand-in Compose whose answer changes with the settings on disk; no_claim=Compose interpolation itself
test("a restore whose settings mount other volumes once in place is put back", async (t) => {
  let s;
  const renamed = '{"services":{},"volumes":{"app_data":{"name":"other_app_data"}}}';
  s = server(t, { currentJson: () => (readFileSync(path.join(s.installDir, "VERSION"), "utf8").includes("tag=v0.2.0") ? renamed : null) });
  const result = await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes"]);
  assert.equal(result.exit, 10, s.lines.err);
  assert.match(s.lines.err, /the restored settings mount other_app_data and huddlecafe_caddy_data, not the volumes the data went into/);
  untouched(s);
});

// Value: protects=an update that committed but could not restart normally can be replaced by a restore (of its
// pre-update archive), which takes over its record, while an update stopped earlier still blocks a restore;
// fails_when=the documented way back is refused, or a restore runs over an update that had not committed;
// why_new=found in review (update); seam=a journal as the update leaves it; no_claim=none
test("a restore replaces an update that committed but did not restart, and no other unfinished update", async (t) => {
  const s = server(t);
  recordStep(s.configDir, { op: "update", step: "validate", from: "v0.2.1", to: "v0.2.2", install_dir: s.installDir });
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com") });
  assert.equal((await s.restore([file, "--yes"])).exit, 11);
  assert.match(s.lines.err, /an earlier update stopped at step validate/);
  mkdirSync(path.join(s.installDir, "pre-update-20261125T100000Z"));
  mkdirSync(path.join(s.appData, "backup-stage-update-20261125T100000Z"));
  writeFileSync(path.join(s.appData, "failed-20261124T100000Z.db"), "failed");
  writeFileSync(path.join(s.appData, "failed-20261124T100000Z.db-wal"), "its log");
  writeFileSync(path.join(s.appData, "huddlecafe.db.pre-0042"), "the update's pre-migration copy");
  recordStep(s.configDir, { op: "update", step: "commit", from: "v0.2.1", to: "v0.2.2", install_dir: s.installDir, aside: "pre-update-20261125T100000Z", stage: "backup-stage-update-20261125T100000Z" });
  assert.equal((await s.restore([file, "--yes"])).exit, 0, s.lines.err);
  assert.ok(!existsSync(path.join(s.installDir, "pre-update-20261125T100000Z")) && !existsSync(path.join(s.appData, "backup-stage-update-20261125T100000Z")), "the replaced update's leftovers go");
  assert.equal(readFileSync(path.join(s.appData, "failed-20261124T100000Z.db-wal"), "utf8"), "its log", "found in review: a failed database keeps its log files");
  const [aside] = asides(s.appData);
  assert.ok(!existsSync(path.join(s.appData, "huddlecafe.db.pre-0042")) && existsSync(path.join(s.appData, aside, "huddlecafe.db.pre-0042")), "found in review: its stale pre-migration copy goes aside");
  assert.match(s.lines.err, /The update to v0\.2\.2 had committed but did not restart; this restore replaces it/);
  assert.equal(readJournal(s.configDir), null);
  assert.equal(s.users().email, "ops@example.com");
});

// Value: protects=a restore over a committed update that fails and rolls back keeps that update's record, so
// `huddlecafe update` can still finish it; fails_when=the record is closed and the update's VERSION is lost;
// why_new=found in review (update); seam=a journal as the update leaves it, a failing start; no_claim=none
test("a failed restore over a committed update keeps the update's record", async (t) => {
  const s = server(t, { upFails: 1 });
  const written = readFileSync(path.join(s.installDir, "VERSION"), "utf8");
  const record = { op: "update", step: "commit", from: "v0.2.0", to: "v0.2.1", install_dir: s.installDir, version_text: written };
  recordStep(s.configDir, record);
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com") });
  assert.equal((await s.restore([file, "--yes"])).exit, 10, s.lines.err);
  const kept = readJournal(s.configDir);
  assert.deepEqual([kept.op, kept.step, kept.to, kept.version_text], ["update", "commit", "v0.2.1", written]);

  // Found in review: an update that never wrote its VERSION is finished by update first, never restored over.
  recordStep(s.configDir, { ...record, version_text: "tag=v0.2.9\n" });
  assert.equal((await s.restore([file, "--yes"])).exit, 11, s.lines.err);
  assert.match(s.lines.err, /the update to v0\.2\.1 stopped before it wrote VERSION; nothing was changed by this command\.\nFix: Run sudo huddlecafe update first/);
});

// Value: protects=a started container under a temporary Compose name stops a restore and restore --undo under the
// lock before they change anything; fails_when=either stops the app or swaps data and then meets the container at its
// start (the install left down); why_new=found in review (final round); seam=a stand-in docker listing;
// no_claim=Compose's naming
test("a started leftover stops a restore and an undo before anything changes", async (t) => {
  let listed = "aaa111 3f2a9c1b0d4e_huddlecafe-app-1 exited\n";
  const s = server(t, { leftovers: () => listed });
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com") });
  const refused = await s.restore([file, "--yes"]);
  assert.equal(refused.exit, 3, s.lines.err);
  assert.match(s.lines.err, /error\[HC_COMPOSE_LEFTOVER\]/);
  untouched(s);
  assert.ok(!s.calls.some((call) => call.args.includes("stop") || call.args.includes("up")), "the app was never stopped or started");

  listed = "";
  assert.equal((await s.restore([file, "--yes"])).exit, 0, s.lines.err);
  const [aside] = asides(s.appData);
  listed = "aaa111 3f2a9c1b0d4e_huddlecafe-app-1 exited\n";
  const calls = s.calls.length;
  const undone = await s.restore(["--undo", aside, "--yes"]);
  assert.equal(undone.exit, 3, s.lines.err);
  assert.equal(s.users().email, "ops@example.com", "the restored data stays in place");
  assert.ok(!s.calls.slice(calls).some((call) => call.args.includes("stop") || call.args.includes("up")), "the app was never stopped or started");
  assert.ok(!existsSync(path.join(s.installDir, "maintenance", "active")));
  assert.equal(readJournal(s.configDir), null);
});

// Value: protects=a restore never takes where releases come from (VERSION's origin=) from an archive: the install keeps
// its own, so an archive cannot send the next update's host command and images to another repository, and the
// archive's release files are checked against this install's own repository; fails_when=the archive's origin= line
// survives the restore, or its checksums come from another repository; why_new=found in review (10e); seam=the
// archive's VERSION and the fetch stand-in; no_claim=GitHub's hosting
test("a restore keeps the install's own release origin, whatever the archive's VERSION says", async (t) => {
  const elsewhere = "https://github.com/someone-else/huddlecafe";
  const origin = "https://github.com/example-owner/huddlecafe-rehearsal";
  for (const own of [undefined, origin]) {
    const s = server(t);
    if (own) writeFileSync(path.join(s.installDir, "VERSION"), `${version("v0.2.1", NEW, 2)}origin=${own}\n`);
    // Found in review: however the archive writes it (spaces around the key, repeated lines; the reader trims and
    // takes the last), no origin line of the archive's survives.
    const { file } = archive(s.base, { db: database(s.base, "ops@example.com"), extraConfig: { VERSION: `${version("v0.2.0", OLD, 1)}origin=${elsewhere}\n  origin = ${elsewhere}\n cli_image =${image("cli", 9)}\n` } });
    assert.equal((await s.restore([file, "--yes"])).exit, 0, s.lines.err);
    const written = readFileSync(path.join(s.installDir, "VERSION"), "utf8");
    assert.doesNotMatch(written, /someone-else/, "never the archive's origin");
    if (own) assert.match(written, /^origin=https:\/\/github\.com\/example-owner\/huddlecafe-rehearsal$/m, "the install's own");
    else assert.doesNotMatch(written, /^origin=/m, "none: the public repository");
    const from = own ?? "https://github.com/metadot/huddlecafe";
    assert.ok(s.fetched.length > 0 && s.fetched.every((url) => url.startsWith(`${from}/releases/`)), "the archive's files checked against this install's repository");
    assert.doesNotMatch(written, new RegExp(image("cli", 9).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "nor its CLI image");
  }

  // Found in review: VERSION's origin corrected while the restore waited for the lock: the archive was checked
  // against another repository, so nothing is changed.
  const corrected = server(t);
  writeFileSync(path.join(corrected.installDir, "VERSION"), `${version("v0.2.1", NEW, 2)}origin=${origin}\n`);
  const { file } = archive(corrected.base, { db: database(corrected.base, "ops@example.com") });
  const stale = await corrected.restore([file, "--yes"], { between: () => writeFileSync(path.join(corrected.installDir, "VERSION"), version("v0.2.1", NEW, 2)) });
  assert.equal(stale.exit, 3, corrected.lines.err);
  assert.match(corrected.lines.err, /error\[HC_UPDATE_STALE\]: the install's releases come from https:\/\/github\.com\/metadot\/huddlecafe now/);
  untouched(corrected);

  // Found in review: a downloaded release that names another repository (a copy, or one served after a move) does
  // not vouch for the archive's images.
  const copied = server(t, { servedOrigin: "https://github.com/someone-else/huddlecafe" });
  const { file: copiedFile } = archive(copied.base, { db: database(copied.base, "ops@example.com") });
  assert.equal((await copied.restore([copiedFile, "--yes"])).exit, 3, copied.lines.err);
  // Found in review: and none of its checksums clears any of the archive's files either.
  assert.match(copied.lines.err, /HC_RESTORE_UNTRUSTED_CONFIG\]: the archive's docker-compose\.production\.yml, Caddyfile, livekit\.production\.yaml, VERSION \(its images\) could not be checked/);

  // Found in review: under the CI harness the releases come from its local server but name the public repository,
  // as the install records it: they vouch for the archive (the real-Docker job's restore --yes).
  const ci = server(t, { servedOrigin: "https://github.com/metadot/huddlecafe" });
  writeFileSync(path.join(ci.configDir, "test-harness"), "RELEASE_ORIGIN=http://127.0.0.1:8099\n", { mode: 0o600 });
  const { file: ciFile } = archive(ci.base, { db: database(ci.base, "ops@example.com") });
  assert.equal((await ci.restore([ciFile, "--yes"])).exit, 0, ci.lines.err);
  assert.ok(ci.fetched.length > 0 && ci.fetched.every((url) => url.startsWith("http://127.0.0.1:8099/releases/")), "downloaded from the harness's server");

  // Found in review: a staged release of the archive's tag from another repository, its checksums consistent,
  // never supplies them; they come from this install's own repository.
  const foreign = server(t);
  const foreignJson = `${JSON.stringify({ tag: "v0.2.0", origin: "https://github.com/someone-else/huddlecafe", images: {} })}\n`;
  mkdirSync(path.join(foreign.configDir, "release"), { recursive: true });
  writeFileSync(path.join(foreign.configDir, "release", "release.json"), foreignJson);
  writeFileSync(path.join(foreign.configDir, "release", "SHA256SUMS"), `${sha(foreignJson)}  release.json\n`);
  const { file: foreignFile } = archive(foreign.base, { db: database(foreign.base, "ops@example.com") });
  assert.equal((await foreign.restore([foreignFile, "--yes"])).exit, 0, foreign.lines.err);
  assert.ok(foreign.fetched.includes("https://github.com/metadot/huddlecafe/releases/download/v0.2.0/SHA256SUMS"), "downloaded from this install's repository");

  // Found in review: a staged release whose release.json does not match its own SHA256SUMS never supplies them.
  const mixed = server(t);
  mkdirSync(path.join(mixed.configDir, "release"), { recursive: true });
  writeFileSync(path.join(mixed.configDir, "release", "release.json"), `${JSON.stringify({ tag: "v0.2.0", images: {} })}\n`);
  writeFileSync(path.join(mixed.configDir, "release", "SHA256SUMS"), `${"0".repeat(64)}  release.json\n`);
  const { file: mixedFile } = archive(mixed.base, { db: database(mixed.base, "ops@example.com") });
  assert.equal((await mixed.restore([mixedFile, "--yes"])).exit, 0, mixed.lines.err);
  assert.ok(mixed.fetched.some((url) => url.endsWith("/releases/download/v0.2.0/SHA256SUMS")), "downloaded instead");
});
