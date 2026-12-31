import { chromium, expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { resolve } from "node:path";

const workspace = "/workspace/dev-workspace";
const recording = (page: Page) => page.locator("[data-room-toolbar] [data-recording-launcher]");

async function openRecordingSetup(page: Page) {
  // A quick rerun can rejoin the same LiveKit room and still see its last result.
  await recording(page).getByRole("button", { name: /^(Record meeting|Listen to recording|Recording details)$/ }).click();
  const menu = page.getByRole("dialog", { name: "Meeting recording" });
  await expect(menu).toBeVisible();
  const another = menu.getByRole("button", { name: "Record another meeting" });
  if (await another.isVisible()) await another.click();
  return menu;
}

async function expectLocalTime(time: Locator, timeZone: string) {
  await expect(time).toHaveAttribute("datetime", /Z$/);
  const date = new Date((await time.getAttribute("datetime"))!);
  await expect(time).toHaveText(new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(date));
}

test("the late caller sees and stops the recording and both speakers get a replay", async ({ baseURL }) => {
  const samples = process.env.RECORDING_TEST_WAV_DIR;
  test.skip(!samples, "Requires an isolated recording-enabled development stack and two speech samples");
  test.setTimeout(240_000);
  const browsers: Browser[] = [];
  async function caller(user: "Admin" | "Alex") {
    const browser = await chromium.launch({
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        `--use-file-for-fake-audio-capture=${resolve(samples!, user.toLowerCase() + ".wav")}`,
      ],
    });
    browsers.push(browser);
    const page = await browser.newPage({
      baseURL, permissions: ["microphone", "camera"], locale: "en-US",
      timezoneId: user === "Admin" ? "America/Chicago" : "Asia/Tokyo",
    });
    await page.goto(`/login?redirect=${encodeURIComponent(workspace)}`);
    await page.getByRole("button", { name: `Sign in as ${user}` }).click();
    await page.waitForURL(workspace);
    await page.goto(`${workspace}/office/dev-office-0`);
    const controls = page.locator("[data-office-controls]");
    await expect(controls).toBeVisible({ timeout: 30_000 });
    const unmute = controls.getByRole("button", { name: "Unmute microphone" });
    if (await unmute.isVisible()) await unmute.click();
    await expect(controls.getByRole("button", { name: "Mute microphone" })).toBeVisible();
    return page;
  }

  try {
    const admin = await caller("Admin");
    const setup = await openRecordingSetup(admin);
    await expect(setup.getByRole("link", { name: "Recording history" })).toBeVisible();
    const name = setup.getByRole("textbox", { name: "Meeting name" });
    await expect(name).toHaveValue("Common Room");
    await expect(name).toBeFocused();
    await admin.keyboard.type("Weekly sync");
    await expect(name).toHaveValue("Weekly sync");
    const started = admin.waitForResponse((r) => r.url().endsWith("/recording") && r.status() === 201);
    await setup.getByRole("button", { name: "Start audio recording" }).click();
    const { id } = await (await started).json();
    await expect(recording(admin).getByRole("status")).toHaveText("Audio recording", { timeout: 25_000 });
    // Leaving the room page keeps the call and its recording controls alive.
    const away = admin.getByRole("region", { name: "Meeting recording", exact: true });
    await expect(away).toHaveCount(0);
    await admin.getByRole("link", { name: "Meeting recordings", exact: true }).click();
    await expect(away.getByRole("button", { name: "Stop recording" })).toBeVisible({ timeout: 20_000 });
    await admin.getByRole("link", { name: "Back to Common Room" }).click();
    await expect(recording(admin).getByRole("button", { name: "Stop recording" })).toBeVisible();
    await expect(away).toHaveCount(0);
    const alex = await caller("Alex");
    await expect(recording(alex).getByRole("status")).toHaveText("Audio recording", { timeout: 10_000 });
    await alex.setViewportSize({ width: 320, height: 568 });
    await expect(alex.getByRole("button", { name: "Show room controls" })).toBeVisible();
    const stop = recording(alex).getByRole("button", { name: "Stop recording" });
    await expect(stop.getByText("REC")).toBeVisible();
    await expect(stop).toBeInViewport({ ratio: 1 });
    // Let both fake microphones publish a complete sentence.
    await alex.waitForTimeout(10_000);
    // Stall the POST so a fast server cannot mask a button that stays on REC.
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    await alex.route("**/recording", async (route) => {
      await waiting;
      await route.continue();
    });
    const result = alex.getByRole("dialog", { name: "Meeting recording" });
    await stop.click();
    try {
      await expect(result.getByText("Stopping recording…")).toBeVisible({ timeout: 1000 });
      await expect(result.getByRole("link", { name: "Recording history" })).toBeVisible();
      await expect(stop).toHaveCount(0);
    } finally {
      release();
    }
    const listen = result.getByRole("link", { name: "Listen to recording" });
    await expect(listen).toBeInViewport({ timeout: 15_000 });
    await expect(listen).toHaveAttribute("href", `${workspace}/recordings?recording=${id}`);
    await listen.click();
    await expect(alex.getByRole("heading", { name: "Weekly sync" })).toBeVisible();
    await expectLocalTime(alex.locator("header time").first(), "Asia/Tokyo");
    await expectLocalTime(alex.locator("header time").last(), "Asia/Tokyo");
    const player = alex.locator("audio[aria-label='Meeting audio']");
    await expect(player).toBeVisible();
    await expect(alex.getByText("Preparing transcript…").first()).toBeVisible();
    await player.evaluate((node: HTMLAudioElement) => node.play());
    await expect.poll(() => player.evaluate((node: HTMLAudioElement) => node.currentTime)).toBeGreaterThan(0);
    await player.evaluate((node: HTMLAudioElement) => node.pause());

    const audio = `/api/meeting-recordings/${id}/audio`;
    await expect.poll(async () => (await admin.request.head(audio)).status(), {
      intervals: [1500, 3000], timeout: 150_000,
    }).toBe(200);
    for (const page of [admin, alex]) {
      const result = await page.request.get(audio, { headers: { Range: "bytes=0-15" } });
      expect(result.status()).toBe(206);
      expect((await result.body()).toString("ascii", 4, 8)).toBe("ftyp");
    }
    const transcript = alex.getByRole("region", { name: "Transcript" });
    await expect(transcript).toContainText("Admin", { timeout: 150_000 });
    await expect(transcript).toContainText("Alex");
    expect(await player.evaluate((node: HTMLAudioElement) => node.currentTime)).toBeGreaterThan(0);
    await alex.getByRole("link", { name: "Recording history" }).click();
    await expect(alex.getByRole("heading", { name: "Meeting recordings" })).toBeVisible();
    // The modal hides the list from assistive technology while the delete is
    // in flight. Check that the actual row disappears after confirmation.
    const row = alex.getByRole("listitem", { includeHidden: true }).filter({ has: alex.locator(`a[href$="recording=${id}"]`) });
    await expect(row).toContainText("Listen");
    await expectLocalTime(row.locator("time"), "Asia/Tokyo");
    await row.getByRole("button", { name: /Rename/ }).click();
    const rename = alex.getByRole("dialog", { name: "Rename recording" });
    await rename.getByRole("textbox", { name: "Meeting name" }).fill("Weekly planning");
    await rename.getByRole("button", { name: "Save" }).click();
    await expect(row).toContainText("Weekly planning");
    await setup.getByRole("link", { name: "Recording history" }).click();
    const otherRow = admin.getByRole("listitem").filter({ has: admin.locator(`a[href$="recording=${id}"]`) });
    await expect(otherRow).toContainText("Weekly planning");
    await expectLocalTime(otherRow.locator("time"), "America/Chicago");
    await row.getByRole("button", { name: /Delete/ }).click();
    const confirm = alex.getByRole("dialog", { name: "Delete recording?" });
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: /Delete/ }).click();
    await confirm.getByRole("button", { name: "Delete recording" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(row).toHaveCount(0);
    expect((await admin.request.head(audio)).status()).toBe(404);
  } finally {
    await Promise.all(browsers.map((browser) => browser.close()));
  }
});

test("a muted caller sees a warning, a clear result and history when nothing was captured", async ({ page }) => {
  test.skip(!process.env.RECORDING_TEST_WAV_DIR, "Requires the isolated recording stack");
  await page.goto(`/login?redirect=${encodeURIComponent(workspace)}`);
  await page.getByRole("button", { name: "Sign in as Admin" }).click();
  await page.waitForURL(workspace);
  await page.goto(`${workspace}/office/dev-office-1`);
  const menu = await openRecordingSetup(page);
  await expect(menu.getByText(/your microphone is muted/i)).toBeVisible();
  await expect(menu.getByRole("textbox", { name: "Meeting name" })).toHaveValue("Theater");
  await menu.getByRole("button", { name: "Start audio recording" }).click();
  await expect(recording(page).getByRole("status")).toHaveText("Audio recording", { timeout: 25_000 });
  await recording(page).getByRole("button", { name: "Stop recording" }).click();
  await expect(menu.getByText("No audio recorded")).toBeVisible({ timeout: 10_000 });
  await expect(menu.getByRole("link", { name: "Listen to recording" })).toHaveCount(0);
  await menu.getByRole("button", { name: "Record another meeting" }).click();
  await expect(menu.getByRole("textbox", { name: "Meeting name" })).toBeFocused();
  await expect(menu.getByRole("textbox", { name: "Meeting name" })).toHaveValue("Theater");
  await menu.getByRole("link", { name: "Recording history" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "No audio recorded" }).first()).toBeVisible();
});
