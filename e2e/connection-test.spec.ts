import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { RoomServiceClient } from "livekit-server-sdk";

// The development LiveKit (livekit.yaml, started by make setup) and the key pair that file defines.
const [, apiKey, apiSecret] = readFileSync("livekit.yaml", "utf8").match(/keys:\s*\n\s+(\w+):\s*(\S+)/) ?? [];
const livekit = new RoomServiceClient(process.env.LIVEKIT_HOST ?? "http://127.0.0.1:7880", apiKey, apiSecret);
// Blocking UDP needs root (GitHub's Ubuntu runners have sudo) and LiveKit's address (CI sets it); a run that does not
// ask for it skips that case. Found in review: only UDP to this LiveKit is dropped, never every call on the machine.
const NODE_IP = process.env.LIVEKIT_NODE_IP ?? "";
// One IPv4 address, never a range (found in review: -d takes a CIDR, which would drop UDP to other hosts).
const IPTABLES = process.env.CONNECTION_TEST_IPTABLES === "1";
// Found in review: a run that asked for the UDP-blocked case fails on a bad address, never skips it.
if (IPTABLES && !/^(\d{1,3}\.){3}\d{1,3}$/.test(NODE_IP)) throw new Error("CONNECTION_TEST_IPTABLES=1 needs LIVEKIT_NODE_IP set to one IPv4 address");
const UDP_RULE = ["OUTPUT", "-p", "udp", "-d", NODE_IP, "--dport", "7882", "-j", "DROP"];

/**
 * Counts the peer connections every frame of the page opens and closes, on the top window, so a probe frame
 * removed with a connection still open shows as a leak (docs/proposals/connection-test.md).
 */
const COUNT_PEER_CONNECTIONS = `(() => {
  const top = window.top;
  top.__pc = top.__pc || { created: 0, open: 0 };
  const Original = window.RTCPeerConnection;
  if (!Original) return;
  function Counted(...args) {
    const pc = new Original(...args);
    top.__pc.created += 1;
    top.__pc.open += 1;
    let closed = false;
    const close = pc.close.bind(pc);
    pc.close = () => { if (!closed) { closed = true; top.__pc.open -= 1; } return close(); };
    return pc;
  }
  Counted.prototype = Original.prototype;
  Counted.generateCertificate = Original.generateCertificate && Original.generateCertificate.bind(Original);
  window.RTCPeerConnection = Counted;
})();`;

/**
 * Who is still in this run's room (hidden participants are listed, not counted: use ListParticipants). Found in
 * review: only the run's own room, never another developer's test on a shared LiveKit; only a room already gone
 * counts as empty, any other error fails the check.
 */
async function probesLeft(room: string): Promise<string[]> {
  try {
    return (await livekit.listParticipants(room)).map((participant) => participant.identity);
  } catch (error) {
    const { status, code } = error as { status?: number; code?: string };
    if (status === 404 || code === "not_found") return [];
    throw error;
  }
}

/** Presses the button and returns the room the run was given. */
async function startRun(page: Page): Promise<string> {
  const issued = page.waitForResponse((response) => response.url().endsWith("/api/livekit/connection-test") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Test my connection" }).click();
  const body = await (await issued).json();
  expect(body.room).toMatch(/^connection-test-[a-z0-9]{10}-/);
  return body.room;
}

async function openAdmin(page: Page) {
  // Found in review: the token route compiles on first use in development, longer than the test's 2 s; a request
  // without a session compiles it (a GET answers 405) without counting against the admin's six runs a minute.
  await fetch(`${process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000"}/api/livekit/connection-test`).catch(() => {});
  await page.addInitScript(COUNT_PEER_CONNECTIONS);
  await page.goto("/login");
  await page.getByRole("button", { name: "Sign in as Admin" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 60_000 });
  // The probe page compiles on first use in development; ask for it once before the 45 s timer matters.
  await page.goto("/connection-test");
  await page.goto("/admin#calls");
  await expect(page.getByRole("heading", { name: "Calls from your network" })).toBeVisible({ timeout: 60_000 });
  // Pressed before React takes over the page, the button does nothing: wait until the section says it is live.
  await expect(page.locator("[data-connection-test][data-ready]")).toBeAttached({ timeout: 60_000 });
  await expect(page.getByText("Leave your call to run the test.")).toHaveCount(0);
}

async function expectNothingLeft(page: Page, room: string) {
  await expect.poll(() => page.locator('iframe[src="/connection-test"]').count(), { timeout: 5_000 }).toBe(0);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __pc?: { open: number } }).__pc?.open ?? 0), { timeout: 5_000 }).toBe(0);
  await expect.poll(() => probesLeft(room), { timeout: 10_000 }).toEqual([]);
}

const words = (page: Page) => page.locator("#calls li .annot").allInnerTexts();

// The first connection test of a CI job sometimes gets no UDP through, on GitHub's runners only: a real install
// did not (release rehearsal, 0.2.0). The file runs once more when a test fails, and Playwright reports such a pass
// as flaky; a real failure fails both times.
test.describe.configure({ mode: "serial", retries: 1 });

test("an open network passes every check, and the test leaves nothing behind", async ({ page }) => {
  await openAdmin(page);
  const room = await startRun(page);
  await expect(page.getByRole("button", { name: "Cancel test" })).toBeFocused();
  await expect(page.getByText("Calls will work from here.", { exact: true })).toBeVisible({ timeout: 50_000 });
  expect(await words(page)).toEqual(["PASS", "PASS", "PASS"]);
  await expect(page.getByRole("button", { name: "Test my connection" })).toBeFocused();
  await expectNothingLeft(page, room);
  expect(await page.evaluate(() => (window as unknown as { __pc: { created: number } }).__pc.created)).toBeGreaterThanOrEqual(2);
});

test("with UDP blocked, calls work but slower, and the rule to open is named", async ({ page }) => {
  test.skip(!IPTABLES, "blocking UDP needs CONNECTION_TEST_IPTABLES=1, LIVEKIT_NODE_IP and sudo");
  await openAdmin(page);
  execFileSync("sudo", ["iptables", "-I", ...UDP_RULE]);
  let room = "";
  try {
    room = await startRun(page);
    await expect(page.getByText(/^Calls will work from here, but slower\./)).toBeVisible({ timeout: 50_000 });
    expect(await words(page)).toEqual(["PASS", "FAIL", "PASS"]);
    await expect(page.locator("#calls code")).toHaveText("allow udp 7882 from anywhere");
  } finally {
    execFileSync("sudo", ["iptables", "-D", ...UDP_RULE]);
  }
  await expectNothingLeft(page, room);
});

test("a cancel while connecting stops the test and leaves nothing behind", async ({ page }) => {
  await openAdmin(page);
  const room = await startRun(page);
  // Found in review: cancel once a probe is connecting, so the test covers teardown during a join.
  await expect.poll(() => page.evaluate(() => (window as unknown as { __pc?: { created: number } }).__pc?.created ?? 0), { timeout: 10_000 }).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Cancel test" }).click();
  await expect(page.locator("[data-connection-test] [role=status]")).toHaveText("Connection test cancelled.");
  await expect(page.getByRole("button", { name: "Test my connection" })).toBeFocused({ timeout: 5_000 });
  await expectNothingLeft(page, room);
});

test("leaving the page during a run leaves nothing in the call service", async ({ page }) => {
  await openAdmin(page);
  const room = await startRun(page);
  // Mid-run: the first probe is joining or sending.
  await page.waitForTimeout(1_500);
  await page.goto("/");
  await expect.poll(() => probesLeft(room), { timeout: 10_000 }).toEqual([]);
});

test("ten runs in a row all pass and all clean up", async ({ page }) => {
  test.setTimeout(8 * 60_000);
  await openAdmin(page);
  // Six runs a minute per admin: let the earlier tests' runs leave the window, then space these out.
  await page.waitForTimeout(61_000);
  for (let attempt = 1; attempt <= 10; attempt++) {
    const started = Date.now();
    const room = await startRun(page);
    // Found in review: read this run's own result, after it finishes, never the last one still on screen.
    const status = page.locator("[data-connection-test] [role=status]");
    await expect(status).toHaveText("Connection test started.");
    await expect(status).toHaveText(/^Connection test finished\. Calls will work from here\.$/, { timeout: 50_000 });
    expect(await words(page), `run ${attempt}`).toEqual(["PASS", "PASS", "PASS"]);
    await expectNothingLeft(page, room);
    await page.waitForTimeout(Math.max(0, 12_000 - (Date.now() - started)));
  }
});
