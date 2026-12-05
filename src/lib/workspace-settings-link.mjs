import { createHmac, randomBytes } from "node:crypto";

export class SettingsLinkConfigError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** Shared by runtime and plain-Node production checks; never returns a secret to a client. */
export function readSettingsLinkConfig(env = process.env) {
  const label = env.WORKSPACE_SETTINGS_LINK_LABEL?.trim();
  const template = env.WORKSPACE_SETTINGS_LINK_URL?.trim();
  const secret = env.WORKSPACE_SETTINGS_LINK_SECRET;
  if (Boolean(label) !== Boolean(template) || (secret && !label)) throw new SettingsLinkConfigError("WORKSPACE_SETTINGS_LINK_PAIR");
  if (!label || !template) return null;
  if ([...label].length > 80) throw new SettingsLinkConfigError("WORKSPACE_SETTINGS_LINK_PAIR");
  if (secret && [...secret].length < 32) throw new SettingsLinkConfigError("WORKSPACE_SETTINGS_LINK_SECRET");
  try {
    if (template.split("{workspaceId}").length !== 2 || template.length > 2048) throw new Error();
    const marker = "WORKSPACE_ID_MARKER";
    const url = new URL(template.replace("{workspaceId}", marker));
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.origin.includes(marker)) throw new Error();
    if (!url.pathname.split("/").includes(marker) && ![...url.searchParams.values()].includes(marker)) throw new Error();
    return { label, template, secret: secret || null, origin: url.origin };
  } catch { throw new SettingsLinkConfigError("WORKSPACE_SETTINGS_LINK_URL"); }
}

/** Canonical v1 payload and signing bytes are pinned by a cross-language fixture. */
export function workspaceSettingsUrl(config, owner, now = Date.now(), nonce = randomBytes(16)) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(owner.workspaceId) || nonce.byteLength !== 16) throw new Error("INVALID_HANDOFF_INPUT");
  const url = new URL(config.template.replace("{workspaceId}", encodeURIComponent(owner.workspaceId)));
  if (url.origin !== config.origin) throw new Error("INVALID_HANDOFF_ORIGIN");
  if (config.secret) {
    const payload = Buffer.from(JSON.stringify({ w: owner.workspaceId, e: owner.email, exp: Math.floor(now / 1000) + 300, n: Buffer.from(nonce).toString("base64url") }), "utf8").toString("base64url");
    const signature = createHmac("sha256", Buffer.from(config.secret, "utf8")).update(`v1.${payload}`, "ascii").digest("base64url");
    url.searchParams.set("h", `v1.${payload}.${signature}`);
  }
  return url.toString();
}
