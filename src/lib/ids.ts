import { randomBytes } from "node:crypto";

const WORKSPACE_ID_HEX_DIGITS = 8;

/**
 * A hex-style workspace key, e.g. `0xF56B3A21`. The `0x` prefix and uppercase
 * hexadecimal body give workspace URLs a systems/hacker flavour while staying
 * URL-safe. 8 hex digits (32 bits) keeps keys short and readable.
 */
export function generateWorkspaceId(hexDigits = WORKSPACE_ID_HEX_DIGITS): string {
  const bytes = Math.ceil(hexDigits / 2);
  const hex = randomBytes(bytes).toString("hex").slice(0, hexDigits);
  return `0x${hex.toUpperCase()}`;
}
