/**
 * The install's public addresses, read at runtime so one image serves every
 * domain. Production Compose derives both from the domains
 * (APP_URL=https://APP_DOMAIN, LIVEKIT_URL=wss://LIVEKIT_DOMAIN); development
 * sets them in .env.local.
 *
 * Read lazily, on first use, so `next build` needs neither value. Server code
 * only: the browser gets the LiveKit address as a prop from the (main) layout
 * and its own origin from window.location.
 */

export class MissingPublicUrlError extends Error {
  constructor(readonly variable: string) {
    super(`${variable} is not set. In production Compose derives it from the domains in .env.production; recreate the app container with the production Compose file. ` +
      `For next start on your own machine, set ${variable} in .env.local: production mode no longer reads the old NEXT_PUBLIC_* names.`);
    this.name = "MissingPublicUrlError";
  }
}

// The names before runtime URLs. Read only outside production, for one release,
// so an existing .env.local keeps working; the production env check reports a
// leftover line instead. Removed in 0.3.0.
const LEGACY = { APP_URL: "NEXT_PUBLIC_APP_URL", LIVEKIT_URL: "NEXT_PUBLIC_LIVEKIT_URL" } as const;
const DEVELOPMENT = { APP_URL: "http://localhost:3000", LIVEKIT_URL: "ws://localhost:7880" } as const;

function read(name: keyof typeof LEGACY): string {
  const value = process.env[name]?.trim();
  if (process.env.NODE_ENV === "production") {
    if (!value) throw new MissingPublicUrlError(name);
    return value.replace(/\/+$/, "");
  }
  const legacy = process.env[LEGACY[name]]?.trim();
  // The old .env.example already set LIVEKIT_URL to the default while the
  // browser read NEXT_PUBLIC_LIVEKIT_URL, the line developers edited to take
  // calls from another device. A new name still at its default loses to an old
  // one someone changed.
  const chosen = value && !(legacy && value === DEVELOPMENT[name]) ? value : legacy || value || DEVELOPMENT[name];
  return chosen.replace(/\/+$/, "");
}

/** The address people open, without a trailing slash, e.g. https://office.example.com. */
export function appUrl(): string {
  return read("APP_URL");
}

/** Where browsers connect for calls, e.g. wss://livekit.example.com. */
export function liveKitUrl(): string {
  return read("LIVEKIT_URL");
}
