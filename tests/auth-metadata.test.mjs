import assert from "node:assert/strict";
import { test } from "node:test";

const credentialedUrl = () => {
  const url = new URL("https://example.com/");
  url.username = "a"; url.password = "b";
  return url.href;
};

// Value: protects=optional public metadata cannot break sign-in or expose unsafe URLs/config;
// fails_when=half a legal pair renders, secrets enter diagnostics, or Unicode is miscounted.
test("optional legal metadata is a safe complete HTTPS pair and preserves URL components", async () => {
  const { parseAuthMetadata } = await import("../src/lib/auth-metadata.mjs");
  assert.deepEqual(parseAuthMetadata({}), { legal: null, contact: null, warnings: [] });
  const good = parseAuthMetadata({ TERMS_URL: "https://example.com/terms?v=1#current", PRIVACY_URL: "https://example.com/privacy" });
  assert.equal(good.legal.terms, "https://example.com/terms?v=1#current");
  for (const value of [credentialedUrl(), "javascript:alert(1)", "http://example.com/", "https://example.com/\nsecret", "/terms", "https:example.com"]) {
    const parsed = parseAuthMetadata({ TERMS_URL: value, PRIVACY_URL: "https://example.com/privacy" });
    assert.equal(parsed.legal, null);
    assert.equal(parsed.warnings[0].code, "LEGAL_METADATA_INVALID");
    assert.ok(!JSON.stringify(parsed.warnings).includes("secret"));
  }
  assert.equal(parseAuthMetadata({ TERMS_URL: "https://example.com/terms" }).legal, null);
});

test("contact is bounded escaped plain text with meaningful Unicode joiners retained", async () => {
  const { parseAuthMetadata } = await import("../src/lib/auth-metadata.mjs");
  assert.equal(parseAuthMetadata({ ABUSE_CONTACT: "  Ask\t the\r\n operator <help>  " }).contact, "Ask the operator <help>");
  assert.equal(parseAuthMetadata({ ABUSE_CONTACT: "👩‍💻" }).contact, "👩‍💻");
  assert.ok(parseAuthMetadata({ ABUSE_CONTACT: "😀".repeat(280) }).contact);
  for (const value of ["😀".repeat(281), " \t\n ", "help\0secret", "\u200f"]) {
    const parsed = parseAuthMetadata({ ABUSE_CONTACT: value });
    assert.equal(parsed.contact, null);
    assert.equal(parsed.warnings[0].code, "CONTACT_METADATA_INVALID");
    assert.ok(!JSON.stringify(parsed.warnings).includes("secret"));
  }
});

test("production startup warns without values for optional metadata while required configuration stays fatal", async () => {
  const { startCheck } = await import("../scripts/check-production-env.mjs");
  const lines = [];
  assert.equal(startCheck({ INSTANCE_ADMINS: "ops@acme.io", APP_URL: "https://office.acme.io", LIVEKIT_URL: "wss://livekit.acme.io", TERMS_URL: credentialedUrl() }, (line) => lines.push(line)), true);
  assert.match(lines.join(" "), /LEGAL_METADATA_INVALID/);
  assert.ok(!lines.join(" ").includes("secret"));
  assert.equal(startCheck({ TERMS_URL: "unsafe" }, () => {}), false);
});

test("separately loaded server bundles warn once for the same effective configuration",async()=>{
 const first=await import("../src/lib/auth-metadata.mjs?bundle=first"),second=await import("../src/lib/auth-metadata.mjs?bundle=second");
 const env={TERMS_URL:"https://example.com/terms"},lines=[];
 first.readAuthMetadata(env,line=>lines.push(line));second.readAuthMetadata(env,line=>lines.push(line));
 assert.equal(lines.length,1);assert.match(lines[0],/LEGAL_METADATA_INVALID/);assert.ok(!lines[0].includes("https://"));
});
