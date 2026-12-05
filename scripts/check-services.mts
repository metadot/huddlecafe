import nextEnv from "@next/env";
import { RoomServiceClient, TwirpError } from "livekit-server-sdk";
import nodemailer from "nodemailer";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { getLiveKitServerConfig } from "../src/lib/livekit/server";
import { getSmtpConfig } from "../src/lib/email/config";

const { loadEnvConfig } = nextEnv;

export async function waitForService(name: string, check: () => Promise<unknown>, once: boolean) {
  const deadline = Date.now() + (once ? 0 : 30_000);
  while (true) {
    try {
      await check();
      console.log(`${name}: ready.`);
      return;
    } catch (error) {
      if (error instanceof TwirpError && (error.status === 401 || error.status === 403)) {
        throw new Error(`${name}: LiveKit credentials were rejected. Match LIVEKIT_API_KEY and LIVEKIT_API_SECRET to livekit.yaml.`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}. Check make logs and your .env.local settings.`);
      }
      await delay(1000);
    }
  }
}

async function main() {
  if (process.env.NODE_ENV && process.env.NODE_ENV !== "development") {
    throw new Error("These checks use development settings. Unset NODE_ENV or set it to development.");
  }
  Object.assign(process.env, { NODE_ENV: "development" });
  loadEnvConfig(process.cwd(), true);
  const config = getLiveKitServerConfig();
  if (!config) throw new Error("Set both LIVEKIT_API_KEY and LIVEKIT_API_SECRET, or leave both unset for the local defaults.");

  const once = process.argv.includes("--once");
  const livekit = new RoomServiceClient(config.host, config.apiKey, config.apiSecret, { requestTimeout: 2 });
  const { host: smtpHost, port: smtpPort } = getSmtpConfig();
  const smtp = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: false,
    connectionTimeout: 2000,
    greetingTimeout: 2000,
    socketTimeout: 2000,
  });
  try {
    await Promise.all([
      waitForService(`LiveKit (${config.host})`, () => livekit.listRooms(), once),
      waitForService(`SMTP (${smtpHost}:${smtpPort})`, () => smtp.verify(), once),
    ]);
  } finally {
    smtp.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`Service check failed: ${error.message}`); process.exitCode = 1; });
}
