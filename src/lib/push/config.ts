/**
 * VAPID settings: the key pair push services use to check that a message
 * really comes from the server the browser subscribed to.
 *
 * Where the pair comes from, first match wins:
 *   1. VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY, when both are set. Half a pair
 *      turns push off rather than being completed.
 *   2. Development: the committed throwaway pair below.
 *   3. Anywhere else: `vapid.json` beside the database, generated on first use.
 *      It lives on the same volume as the data, so it survives rebuilds and is
 *      backed up with it.
 *
 * The pair must never change on its own: every browser's subscription is bound
 * to the public key, so a new pair silently ends all of them.
 */

import { createECDH, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import webpush from "web-push";

// A throwaway pair for local development, like the LiveKit dev credentials.
// Matches .env.example. Never used outside development.
const DEV_PUBLIC_KEY = "BEAfLUF4HE5mt-yvFbF2Xylx3z2azf8pgbAFi-WwSbzvNEctV8W10CZUnMavxa87W6iw95dGKdnseVxBjvpfU3k";
const DEV_PRIVATE_KEY = "jRFcikCOhmaYzfGfzts69DQhE9eFnWcvtZ4ESY5H1ik";

export type PushConfig = { publicKey: string; privateKey: string; subject: string };
type KeyPair = Pick<PushConfig, "publicKey" | "privateKey">;

// Read once per process; the file never changes underneath a running server.
let stored: KeyPair | null | undefined;

function keyFile(): string {
  // A runtime location, not a source file: keep the bundler from tracing it.
  return path.join(path.dirname(path.resolve(/*turbopackIgnore: true*/ process.env.DATABASE_PATH || "./data/huddlecafe.db")), "vapid.json");
}

/**
 * The pair in the file, only if it can actually sign pushes: a P-256 private
 * key that derives exactly the stored public key. Anything else would hand
 * browsers a key they cannot use, or fail every send without saying why.
 */
function readPair(file: string): KeyPair {
  const pair = JSON.parse(readFileSync(file, "utf8")) as Partial<KeyPair>;
  if (typeof pair.publicKey !== "string" || typeof pair.privateKey !== "string") throw new Error("missing keys");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(pair.privateKey, "base64url"));
  if (ecdh.getPublicKey().toString("base64url") !== pair.publicKey) throw new Error("the keys are not a pair");
  return { publicKey: pair.publicKey, privateKey: pair.privateKey };
}

/** Write a new file whole and flushed; `wx` refuses to touch anything existing. */
function writeDurably(file: string, contents: string): void {
  const handle = openSync(file, "wx", 0o600);
  try {
    writeSync(handle, contents);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

/** The pair on the data volume, made the first time it is asked for. */
function storedPair(): KeyPair | null {
  if (stored !== undefined) return stored;
  const file = keyFile();
  try {
    stored = readPair(file);
    return stored;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // A damaged file is not replaced: a new pair would end every subscription.
      console.error(`Push is off: ${file} is not a usable key pair. Restore it, or delete it to start over (that ends all subscriptions).`, error);
      stored = null;
      return stored;
    }
  }
  try {
    // Written whole and flushed under a name no one else can pick (servers in
    // containers are all PID 1), then linked into place: link fails if
    // another process got there first, so two first starts agree on one pair.
    const { publicKey, privateKey } = webpush.generateVAPIDKeys();
    const draft = `${file}.${randomUUID()}.tmp`;
    try {
      writeDurably(draft, JSON.stringify({ publicKey, privateKey }));
      try {
        linkSync(draft, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      // Whether this process linked it or lost the race, make the entry
      // durable before using the pair: a power cut must not lose it after
      // browsers have subscribed with it.
      const directory = openSync(path.dirname(file), "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    } finally {
      // The draft holds a private key; never leave it behind, even on failure.
      try { unlinkSync(draft); } catch { /* never created */ }
    }
    stored = readPair(file);
  } catch (error) {
    console.error(`Push is off: could not create ${file}.`, error);
    stored = null;
  }
  return stored;
}

export function getPushConfig(): PushConfig | null {
  const fromEnv = process.env.VAPID_PUBLIC_KEY || process.env.VAPID_PRIVATE_KEY;
  let pair: KeyPair | null;
  if (fromEnv) {
    const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = process.env;
    pair = publicKey && privateKey ? { publicKey, privateKey } : null;
  } else if (process.env.NODE_ENV === "development") {
    pair = { publicKey: DEV_PUBLIC_KEY, privateKey: DEV_PRIVATE_KEY };
  } else {
    pair = storedPair();
  }
  if (!pair) return null;

  // Push services want a way to reach whoever runs the server. Apple rejects
  // anything that is not a mailto: or https: URL.
  // SMTP_FROM may carry a display name ("Huddle Cafe <noreply@…>").
  const from = process.env.SMTP_FROM?.match(/<([^>]+)>/)?.[1] ?? process.env.SMTP_FROM;
  const subject = process.env.VAPID_SUBJECT || (from ? `mailto:${from}` : "mailto:noreply@huddlecafe.local");

  return { ...pair, subject };
}
