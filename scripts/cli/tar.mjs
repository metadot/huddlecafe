// Reading the archives `huddlecafe backup` writes, without trusting them
// (spec: restore). A tar is read header by header: only regular files and
// directories are accepted, every name must stay inside the archive (no
// absolute path, no "..", nothing but plain path segments), and links, devices
// and FIFOs are refused before anything is written. ustar, GNU long names and
// pax headers are understood, as busybox tar, GNU tar and bsdtar write them.
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import zlib from "node:zlib";
import { CliError } from "./codes.mjs";

const BLOCK = 512;

const text = (buf, start, length) => {
  const raw = buf.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
};

/** A size or number field: octal text, or GNU base-256 (high bit set). */
function number(buf, start, length) {
  if (buf[start] & 0x80) {
    let value = 0;
    for (let i = start + 1; i < start + length; i++) value = value * 256 + buf[i];
    return value;
  }
  const field = text(buf, start, length).trim();
  if (field === "") return 0;
  if (!/^[0-7]+$/.test(field)) throw new CliError("HC_RESTORE_ARCHIVE", "the archive has a damaged header.");
  return parseInt(field, 8);
}

function checksumOk(header) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
  return sum === number(header, 148, 8);
}

/** A name from the archive, as a safe relative path ("" for the root), or a refusal. */
export function safeName(raw) {
  let name = raw.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (name === "." || name === "") return "";
  if (name.startsWith("/") || name.includes("\0") || name.includes("\\")) throw new CliError("HC_RESTORE_ARCHIVE", "the archive names a file outside itself.");
  if (name.split("/").some((part) => part === ".." || part === "." || part === "")) throw new CliError("HC_RESTORE_ARCHIVE", "the archive names a file outside itself.");
  return name;
}

function paxRecords(buf) {
  const out = {};
  let at = 0;
  while (at < buf.length) {
    const space = buf.indexOf(0x20, at);
    if (space === -1) break;
    const length = Number(buf.subarray(at, space).toString());
    if (!Number.isInteger(length) || length <= 0) break;
    const record = buf.subarray(space + 1, at + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    at += length;
  }
  return out;
}

/**
 * The entries of an uncompressed tar file: [{ name, type: "file"|"dir", size, offset }].
 * `offset` is where the file's bytes start. Anything but a regular file or a
 * directory, a name outside the archive, or a truncated archive is refused.
 */
export function listTar(file) {
  const fd = fs.openSync(file, "r");
  const total = fs.fstatSync(fd).size;
  const entries = [];
  const header = Buffer.alloc(BLOCK);
  let at = 0;
  let longName = null;
  let pax = {};
  try {
    for (;;) {
      if (at + BLOCK > total) throw new CliError("HC_RESTORE_ARCHIVE", "the archive is cut short.");
      fs.readSync(fd, header, 0, BLOCK, at);
      if (header.every((byte) => byte === 0)) {
        // The end. Found in review: busybox tar skips a lone zero block and reads on, so
        // everything after the end must be zeros, or entries could hide past the check.
        const rest = Buffer.alloc(64 * 1024);
        for (let pos = at + BLOCK; pos < total; pos += rest.length) {
          const read = fs.readSync(fd, rest, 0, Math.min(rest.length, total - pos), pos);
          if (rest.subarray(0, read).some((byte) => byte !== 0)) throw new CliError("HC_RESTORE_ARCHIVE", "the archive holds data after its end.");
        }
        return entries;
      }
      if (!checksumOk(header)) throw new CliError("HC_RESTORE_ARCHIVE", "the archive has a damaged header.");
      const type = String.fromCharCode(header[156] || 0x30);
      const size = number(header, 124, 12);
      const dataAt = at + BLOCK;
      const next = dataAt + Math.ceil(size / BLOCK) * BLOCK;
      if (dataAt + size > total) throw new CliError("HC_RESTORE_ARCHIVE", "the archive is cut short.");
      const readData = () => {
        if (size > 1024 * 1024) throw new CliError("HC_RESTORE_ARCHIVE", "the archive has an oversized header.");
        const buf = Buffer.alloc(size);
        fs.readSync(fd, buf, 0, size, dataAt);
        return buf;
      };
      if ((type === "L" || type === "x") && (longName !== null || Object.keys(pax).length)) {
        // Found in review: tar dialects disagree on which of two name headers wins, so the
        // name checked here could differ from the one written. A backup never has two.
        throw new CliError("HC_RESTORE_ARCHIVE", "the archive gives one entry two names.");
      }
      if (type === "L") {
        longName = text(readData(), 0, size);
      } else if (type === "x") {
        pax = paxRecords(readData());
      } else if (type === "g") {
        // global pax header: nothing this reader needs
      } else if (type === "0" || type === "\0" || type === "7" || type === "5") {
        const prefix = text(header, 345, 155);
        const raw = pax.path ?? longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
        // Found in review: a file whose name ends in "/" or a directory with data is read
        // differently by busybox (a directory, its data taken as headers). Never in a backup.
        if (type !== "5" && raw.endsWith("/")) throw new CliError("HC_RESTORE_ARCHIVE", "the archive has a file named like a directory.");
        if (type === "5" && size !== 0) throw new CliError("HC_RESTORE_ARCHIVE", "the archive has a directory that carries data.");
        const name = safeName(raw);
        // Found in review: a reader that moves on by another size than tar does would check
        // other entries than tar unpacks.
        if (pax.size !== undefined && Number(pax.size) !== size) throw new CliError("HC_RESTORE_ARCHIVE", "the archive has a header whose sizes disagree.");
        const realSize = size;
        if (type === "5") {
          if (name) entries.push({ name, type: "dir", size: 0, offset: dataAt });
        } else {
          if (!name) throw new CliError("HC_RESTORE_ARCHIVE", "the archive has a file without a name.");
          entries.push({ name, type: "file", size: realSize, offset: dataAt });
        }
        longName = null;
        pax = {};
      } else {
        // 1 hard link, 2 symbolic link, 3/4 devices, 6 FIFO, anything unknown.
        throw new CliError("HC_RESTORE_ARCHIVE", "the archive holds a link, a device or another special file; a backup never does.");
      }
      at = next;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Copy one entry's bytes out of `tarFile` into `target` (mode 600). */
export async function extractEntry(tarFile, entry, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  if (entry.size === 0) {
    fs.writeFileSync(target, "", { mode: 0o600 });
    return;
  }
  await pipeline(fs.createReadStream(tarFile, { start: entry.offset, end: entry.offset + entry.size - 1 }), fs.createWriteStream(target, { mode: 0o600 }));
}

/** gunzip `archive` into `target`, refusing more than `limit` bytes (a gzip bomb, or no room). */
export async function gunzipLimited(archive, target, limit) {
  let written = 0;
  const counter = new Transform({
    transform(chunk, _encoding, done) {
      written += chunk.length;
      if (written > limit) done(new CliError("HC_RESTORE_TOO_LARGE", `the archive unpacks to more than ${Math.floor(limit / 1024 / 1024)} MB, more than this server has room for.`));
      else done(null, chunk);
    },
  });
  try {
    await pipeline(fs.createReadStream(archive), zlib.createGunzip(), counter, fs.createWriteStream(target, { mode: 0o600 }));
  } catch (error) {
    fs.rmSync(target, { force: true });
    if (error instanceof CliError) throw error;
    throw new CliError("HC_RESTORE_ARCHIVE", `the archive could not be unpacked (${error.code ?? "not a gzip file"}).`);
  }
  return written;
}

/** One ustar header for `name` (type "0" file or "5" directory); refuses a name ustar cannot hold. */
function ustarHeader(name, type, size) {
  const h = Buffer.alloc(BLOCK);
  const full = type === "5" ? `${name}/` : name;
  let base = full;
  let prefix = "";
  if (Buffer.byteLength(full) > 100) {
    const cut = full.lastIndexOf("/", full.length - 2);
    prefix = full.slice(0, cut);
    base = full.slice(cut + 1);
    if (cut <= 0 || Buffer.byteLength(prefix) > 155 || Buffer.byteLength(base) > 100) throw new CliError("HC_RESTORE_ARCHIVE", "the archive has a path too long to restore.");
  }
  h.write(base, 0, 100);
  h.write(type === "5" ? "0000755\0" : "0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  h.write(prefix, 345, 155);
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}

/**
 * A plain ustar copy of the checked `entries` of `source` (found in review: tar
 * dialects read odd archives differently, so busybox only ever reads a tar this
 * code wrote, holding exactly what was checked).
 */
export async function writeCanonical(source, entries, target) {
  const out = fs.createWriteStream(target, { mode: 0o600 });
  const write = (chunk) => new Promise((resolve, reject) => out.write(chunk, (error) => (error ? reject(error) : resolve())));
  try {
    for (const entry of entries) {
      await write(ustarHeader(entry.name, entry.type === "dir" ? "5" : "0", entry.type === "dir" ? 0 : entry.size));
      if (entry.type !== "file" || entry.size === 0) continue;
      for await (const chunk of fs.createReadStream(source, { start: entry.offset, end: entry.offset + entry.size - 1 })) await write(chunk);
      const pad = (BLOCK - (entry.size % BLOCK)) % BLOCK;
      if (pad) await write(Buffer.alloc(pad));
    }
    await write(Buffer.alloc(BLOCK * 2));
  } finally {
    await new Promise((resolve) => out.end(resolve));
  }
}
