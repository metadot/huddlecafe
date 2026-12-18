import { expect, test, type Page } from "@playwright/test";
import { stations } from "../src/lib/room-radio/catalog";

// A minute of silence for the browser decoder. No automated listener should
// disclose its IP to a broadcaster or rely on a third party being online.
function silentWave() {
  const bytes = 8000 * 60;
  const body = Buffer.alloc(44 + bytes, 128);
  body.write("RIFF");
  body.writeUInt32LE(36 + bytes, 4);
  body.write("WAVEfmt ", 8);
  body.writeUInt32LE(16, 16);
  body.writeUInt16LE(1, 20);
  body.writeUInt16LE(1, 22);
  body.writeUInt32LE(8000, 24);
  body.writeUInt32LE(8000, 28);
  body.writeUInt16LE(1, 32);
  body.writeUInt16LE(8, 34);
  body.write("data", 36);
  body.writeUInt32LE(bytes, 40);
  return body;
}

const trigger = (p: Page) => p.getByRole("button", { name: /^Radio ·/ });
const button = (p: Page, name: string | RegExp) =>
  p.locator("[data-room-radio]").getByRole("button", { name, exact: typeof name === "string" });

async function login(page: Page, account: string) {
  await page.goto("/login");
  await page.getByRole("button", { name: "Sign in as " + account }).click();
  await page.waitForURL(url => !url.pathname.startsWith("/login"), { timeout: 60_000 });
}

async function enterTheater(page: Page, account: string) {
  await login(page, account);
  await page.goto("/workspace/dev-workspace/office/dev-office-1");
  await expect(page.locator("[data-office-controls]")).toBeVisible({ timeout: 60_000 });
}

test("the room radio indicator reaches the sidebar and home without starting audio", async ({ page }) => {
  test.skip(process.env.ROOM_RADIO_LIVE !== "true", "Requires the development radio pilot");
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, "Admin");
  await page.goto("/workspace/dev-workspace");
  const link = page.getByRole("link", { name: "Go into your own room" });
  const card = page.getByRole("listitem").filter({ has: link });
  const href = await link.getAttribute("href");
  if (!href) throw new Error("Missing personal office link");
  const row = page.locator(`[data-office-drop] a[href="${href}"]`);
  const room = await page.context().newPage();
  const streams: string[] = [];
  await page.context().route(url => stations.some(s => url.href === s.stream), route => {
    streams.push(route.request().url());
    return route.abort();
  });
  await room.goto(href);
  await expect(trigger(room)).toHaveAccessibleName(/Off · Silent for you/, { timeout: 30_000 });
  await trigger(room).click();
  await button(room, "Tune only").click();
  try {
    await expect(button(room, "Turn off for everyone")).toBeVisible();
    await room.keyboard.press("Escape");
    await expect(trigger(room).locator("[data-radio-bars]")).toBeVisible();
    await page.bringToFront();
    const icon = { name: "Room radio is on" };
    await expect(row.getByRole("img", icon)).toBeVisible({ timeout: 12_000 });
    const meter = card.getByRole("img", icon);
    await expect(meter).toBeVisible();
    const bar = meter.locator("span").first();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect(bar).not.toHaveCSS("animation-name", "none");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(bar).toHaveCSS("animation-name", "none");
    await expect(meter).toBeVisible();
    expect(streams).toEqual([]);
  } finally {
    await room.bringToFront();
    if (!await room.locator("[data-room-radio]").isVisible()) await trigger(room).click();
    await button(room, "Turn off for everyone").click();
    await expect(room.locator("[data-room-radio]").getByText("Off", { exact: true })).toBeVisible();
    await room.keyboard.press("Escape");
    await expect(trigger(room).locator("[data-radio-bars]")).toHaveCount(0);
    await room.close();
  }
  await page.bringToFront();
  await expect(row.locator("[data-radio-bars]")).toHaveCount(0, { timeout: 12_000 });
  await expect(card.locator("[data-radio-bars]")).toHaveCount(0);
});

test("room radio is opt-in, shared between callers and cleared by Off", async ({ browser, page }) => {
  test.skip(process.env.ROOM_RADIO_LIVE !== "true", "Start the development server and Playwright with ROOM_RADIO_LIVE=true");
  const alex = await browser.newPage({ viewport: { width: 320, height: 568 }, hasTouch: true });
  const requests: string[] = [];
  for (const caller of [page, alex]) {
    await caller.route(url => stations.some(s => s.stream === url.href), route => {
      requests.push(route.request().url());
      return route.fulfill({
        contentType: "audio/wav", body: silentWave(),
        headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
      });
    });
  }
  try {
    await enterTheater(page, "Admin");
    await enterTheater(alex, "Alex");
    for (const p of [page, alex]) {
      await expect(trigger(p)).toHaveAccessibleName(/Silent for you/, { timeout: 30_000 });
      await trigger(p).click();
    }
    const station = await button(page, "Listen to Jazz FM").isVisible() ? "Only Hits Gold" : "Jazz FM";
    const other = station === "Only Hits Gold" ? "Jazz FM" : "Only Hits Gold";
    await button(page, new RegExp("^" + station + ",")).click();
    await button(page, "Tune only").click();
    await expect(button(alex, "Listen to " + station)).toBeVisible({ timeout: 10_000 });
    const dialog = alex.locator("[data-room-radio]");
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect.soft(dialog).toHaveAccessibleDescription(/IP address.*muted/i);
    const close = await button(alex, "Close").boundingBox();
    expect.soft(Math.min(close?.width ?? 0, close?.height ?? 0)).toBeGreaterThanOrEqual(44);
    expect(requests).toHaveLength(0);

    await button(page, "Listen to " + station).click();
    await expect(page.getByText("Listening", { exact: true })).toBeVisible({ timeout: 15_000 });
    await button(page, "Mute").click();
    await button(page, /^Radio\.Fish,/).click();
    await expect(button(alex, "Listen to " + station)).toBeVisible();
    const initialRequests = requests.length;
    expect(initialRequests).toBeGreaterThan(0);
    await button(alex, new RegExp("^" + other + ",")).click();
    // A second successful tune is allowed only after five seconds.
    await page.waitForTimeout(5100);
    expect(requests).toHaveLength(initialRequests);
    await button(alex, "Tune & listen").click();
    await expect(page.getByText("On air · " + other, { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(button(page, "Keep current choice")).toBeVisible();
    await expect.soft(button(page, "Tune for everyone")).toHaveCount(0);
    await button(page, "Keep current choice").click();
    await expect(button(page, "Unmute")).toBeVisible();
    await expect(alex.getByText("Listening", { exact: true })).toBeVisible();
    await button(page, "Stop listening").click();
    await page.keyboard.press("Escape");
    await expect(trigger(page)).toBeFocused();
    await expect(trigger(page)).toHaveAccessibleName(/Silent for you/);
    await button(alex, "Turn off for everyone").click();
    await expect(trigger(page)).toHaveAccessibleName(/Off · Silent for you/, { timeout: 10_000 });
    await expect(button(alex, "Stop listening")).toHaveCount(0);
    const target = stations.find(s => s.name === other)!;
    expect(requests.filter(url => url === target.stream).length).toBeGreaterThanOrEqual(2);
  } finally {
    await alex.close();
  }
});
