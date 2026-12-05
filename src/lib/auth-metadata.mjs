/** Optional public metadata. No dependencies: production startup uses this parser too. */
export function parseAuthMetadata(env) {
  const warnings = [];
  const terms = env.TERMS_URL ?? "";
  const privacy = env.PRIVACY_URL ?? "";
  let legal = null;
  if (terms || privacy) {
    const https = (raw) => {
      if (!/^https:\/\//i.test(raw.trim()) || /[\p{Cc}\p{Cf}\s]/u.test(raw.trim()) || /[\r\n\t]/u.test(raw)) return null;
      try {
        const url = new URL(raw.trim());
        return url.protocol === "https:" && url.hostname && !url.username && !url.password ? url.href : null;
      } catch { return null; }
    };
    const a = https(terms), b = https(privacy);
    if (a && b) legal = { terms: a, privacy: b };
    else warnings.push({ code: "LEGAL_METADATA_INVALID", variables: ["TERMS_URL", "PRIVACY_URL"], rule: "Set both to absolute HTTPS URLs without credentials or controls, or unset both.", docs: "docs/OPERATIONS.md#public-legal-and-contact-metadata" });
  }
  const raw = env.ABUSE_CONTACT ?? "";
  let contact = null;
  if (raw) {
    const cleaned = raw.replace(/[\r\n\t]/g, " ").replace(/\s+/gu, " ").trim();
    if (cleaned && Array.from(cleaned).length <= 280 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(cleaned)
      && !/(?![\u200c\u200d])\p{Cf}/u.test(cleaned) && /[\p{L}\p{N}\p{S}\p{P}]/u.test(cleaned)) contact = cleaned;
    else warnings.push({ code: "CONTACT_METADATA_INVALID", variables: ["ABUSE_CONTACT"], rule: "Set plain contact text of at most 280 Unicode characters, without controls, or unset it.", docs: "docs/OPERATIONS.md#public-legal-and-contact-metadata" });
  }
  return { legal, contact, warnings };
}

const cacheKey = Symbol.for("huddlecafe.auth-metadata");
const state = globalThis[cacheKey] ??= { previous: undefined, cached: undefined };
/** Runtime adapter. Warn once per effective configuration; never log its values. */
export function readAuthMetadata(env = process.env, warn = console.warn) {
  const key = JSON.stringify([env.TERMS_URL, env.PRIVACY_URL, env.ABUSE_CONTACT]);
  if (key !== state.previous) {
    state.cached = parseAuthMetadata(env);
    state.previous = key;
    for (const warning of state.cached.warnings) warn(JSON.stringify({ service: "auth_metadata", ...warning }));
  }
  return state.cached;
}
