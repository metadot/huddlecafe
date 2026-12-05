import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { readGuides } from "./support/guides.mjs";

const root = process.cwd();
const read = (file) => readFileSync(path.join(root, file), "utf8");
// The self-hosting guides read as one runbook: a section is found by its title in whichever guide holds it.
const runbook = readGuides(root);
const makefile = read("Makefile");
const deployScript = read("scripts/deploy.sh");

/** The lines of a Markdown section, from its heading to the next heading of the same or a higher level. */
function section(markdown, title) {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.replace(/^#+\s+/, "") === title && /^#+\s/.test(line));
  assert.ok(start !== -1, `a self-hosting guide has a "${title}" heading`);
  const level = lines[start].match(/^#+/)[0].length;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => {
    const hashes = line.match(/^(#+)\s/)?.[1];
    return hashes !== undefined && hashes.length <= level;
  });
  return end === -1 ? rest : rest.slice(0, end);
}

/** Every variable named in .env.production.example, set or commented out (`# NAME=value`). */
function exampleVariables() {
  const names = new Set();
  for (const line of read(".env.production.example").split("\n")) {
    const name = line.match(/^#?\s*([A-Z][A-Z0-9_]*)=/)?.[1];
    if (name) names.add(name);
  }
  return names;
}

/** Every variable the compose file interpolates: `${NAME}`, `${NAME:-x}`, `${NAME:?x}`, `$NAME`, never `$$`. */
function composeVariables() {
  const names = new Set();
  const text = read("docker-compose.production.yml").replace(/\$\$/g, "");
  for (const [, braced, bare] of text.matchAll(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*))/g)) {
    names.add(braced ?? bare);
  }
  return names;
}

const difference = (a, b) => [...a].filter((name) => !b.has(name)).sort();

// Value: protects=the one configuration table operators (and the README and CONTRIBUTING.md) are
// sent to; fails_when=a variable is added to .env.production.example or docker-compose.production.yml
// without a row, or a row outlives its variable; why_new=the table replaces scattered prose, and a
// table that silently misses a variable is worse than none; seam=both files parsed as text, the table
// read from the Markdown; no_claim=that each row's description is right, which only review can judge
test("the configuration reference lists exactly the variables the example env file and the compose file use", () => {
  const rows = section(runbook, "Configuration reference").filter((line) => /^\|\s*`/.test(line));
  const listed = new Set();
  for (const row of rows) {
    const cells = row.split("|").slice(1, -1).map((cell) => cell.trim());
    const name = cells[0].match(/^`([A-Z][A-Z0-9_]*)`$/)?.[1];
    assert.ok(name, `a row names one variable in backticks: ${row}`);
    assert.ok(!listed.has(name), `${name} has one row, not two`);
    listed.add(name);
    assert.equal(cells.length, 5, `${name}: variable, required, default, build or run time, effect`);
    assert.ok(cells.every(Boolean), `${name}: no empty cell`);
    assert.match(cells[3], /^(Build|Run) time\b/, `${name}: says whether it is read at build time or run time`);
  }

  const used = new Set([...exampleVariables(), ...composeVariables()]);
  const missing = difference(used, listed);
  const extra = difference(listed, used);
  assert.deepEqual({ missing, extra }, { missing: [], extra: [] },
    `the table must list every variable .env.production.example and docker-compose.production.yml use, and no other; missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"}`);
});

/** The variables the Makefile takes from Makefile.local: the `NAME ?=` lines right after its -include. */
function deployTargetVariables() {
  const after = makefile.slice(makefile.indexOf("-include Makefile.local"));
  const block = after.slice(0, after.indexOf("\n\n"));
  const names = [...block.matchAll(/^([A-Z_]+) \?=/gm)].map(([, name]) => name);
  assert.ok(names.length > 0, "the Makefile reads its deploy target after -include Makefile.local");
  return names;
}

/** The variables require_prod_target refuses to run without. */
function requiredDeployVariables() {
  const body = makefile.match(/define require_prod_target\n([\s\S]*?)\nendef/)?.[1];
  assert.ok(body, "the Makefile defines require_prod_target");
  const names = [...body.matchAll(/-z "\$\(([A-Z_]+)\)"/g)].map(([, name]) => name);
  assert.ok(names.length > 0, "require_prod_target checks at least one variable");
  return names;
}

// Value: protects=the public template `cp Makefile.local.example Makefile.local` starts from;
// fails_when=require_prod_target or the Makefile's deploy-target block gains a variable the template
// does not name, so a copied template can never satisfy the check; why_new=the template is new and
// the errors now send people to it; seam=Makefile and template read as text; no_claim=that the values
// a person fills in reach their server
test("Makefile.local.example names every variable the deploy targets read from Makefile.local", () => {
  const template = read("Makefile.local.example");
  const named = new Set([...template.matchAll(/^([A-Z_]+)\s*[:?]?=/gm)].map(([, name]) => name));
  const needed = new Set([...deployTargetVariables(), ...requiredDeployVariables()]);
  const missing = difference(needed, named);
  assert.deepEqual(missing, [], `Makefile.local.example must name ${missing.join(", ")}`);
  const prodDir = template.match(/^PROD_DIR\s*=\s*(\S+)/m)?.[1];
  assert.match(prodDir ?? "", /^\/(?!.*(^|\/)\.\.(\/|$))/, "the template's PROD_DIR is absolute, as deploy.sh requires");
});

// Value: protects=a copied but unedited template stops `make deploy` and every prod target with the
// fix, instead of ssh-ing to a placeholder host; fails_when=the template gains placeholder values
// that pass require_prod_target, or the error stops pointing at the template; why_new=DX12 sends
// people to `cp Makefile.local.example Makefile.local`; seam=the real Makefile run by make in a
// scratch directory; no_claim=what ssh does with a filled-in value
test("an unedited copy of Makefile.local.example stops the prod targets and says how to fix it", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-makefile-local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(path.join(root, "Makefile"), path.join(dir, "Makefile"));
  copyFileSync(path.join(root, "Makefile.local.example"), path.join(dir, "Makefile.local"));
  for (const target of ["deploy", "prod-status"]) {
    const result = spawnSync("make", ["--no-print-directory", target], { cwd: dir, encoding: "utf8" });
    assert.notEqual(result.status, 0, `make ${target} must refuse: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /error\[DEPLOY_TARGET_UNSET\]/);
    assert.match(result.stderr, /cp Makefile\.local\.example Makefile\.local/);
    assert.doesNotMatch(result.stdout + result.stderr, /\bssh\b|scripts\/deploy\.sh/, `make ${target} ran nothing`);
  }
});

test("deploy.sh refuses a missing target with the same fix", () => {
  const result = spawnSync("bash", [path.join(root, "scripts/deploy.sh")], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PROD_HOST: "", PROD_KEY: "" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /error\[DEPLOY_TARGET_UNSET\]/);
  assert.match(result.stderr, /cp Makefile\.local\.example Makefile\.local/);
});

// Value: protects=the runbook section deploy.sh and the Makefile send people to; fails_when=they go back to quoting a
// section by its title or number, which the docs restructure (10d) moved; why_new=10d; seam=both files read as text
// (tests/doc-references.test.mjs checks that each reference resolves); no_claim=that the section answers the error
test("deploy.sh and the Makefile send people to the deploy section by its exact place", () => {
  for (const [file, text] of [["scripts/deploy.sh", deployScript], ["Makefile", makefile]]) {
    assert.match(text, /docs\/MANUAL-INSTALL\.md#deploy-from-a-workstation/, file);
    assert.doesNotMatch(text, /" in PRODUCTION\.md|PRODUCTION\.md section \d/, `${file}: a section quoted by title or number`);
  }
});

// Value: protects=a hand install runs the same environment check make deploy runs; fails_when=deploy.sh
// changes the image or the isolation of the check and the runbook keeps the old command; why_new=the
// runbook now tells people to run the check themselves; seam=both read as text; no_claim=that docker
// runs it
test("the runbook's environment check is the one deploy.sh runs", () => {
  const nodeImage = deployScript.match(/^NODE_IMAGE="([^"]+)"/m)?.[1];
  assert.ok(nodeImage, "deploy.sh names the image the check runs on");
  const startSection = section(runbook, "Start").join("\n");
  assert.ok(deployScript.includes("config --format json | docker run --rm -i --network none"));
  assert.match(startSection,
    new RegExp(String.raw`config --format json \\\n  \| docker run --rm -i --network none -v "\$PWD:\$PWD:ro" ${nodeImage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} node "\$PWD/scripts/check-production-env\.mjs" \\\n    --raw-env "\$PWD/\.env\.production"`));
  // Found in review: deploy.sh passes --raw-env, so both documented commands must too, or a hand
  // upgrade never sees the leftover NEXT_PUBLIC_* lines.
  assert.ok(deployScript.includes("check-production-env.mjs --raw-env $PROD_DIR/.env.production"));
  assert.equal(runbook.match(/check-production-env\.mjs" \\\n    --raw-env "\$PWD\/\.env\.production"/g)?.length, 2, "the start and upgrade commands both pass --raw-env");
  // Found in review of 0.2.0: the upgrade command runs on the same pinned image as the start command.
  assert.equal(runbook.split(`-v "$PWD:$PWD:ro" ${nodeImage} node "$PWD/scripts/check-production-env.mjs"`).length - 1, 2, "both commands run on deploy.sh's NODE_IMAGE");
  assert.match(startSection, /COMMIT=\$\(git rev-parse HEAD\) docker compose --env-file \.env\.production -f docker-compose\.production\.yml up -d --wait\n/);
});

// Value: protects=a checkout whose Makefile.local names a host and key but no PROD_DIR is refused,
// instead of deploying a second, empty stack into a default directory on the server; fails_when=
// PROD_DIR keeps a default in the Makefile or deploy.sh; why_new=the default directory name changed
// with the product name, and an old Makefile.local that relied on the old default would have
// deployed beside the running stack; seam=the real Makefile run by make in a scratch directory;
// no_claim=what ssh does with a filled-in value
test("the prod targets and deploy.sh refuse a missing PROD_DIR instead of guessing one", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-makefile-dir-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(path.join(root, "Makefile"), path.join(dir, "Makefile"));
  writeFileSync(path.join(dir, "Makefile.local"), "PROD_HOST = root@203.0.113.7\nPROD_KEY = /nonexistent/key\n");
  for (const target of ["deploy", "prod-status"]) {
    const result = spawnSync("make", ["--no-print-directory", target], { cwd: dir, encoding: "utf8" });
    assert.notEqual(result.status, 0, `make ${target} must refuse: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /error\[DEPLOY_TARGET_UNSET\][^\n]*PROD_DIR/);
    assert.doesNotMatch(result.stdout + result.stderr, /\bssh\b|scripts\/deploy\.sh/, `make ${target} ran nothing`);
  }
  const direct = spawnSync("bash", [path.join(root, "scripts/deploy.sh")], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PROD_HOST: "root@203.0.113.7", PROD_KEY: "/nonexistent/key", PROD_DIR: "" },
  });
  assert.equal(direct.status, 1, direct.stdout + direct.stderr);
  assert.match(direct.stderr, /error\[DEPLOY_TARGET_UNSET\][^\n]*PROD_DIR/);
});

/** The bash blocks of a runbook section (or of the whole runbook), each as one string; a list item's block is indented. */
function bashBlocks(title) {
  const text = title === undefined ? runbook : section(runbook, title).join("\n");
  return [...text.matchAll(/^[ \t]*```bash\n([\s\S]*?)^[ \t]*```$/gm)].map(([, block]) => block);
}

/** The single-quoted `sh -c '…'` script in a block that contains `marker`, ready to run on this machine. */
function containerScript(blocks, marker, dataDir) {
  const scripts = blocks.flatMap((block) => [...block.matchAll(/sh -c '([^']*)'/g)].map(([, script]) => script));
  const script = scripts.find((candidate) => candidate.includes(marker));
  assert.ok(script, `a restore command runs a script containing ${marker}`);
  return script.replaceAll("/app/data", dataDir);
}

/** A SQLite file shaped enough like the app's: a users table with one row. */
function sqliteFile(file, email) {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL)");
  db.prepare("INSERT INTO users (email) VALUES (?)").run(email);
  db.close();
}

const usersIn = (file) => {
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare("SELECT email FROM users").all().map(({ email }) => email);
  } finally {
    db.close();
  }
};

/** Every file under dir, with a hash of its bytes, so "untouched" means byte for byte. */
function snapshot(dir) {
  const files = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      files[path.relative(dir, file)] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  }
  return files;
}

// Value: protects=a restore never destroys the live database and uploads before the archive has been
// read in full and its database checked; fails_when=the restore removes or replaces the current files
// before the archive is extracted and backup.db passes integrity_check, or stops keeping them aside, or
// the undo command stops putting them back; why_new=found in review, the restore deleted the database
// and uploads and then extracted, so a truncated archive left nothing; seam=the runbook's own restore
// and undo scripts run by sh on a scratch data directory, with the repository's better-sqlite3 in place
// of the image's; no_claim=Docker, busybox, or the stop and start around the scripts
test("the runbook's restore leaves the current data untouched unless the archive is whole and its database sound", (t) => {
  const work = mkdtempSync(path.join(tmpdir(), "huddlecafe-restore-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const data = path.join(work, "data");
  const blocks = bashBlocks("Restore");
  const restore = containerScript(blocks, "tar -x", data);
  const env = { ...process.env, NODE_PATH: path.join(root, "node_modules") };
  const run = (script, input) => spawnSync("sh", ["-c", script], { cwd: work, input, env, encoding: "utf8" });

  mkdirSync(path.join(data, "uploads"), { recursive: true });
  sqliteFile(path.join(data, "huddlecafe.db"), "current@example.com");
  writeFileSync(path.join(data, "uploads", "current.png"), "current image");
  writeFileSync(path.join(data, "vapid.json"), "{\"current\":true}");
  const before = snapshot(data);

  const archived = path.join(work, "archived");
  mkdirSync(path.join(archived, "uploads"), { recursive: true });
  sqliteFile(path.join(archived, "backup.db"), "archived@example.com");
  writeFileSync(path.join(archived, "uploads", "archived.png"), "archived image ".repeat(4096));
  writeFileSync(path.join(archived, "vapid.json"), "{\"archived\":true}");
  const pack = (name, files) => {
    const result = spawnSync("tar", ["-czf", path.join(work, name), ...files], { cwd: archived, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(path.join(work, name));
  };
  const whole = pack("whole.tar.gz", ["backup.db", "uploads", "vapid.json"]);

  const truncated = run(restore, whole.subarray(0, Math.floor(whole.length / 2)));
  assert.notEqual(truncated.status, 0, "a truncated archive must fail the restore");
  assert.deepEqual(snapshot(data), before, "a truncated archive leaves the current files as they were");
  assert.deepEqual(readdirSync(data).sort(), ["huddlecafe.db", "uploads", "vapid.json"], "and nothing beside them");

  writeFileSync(path.join(archived, "backup.db"), Buffer.alloc(8192, 7));
  const damaged = run(restore, pack("damaged.tar.gz", ["backup.db", "uploads", "vapid.json"]));
  assert.notEqual(damaged.status, 0, "a backup.db that is not a sound database must fail the restore");
  assert.deepEqual(snapshot(data), before, "a damaged backup.db leaves the current files as they were");
  assert.deepEqual(readdirSync(data).sort(), ["huddlecafe.db", "uploads", "vapid.json"], "and nothing beside them");

  const restored = run(restore, whole);
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  const aside = readdirSync(data).filter((name) => /^pre-restore-/.test(name));
  assert.equal(aside.length, 1, `the current files are kept aside in one pre-restore directory: ${readdirSync(data).join(", ")}`);
  assert.deepEqual(readdirSync(data).sort(), ["huddlecafe.db", aside[0], "uploads", "vapid.json"].sort(), "no staging directory is left");
  assert.ok(restored.stdout.includes(aside[0]), "the restore names the directory it kept the current files in");
  assert.deepEqual(snapshot(path.join(data, aside[0])), before, "it kept every current file");
  assert.deepEqual(usersIn(path.join(data, "huddlecafe.db")), ["archived@example.com"]);
  assert.deepEqual(readdirSync(path.join(data, "uploads")), ["archived.png"]);
  assert.equal(readFileSync(path.join(data, "vapid.json"), "utf8"), "{\"archived\":true}");

  const undo = containerScript(blocks, "mv pre-restore-", data).replaceAll("pre-restore-<time>", aside[0]);
  const undone = run(undo, "");
  assert.equal(undone.status, 0, undone.stdout + undone.stderr);
  assert.deepEqual(snapshot(data), before, "the undo puts the previous files back as they were");
});

// Value: protects=an operator restoring an archive without vapid.json is told what the script really
// does with the push keys; fails_when=the script stops keeping the current vapid.json when the archive
// has none, or the prose says again that such an archive ends every subscription; why_new=found in
// review, the prose said every subscription ends while the script keeps the current pair; seam=the
// runbook's restore script run by sh on a scratch data directory, and the section's prose read as
// text; no_claim=what browsers do with a changed pair
test("a restore from an archive without vapid.json keeps the current pair, and the runbook says so", (t) => {
  const work = mkdtempSync(path.join(tmpdir(), "huddlecafe-restore-vapid-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const data = path.join(work, "data");
  const archived = path.join(work, "archived");
  mkdirSync(data, { recursive: true });
  mkdirSync(archived, { recursive: true });
  sqliteFile(path.join(data, "huddlecafe.db"), "current@example.com");
  writeFileSync(path.join(data, "vapid.json"), "{\"current\":true}");
  sqliteFile(path.join(archived, "backup.db"), "archived@example.com");
  const archive = spawnSync("tar", ["-czf", "-", "backup.db"], { cwd: archived });
  assert.equal(archive.status, 0, String(archive.stderr));

  const restore = containerScript(bashBlocks("Restore"), "tar -x", data);
  const env = { ...process.env, NODE_PATH: path.join(root, "node_modules") };
  const restored = spawnSync("sh", ["-c", restore], { cwd: work, input: archive.stdout, env, encoding: "utf8" });
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  assert.equal(readFileSync(path.join(data, "vapid.json"), "utf8"), "{\"current\":true}", "the current pair stays in place");

  const text = section(runbook, "Restore").join("\n").replace(/\s+/g, " ");
  assert.doesNotMatch(text, /without `vapid\.json` restores fine but ends every notification subscription/);
  assert.match(text, /keeps the current `vapid\.json` when the archive has none/);
  assert.match(text, /`VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`/, "an install that sets the keys itself is named");
});

// Value: protects=someone deploying with make deploy can create the server's .env.production, which
// deploy.sh's first step requires, from where they actually have the template; fails_when=section 8
// stops giving the workstation-side copy and chmod, or stops naming what that first step needs on the
// server (an SSH login without a prompt, Docker with Compose, rsync); why_new=found in review, section
// 8 said to copy .env.production.example on a server that has no checkout to copy it from; also found
// in review, a PROD_HOST that is not root (section 8 allows a docker-group user) could not create
// PROD_DIR under /opt with a plain mkdir, so the directory is made as root and handed to that user,
// who then owns .env.production; seam=the section's bash blocks and prose, and deploy.sh's step 1
// command, read as text; no_claim=that scp reaches the server or that the login has sudo
test("section 8 sets up the server the way deploy.sh's first step expects, from the workstation", () => {
  const firstStep = deployScript.match(/^step "Checking \$PROD_DIR\/\.env\.production exists on the server"\n[\s\S]*?^step_done$/m)?.[0];
  assert.ok(firstStep, "deploy.sh has its first step");
  for (const needed of ["test -f $PROD_DIR/.env.production", "docker --version", "$COMPOSE version", "BatchMode=yes"]) {
    assert.ok((firstStep + deployScript).includes(needed), `deploy.sh's first step checks ${needed}`);
  }

  const text = section(runbook, "Deploy from a workstation").join("\n");
  const commands = bashBlocks("Deploy from a workstation").join("\n");
  assert.match(commands, /^\s*scp -i <PROD_KEY> \.env\.production\.example <PROD_HOST>:<PROD_DIR>\/\.env\.production$/m,
    "the env template is copied from the workstation's checkout");
  assert.match(commands, /^\s*ssh -t -i <admin key> <admin user>@<server> sudo install -d -o <deploy user> -m 750 <PROD_DIR>$/m,
    "the directory is created first, as root, with a key and a full destination like every other command (found in review)");
  assert.doesNotMatch(commands, /<PROD_HOST>[^\n]*mkdir/, "the deploy user, who may not be root, does not create the directory");
  assert.doesNotMatch(commands, /sudo[^\n]*\.env\.production/, ".env.production is written as the deploy user, so that user owns it");
  assert.match(text, /`<deploy user>` is the user in\s+`PROD_HOST`/, "the placeholder is tied to PROD_HOST");
  assert.match(commands, /^\s*ssh -i <PROD_KEY> <PROD_HOST> chmod 600 <PROD_DIR>\/\.env\.production$/m);
  assert.doesNotMatch(text, /copy `\.env\.production\.example` there/, "no step copies the template on the server");
  assert.match(text, /\[Prepare the server\]\(INSTALL\.md#prepare-the-server\)/, "the server is prepared with Docker and Compose");
  assert.match(text, /`rsync`/, "rsync is named, since the deploy copies with it");
  assert.match(text, /host key/, "the host key is confirmed before the batch-mode deploy");
  assert.match(text, /\[Configure\]\(#configure\)/, "the values are filled in as Configure says");
});

const PRODUCTION_COMPOSE = "docker compose --env-file .env.production -f docker-compose.production.yml";

// Value: protects=every Compose command an operator copies from the runbook acts on the production
// stack and its .env.production; fails_when=a command in a bash block or an inline code span drops
// the env file or the production compose file, the rebuild is shown as the `up -d --wait --build`
// shorthand again, or step 5 stops printing it in full; why_new=found in review, step 5 said only
// `up -d --wait --build`, and two inline commands named no files; seam=the runbook's bash blocks and
// inline code read as text (output blocks are not commands); no_claim=that the commands succeed.
// `docker compose version` is exempt: it checks Compose is installed and touches no stack.
test("every docker compose command in the runbook names the production env and compose files", () => {
  const blockLines = bashBlocks().flatMap((block) => block.split("\n"));
  const prose = runbook.replace(/^[ \t]*```[^\n]*\n[\s\S]*?^[ \t]*```$/gm, "");
  const inline = [...prose.matchAll(/`([^`\n]+)`/g)].map(([, code]) => code);
  const commands = [...blockLines, ...inline].filter((text) => text.includes("docker compose"));
  assert.ok(commands.length >= 20, `the runbook's Compose commands are found (${commands.length})`);
  const bare = commands.filter((text) =>
    // `-p huddlecafe` first is allowed: an installer install's project, whatever its directory (found in review, 10d).
    text.split("docker compose").slice(1).map((after) => after.replace(/^ -p huddlecafe(?= )/, ""))
      .some((after) => !after.startsWith(PRODUCTION_COMPOSE.slice("docker compose".length)) && !/^ version\b/.test(after)));
  assert.deepEqual(bare, [], `these name no production env and compose file:\n${bare.join("\n")}`);

  assert.deepEqual(inline.filter((code) => /^up -d --wait --build$/.test(code)), [], "the rebuild is printed in full, not as a shorthand");
  const verify = section(runbook, "Verify before inviting users").join("\n");
  assert.ok(verify.includes(`COMMIT=\${COMMIT:-$(cat REVISION 2>/dev/null || git rev-parse HEAD)} ${PRODUCTION_COMPOSE} up -d --wait --build`),
    "step 5 prints the full rebuild command: a COMMIT set first wins, then a make deploy install's REVISION (found in review)");
});

// Value: protects=a backup archive whose database and uploads match, kept where a deploy cannot delete
// it, and a scheduled backup that reports its own failure; fails_when=the backup copies while the app
// runs, copies anyway when the app would not stop, leaves the app stopped, drops uploads/ or vapid.json,
// misses rows still in the WAL, leaves backup.db on the volume, writes archives into the install
// directory (which make deploy's rsync --delete empties), lets other server users read the archives or
// their directory, or exits 0 after a failed copy;
// why_new=found in review, the database and uploads/ were copied in two steps while the app ran, so
// a picture replaced or deleted between them was missing from the archive; then, the block's last
// command started the app and so hid a failed copy from cron; and the archives, which hold live session
// tokens and the push keys, were readable by every user on the server under umask 022; seam=the runbook's whole backup block
// run by sh with `docker` stubbed to run the container script locally; no_claim=how long the app is down
test("the runbook's backup stops the app, archives a matching database and uploads outside the install, and reports failure", (t) => {
  const work = mkdtempSync(path.join(tmpdir(), "huddlecafe-backup-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const install = path.join(work, "install");
  const backups = path.join(work, "backups");
  const data = path.join(work, "data");
  mkdirSync(install);
  mkdirSync(path.join(data, "uploads", "avatars"), { recursive: true });
  sqliteFile(path.join(data, "huddlecafe.db"), "first@example.com");
  const live = new Database(path.join(data, "huddlecafe.db"));
  t.after(() => live.close());
  live.prepare("INSERT INTO users (email) VALUES (?)").run("in-the-wal@example.com");
  writeFileSync(path.join(data, "uploads", "chat.png"), "chat image");
  writeFileSync(path.join(data, "uploads", "avatars", "1.abc"), "avatar");
  writeFileSync(path.join(data, "vapid.json"), "{\"pair\":true}");
  const before = readdirSync(data).sort();

  const blocks = bashBlocks("Back up");
  assert.equal(blocks.length, 1, "the backup is one block, to save as one script");
  assert.match(blocks[0], /^cd \/opt\/huddlecafe \|\| exit 1$/m);
  assert.match(blocks[0], /^backups=\$\{BACKUP_DIR:-\/var\/backups\/huddlecafe\}$/m, "archives go outside the install directory by default");
  // `docker` runs the container script on this machine and logs what the block asked of the stack.
  // A lax umask, as on a stock server, so the script has to protect what it writes itself.
  const stub = `umask 022
docker() {
    for arg; do last=$arg; done
    case " $* " in
      *" run --rm "*) echo run >> "${work}/calls"; sh -c "$last" ;;
      *" stop app "*) echo stop >> "${work}/calls"; [ -z "$STOP_FAILS" ] ;;
      *" start app "*) echo start >> "${work}/calls" ;;
      *) echo "unexpected: $*" >> "${work}/calls"; return 99 ;;
    esac
  }
`;
  const script = stub + blocks[0].replaceAll("/app/data", data).replace(/^cd \/opt\/huddlecafe \|\| exit 1$/m, `cd "${install}" || exit 1`);
  const env = { ...process.env, NODE_PATH: path.join(root, "node_modules"), BACKUP_DIR: backups };
  const run = (extra = {}) => {
    rmSync(path.join(work, "calls"), { force: true });
    const result = spawnSync("sh", ["-c", script], { cwd: work, env: { ...env, ...extra }, encoding: "utf8" });
    return { ...result, calls: readFileSync(path.join(work, "calls"), "utf8").trim().split("\n") };
  };
  const archives = () => readdirSync(backups).filter((name) => /^huddlecafe-\d{8}-\d{6}\.tar\.gz$/.test(name));

  mkdirSync(backups, { mode: 0o755 });
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(statSync(backups).mode & 0o777, 0o700, "an existing backup directory is closed to other users");
  assert.equal(statSync(path.join(backups, archives()[0])).mode & 0o077, 0, "the archive, which holds live session tokens, is readable by its owner only");
  assert.deepEqual(ok.calls, ["stop", "run", "start"], "the app stops, one container copies everything, the app starts");
  assert.deepEqual(readdirSync(install), [], "nothing is written into the install directory");
  assert.deepEqual(readdirSync(data).sort(), before, "backup.db does not stay on the volume");
  assert.equal(archives().length, 1);
  const out = path.join(work, "out");
  mkdirSync(out);
  const unpacked = spawnSync("tar", ["-xzf", path.join(backups, archives()[0]), "-C", out]);
  assert.equal(unpacked.status, 0, String(unpacked.stderr));
  assert.deepEqual(usersIn(path.join(out, "backup.db")), ["first@example.com", "in-the-wal@example.com"], "rows still in the WAL are in the copy");
  assert.equal(readFileSync(path.join(out, "uploads", "chat.png"), "utf8"), "chat image");
  assert.equal(readFileSync(path.join(out, "uploads", "avatars", "1.abc"), "utf8"), "avatar", "profile pictures are archived too");
  assert.equal(readFileSync(path.join(out, "vapid.json"), "utf8"), "{\"pair\":true}");
  rmSync(path.join(backups, archives()[0]));

  const stuck = run({ STOP_FAILS: "1" });
  assert.notEqual(stuck.status, 0, "an app that will not stop fails the backup");
  assert.deepEqual(stuck.calls, ["stop"], "and nothing is copied while it runs");
  assert.deepEqual(archives(), []);

  rmSync(path.join(data, "huddlecafe.db"));
  const failed = run();
  assert.notEqual(failed.status, 0, "a failed copy fails the script, so cron or the timer reports it");
  assert.deepEqual(failed.calls, ["stop", "run", "start"], "and the app still starts again");
  assert.deepEqual(archives(), [], "the partial archive is removed");

  const text = section(runbook, "Back up").join("\n").replace(/\s+/g, " ");
  assert.doesNotMatch(text, /while people use it/, "the runbook no longer says the backup runs with the app up");
  assert.match(text, /`make deploy` empties/, "the runbook says why archives stay out of the install directory");
});

// Value: protects=an operator whose deploy failed is told what is running and how to get back;
// fails_when=section 8 says again that the previous version keeps running after any failed step, or
// stops sending a failed health check to make prod-status and the rollback steps; why_new=found in
// review, once up -d --wait has replaced the containers a failed health check leaves the new version
// running or restarting, and deploy.sh does not roll back; seam=section 8's prose and deploy.sh's
// order of steps, read as text; no_claim=that the rollback steps succeed
test("section 8 says which deploy failures leave the previous version running and what to do after the others", () => {
  const upAt = deployScript.indexOf("up -d --wait");
  const revisionAt = deployScript.indexOf("> REVISION");
  assert.ok(upAt !== -1 && revisionAt > upAt, "deploy.sh replaces the containers before it writes REVISION");
  assert.doesNotMatch(deployScript, /compose[^\n]*(down|rollback)/i, "deploy.sh does not roll back on its own");

  const text = section(runbook, "Deploy from a workstation").join("\n").replace(/\s+/g, " ");
  assert.doesNotMatch(text, /If any step fails, the previous version keeps running/);
  assert.match(text, /If the copy, the environment check or the build fails, the previous version keeps running/);
  assert.match(text, /no longer the previous version/);
  assert.match(text, /`make prod-status`/);
  assert.match(text, /\[Roll back an upgrade\]\(RECOVERY\.md#roll-back-an-upgrade\)/);
});
