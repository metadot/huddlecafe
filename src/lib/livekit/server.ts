/** Server-side settings shared by token signing and participant polling. */
export function getLiveKitServerConfig() {
  let apiKey = process.env.LIVEKIT_API_KEY;
  let apiSecret = process.env.LIVEKIT_API_SECRET;

  // Match livekit.yaml for local development without an environment file.
  // Never fill in half of a custom key pair or use these defaults in production.
  if (process.env.NODE_ENV === "development" && !apiKey && !apiSecret) {
    apiKey = "devkey";
    apiSecret = "secretsecretsecretsecretsecretsecret";
  }

  if (!apiKey || !apiSecret) return null;

  return {
    apiKey,
    apiSecret,
    host: process.env.LIVEKIT_HOST || process.env.LIVEKIT_URL || "http://localhost:7880",
  };
}
