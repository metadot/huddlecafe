// A file's SHA-256, read in chunks: a database or an archive can pass 2 GiB,
// which fs.readFileSync refuses. Shared by the CLI and scripts/snapshot.mjs.
import { createHash } from "node:crypto";
import fs from "node:fs";

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    fs.createReadStream(file).on("data", (chunk) => hash.update(chunk)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
  });
}
