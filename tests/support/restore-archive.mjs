// Builders for huddlecafe backup archives, byte by byte (so broken ones can be
// built too), shared by the restore tests.
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const sha = (data) => createHash("sha256").update(data).digest("hex");
export const OLD = "1111111111111111111111111111111111111111";
export const NEW = "2222222222222222222222222222222222222222";
export const image = (name, n) => `ghcr.io/metadot/${name}@sha256:${String(n).repeat(64)}`;
export const version = (tag, commit, n) => `tag=${tag}\ncommit=${commit}\n${["app", "cli", "livekit", "caddy", "redis"].map((name) => `${name}_image=${image(name, n)}`).join("\n")}\n`;

/** A tar (ustar) of [{ name, data?, type? }]: type "0" file, "5" directory, "2" symlink, "3" device… */
export function tar(entries) {
  const parts = [];
  for (const { name, data = "", type = "0", linkname = "" } of entries) {
    const body = Buffer.from(data);
    const h = Buffer.alloc(512);
    h.write(name, 0, 100);
    h.write(type === "5" ? "0000755\0" : "0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(`${("0xL".includes(type) ? body.length : 0).toString(8).padStart(11, "0")}\0`, 124);
    h.write("00000000000\0", 136); h.write("        ", 148); h.write(type, 156); h.write(linkname, 157);
    h.write("ustar\0", 257); h.write("00", 263);
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    parts.push(h);
    if ("0xL".includes(type) && body.length) parts.push(body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

/** A database with a user, sessions, sign-in links (one used) and mail (one sign-in unsent). */
export function database(dir, email) {
  const file = path.join(dir, `${email}.db`);
  const db = new Database(file);
  db.exec(`CREATE TABLE users (id TEXT, email TEXT); CREATE TABLE sessions (id TEXT); CREATE TABLE magic_links (id TEXT, used INTEGER);
    CREATE TABLE mail_outbox (id TEXT, kind TEXT, sent_at INTEGER, given_up_at INTEGER)`);
  db.prepare("INSERT INTO users VALUES ('u1', ?)").run(email);
  db.exec(`INSERT INTO sessions VALUES ('s1'), ('s2'); INSERT INTO magic_links VALUES ('l1', 0), ('l2', 1);
    INSERT INTO mail_outbox VALUES ('m1', 'signin', NULL, NULL), ('m2', 'invite', NULL, NULL), ('m3', 'signin', 1, NULL)`);
  db.close();
  return readFileSync(file);
}

/** A huddlecafe backup archive: options change one part to build a broken one. */
export function archive(dir, { tag = "v0.2.0", commit = OLD, db, mutate = (parts) => parts, outerExtra = [], override = null, sites = {}, extraConfig = {} } = {}) {
  const data = { "huddlecafe.db": db, "uploads/old.png": "old picture", "vapid.json": '{"pair":"old"}' };
  const dataTar = tar(Object.entries(data).map(([name, body]) => ({ name, data: body })));
  const sitesTar = tar([{ name: "sites-enabled/", type: "5" }, ...Object.entries(sites).map(([name, body]) => ({ name: `sites-enabled/${name}`, data: body }))]);
  const config = {
    ".env.production": "APP_DOMAIN=office.example.com\nLIVEKIT_DOMAIN=livekit.office.example.com\n", VERSION: version(tag, commit, 1),
    "docker-compose.production.yml": "compose of the archive\n", Caddyfile: "caddy of the archive\n", "livekit.production.yaml": "livekit of the archive\n",
    "install.conf": "INSTALL_DIR=/srv/source\n", ...(override ? { "docker-compose.override.yml": override } : {}), ...extraConfig,
  };
  let parts = { "data.tar": dataTar, "caddy-sites.tar": sitesTar, ...Object.fromEntries(Object.entries(config).map(([name, body]) => [`config/${name}`, Buffer.from(body)])) };
  const manifest = {
    format: 1, created_at: "2026-11-20T03:30:00.000Z", timezone: "UTC",
    source: { app_domain: "office.example.com", project: "huddlecafe", install_dir: "/srv/source" }, version: { tag, commit },
    data: { files: Object.fromEntries(Object.entries(data).map(([name, body]) => [name, sha(body)])) },
    files: Object.fromEntries(Object.entries(parts).map(([name, body]) => [name, sha(body)])),
  };
  parts = mutate({ ...parts, "manifest.json": Buffer.from(JSON.stringify(manifest)) });
  const outer = tar([{ name: "./manifest.json", data: parts["manifest.json"] }, { name: "./config/", type: "5" },
    ...Object.entries(parts).filter(([name]) => name !== "manifest.json").map(([name, body]) => ({ name: `./${name}`, data: body })), ...outerExtra]);
  const file = path.join(dir, `huddlecafe-${Math.random().toString(36).slice(2)}.tar.gz`);
  writeFileSync(file, zlib.gzipSync(outer), { mode: 0o600 });
  return { file, config, parts };
}

