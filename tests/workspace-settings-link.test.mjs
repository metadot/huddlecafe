import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

const secret = "0123456789abcdef0123456789abcdef";
const settings = { WORKSPACE_SETTINGS_LINK_LABEL: "Manage workspace", WORKSPACE_SETTINGS_LINK_URL: "https://example.com/settings/{workspaceId}?keep=yes&h=stale", WORKSPACE_SETTINGS_LINK_SECRET: secret };

// Value: protects=owner handoffs have one interoperable signing representation, safe substitution and fresh expiry;
// fails_when=version/payload bytes differ, URL data changes the destination or stale h survives;
// why_new=new external settings protocol; seam=fixed fictional clock/nonce; no_claim=the future consumer's signature/nonce redemption.
test("settings handoff matches the canonical cross-language vector and preserves safe URL fields", async () => {
  const { readSettingsLinkConfig, workspaceSettingsUrl } = await import("../src/lib/workspace-settings-link.mjs");
  const config = readSettingsLinkConfig(settings);
  const url = new URL(workspaceSettingsUrl(config, { workspaceId: "workspace-fixture", email: "owner@example.com" }, 1_800_000_000_000, Buffer.from("000102030405060708090a0b0c0d0e0f", "hex")));
  assert.equal(url.origin, "https://example.com"); assert.equal(url.pathname, "/settings/workspace-fixture"); assert.equal(url.searchParams.get("keep"), "yes"); assert.equal(url.searchParams.getAll("h").length, 1);
  const h = url.searchParams.get("h");
  assert.equal(h, "v1.eyJ3Ijoid29ya3NwYWNlLWZpeHR1cmUiLCJlIjoib3duZXJAZXhhbXBsZS5jb20iLCJleHAiOjE4MDAwMDAzMDAsIm4iOiJBQUVDQXdRRkJnY0lDUW9MREEwT0R3In0.48p5O9P3QruPyCKc2vLcdyC9vffBREV8jiE2FaCl1uQ");
  const unicode = new URL(workspaceSettingsUrl(config, { workspaceId: "workspace-fixture", email: "佐藤&team@example.com" }, 1_800_000_000_999, Buffer.alloc(16)));
  const [version, payload, signature] = unicode.searchParams.get("h").split(".");
  assert.equal(signature, createHmac("sha256", secret).update(`${version}.${payload}`).digest("base64url"));
  assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url")), { w: "workspace-fixture", e: "佐藤&team@example.com", exp: 1_800_000_300, n: Buffer.alloc(16).toString("base64url") });
});

test("settings configuration is paired, HTTPS, credential-free, and has one bounded URL substitution", async () => {
  const { readSettingsLinkConfig, workspaceSettingsUrl } = await import("../src/lib/workspace-settings-link.mjs");
  assert.equal(readSettingsLinkConfig({}), null);
  // Deliberately invalid public fixture; neither field is an actual credential.
  const credentialUrl = new URL("https://example.com/{workspaceId}");
  credentialUrl.username = "fixture-user"; credentialUrl.password = "fixture-password";
  for (const input of [{ WORKSPACE_SETTINGS_LINK_LABEL: "Only label" }, { WORKSPACE_SETTINGS_LINK_SECRET: secret },
    { ...settings, WORKSPACE_SETTINGS_LINK_SECRET: "short" }, ...["http://example.com/{workspaceId}", credentialUrl.href.replace("%7BworkspaceId%7D", "{workspaceId}"), "https://{workspaceId}.example.com/", "https://example.com/#/{workspaceId}", "https://example.com/{workspaceId}/{workspaceId}", "https://example.com/no-placeholder"].map((url) => ({ ...settings, WORKSPACE_SETTINGS_LINK_URL: url }))]) assert.throws(() => readSettingsLinkConfig(input));
  const plain = readSettingsLinkConfig({ WORKSPACE_SETTINGS_LINK_LABEL: "Settings", WORKSPACE_SETTINGS_LINK_URL: "https://example.com/settings?w={workspaceId}&keep=one" });
  const target = new URL(workspaceSettingsUrl(plain, { workspaceId: "fixture", email: "owner@example.com" }));
  assert.equal(target.searchParams.get("w"), "fixture"); assert.equal(target.searchParams.has("h"), false);
});
