import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests against a running development app and its LiveKit (make setup, then pnpm dev). CI's
 * "Connection test in a real browser" job runs them; locally: pnpm exec playwright test.
 */
export default defineConfig({
  testDir: "e2e",
  timeout: 120_000,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
