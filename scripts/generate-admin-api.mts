import { readFile, writeFile } from "node:fs/promises";
import { generateAdminApiContract } from "../src/lib/admin-api/wire";

const destination = new URL("../docs/admin-api.openapi.json", import.meta.url);
const expected = JSON.stringify(generateAdminApiContract(), null, 2) + "\n";
if (process.argv.includes("--check")) {
  if (await readFile(destination, "utf8") !== expected) throw new Error("Admin API contract is stale. Run pnpm exec tsx scripts/generate-admin-api.mts.");
} else await writeFile(destination, expected);
