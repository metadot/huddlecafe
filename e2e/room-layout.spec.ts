import { expect, test, type Page } from "@playwright/test";

/**
 * In a room on a phone, every call button is on screen and nothing covers it (found: on a short phone the room
 * scrolled and the buttons were below the bottom edge, and the Messages button covered Leave).
 */
const PHONES = [
  { width: 320, height: 568 },
  { width: 375, height: 667 },
  { width: 375, height: 812 },
  { width: 414, height: 896 },
];

async function signIn(page: Page, destination: string, user = "Admin") {
  await page.goto(`/login?redirect=${encodeURIComponent(destination)}`);
  await page.getByRole("button", { name: `Sign in as ${user}` }).click();
  await page.waitForURL(destination, { timeout: 60_000 });
}

async function enterRoom(page: Page, user = "Admin") {
  await signIn(page, "/workspace/dev-workspace", user);
  const room = page.locator('a[href*="/office/"]').first();
  await expect(room).toBeAttached({ timeout: 60_000 });
  await page.goto((await room.getAttribute("href")) ?? "/");
  await expect(page.locator("[data-office-controls]")).toBeVisible({ timeout: 60_000 });
}

// Send real touch input through Chromium so pointer capture, cancellation
// and the browser's own scrolling rules participate in the gesture.
async function checkTouchGestures(page: Page) {
  const viewport = page.viewportSize()!;
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
  await page.setViewportSize({ width: 375, height: 812 });
  const stage = page.locator("[data-stage-featured]");
  const frame = stage.getByRole("group", { name: /^Shared screen\./ });
  const box = (await frame.boundingBox())!;
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...offsets: number[]) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: offsets.map((dx, id) => ({ x: x + dx, y, id })),
    });
  const pan = () => stage.locator("video").evaluate((video) => new DOMMatrix(getComputedStyle(video).transform).m41);

  await touch("touchStart", -25, 25);
  await touch("touchMove", -50, 50);
  await touch("touchEnd");
  await expect(stage.locator("output")).toHaveText("200%");

  // Each new drag must start with only the new finger, even after a pinch.
  for (const delta of [40, -60]) {
    const before = await pan();
    await touch("touchStart", 0);
    await touch("touchMove", delta);
    await touch("touchEnd");
    await expect.poll(pan).toBeCloseTo(before + delta);
    await expect(stage.locator("output")).toHaveText("200%");
  }
  await stage.getByRole("button", { name: "Fit to screen" }).click();
  await expect(stage.locator("output")).toHaveText("100%");
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await session.detach();
  await page.setViewportSize(viewport);
}

test("a viewer can inspect a shared screen without leaving the stage or changing the presenter's view", async ({ page, browser, baseURL }) => {
  const presenter = await browser.newPage({ baseURL });
  try {
    await enterRoom(presenter);
    await enterRoom(page, "Alex");
    // Substitute only the OS picker. The video still goes through LiveKit.
    await presenter.evaluate(() => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 1280;
        canvas.height = 720;
        const context = canvas.getContext("2d")!;
        setInterval(() => context.fillRect(0, 0, canvas.width, canvas.height), 100);
        return canvas.captureStream(10);
      };
    });
    // The presenter's controls can fade while the viewer joins. Focus wakes them.
    await presenter.locator("[data-office-controls]").getByRole("button", { name: "Share screen" }).press("Enter");
    const stage = page.locator("[data-stage-featured]");
    const video = stage.locator("video");
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 30000 }).toBeGreaterThan(0);
    const frame = stage.getByRole("group", { name: /^Shared screen\./ });
    const percent = stage.locator("output");
    await frame.hover();
    await page.mouse.wheel(0, -100);
    await expect(percent).toHaveText("125%");
    await stage.getByRole("button", { name: "Zoom in" }).click();
    await expect(percent).toHaveText("150%");
    const box = (await frame.boundingBox())!;
    const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(center.x, center.y);
    await page.mouse.down();
    await page.mouse.move(center.x, center.y - 32, { steps: 4 });
    await page.mouse.up();
    const y = () => video.evaluate((v) => new DOMMatrix(getComputedStyle(v).transform).m42);
    await expect.poll(y).toBeLessThan(0);
    await frame.press("ArrowUp");
    await expect.poll(y).toBeGreaterThan(0);
    await stage.getByRole("button", { name: "Zoom out" }).click();
    await expect(percent).toHaveText("125%");
    const strip = page.locator("[data-stage-strip]");
    await expect(strip).toBeVisible();
    await stage.getByRole("button", { name: "Hide thumbnails" }).click();
    await expect(strip).toBeHidden();
    await expect.poll(async () => (await frame.boundingBox())!.height).toBeGreaterThan(box.height);
    await expect(percent).toHaveText("125%");
    await stage.getByRole("button", { name: "Show thumbnails" }).click();
    await expect(strip).toBeVisible();
    await expect(presenter.locator("[data-stage-featured] video")).toHaveCSS("transform", "none");
    await stage.getByRole("button", { name: "Fit to screen" }).click();
    await expect(percent).toHaveText("100%");
    await expect.poll(y).toBe(0);
    await frame.press("=");
    await expect(percent).toHaveText("125%");
    await frame.press("0");
    await expect(percent).toHaveText("100%");
    await checkTouchGestures(page);
    await frame.click();
    await expect(page.locator("[data-call-grid]")).toBeVisible();
    await page.locator("[data-call-grid]").getByText("Admin", { exact: true }).click();
    const side = page.locator("[data-featured-strip]");
    await expect(side).toBeVisible();
    await page.getByRole("button", { name: "Hide thumbnails" }).press("Enter");
    await expect(side).toBeHidden();
    await page.getByRole("button", { name: "Show thumbnails" }).press("Enter");
    await expect(side).toBeVisible();

    // Exercise the compact layout without adding a room extra to the shared fixture.
    await page.setViewportSize({ width: 1280, height: 480 });
    await page.locator("[data-office-view]").evaluate((view) => {
      const extra = document.createElement("section");
      extra.setAttribute("data-room-extras", "");
      view.append(extra);
    });
    await expect(side).toBeHidden();
    await expect(page.getByRole("button", { name: "Hide thumbnails" })).toBeHidden();
  } finally {
    await presenter.close();
  }
});

/** Each call button that is cut off by the screen's edge or has something else over its middle, by its label. */
const BLOCKED = () => {
  const blocked: string[] = [];
  for (const button of document.querySelectorAll<HTMLElement>("[data-office-controls] button")) {
    const box = button.getBoundingClientRect();
    // Hidden ones (inside LiveKit's closed device menus) are not on screen to press; the named controls are required
    // to be visible above.
    if (box.width === 0 || getComputedStyle(button).visibility === "hidden") continue;
    const label = button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "button";
    if (box.top < 0 || box.left < 0 || box.bottom > window.innerHeight + 0.5 || box.right > window.innerWidth + 0.5) {
      blocked.push(`${label}: off screen`);
      continue;
    }
    // The Next.js badge only exists in development, which these tests run against.
    const badge = [...document.querySelectorAll<HTMLElement>("nextjs-portal")];
    for (const element of badge) element.style.display = "none";
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    for (const element of badge) element.style.display = "";
    if (!top || !button.contains(top)) blocked.push(`${label}: covered by ${top?.closest("[data-chat-launcher]") ? "the Messages button" : top?.tagName.toLowerCase() ?? "nothing"}`);
  }
  return blocked;
};

for (const phone of PHONES) {
  test.describe(`on a ${phone.width}×${phone.height} phone`, () => {
    test.use({ viewport: phone, hasTouch: true, isMobile: true });

    test("every call button is on screen and uncovered", async ({ page }) => {
      await enterRoom(page);
      // The call bar's hand is 1x like the other call buttons; only the badge on a video tile is 2x.
      await expect(page.locator('[data-call-control="raise-hand"] svg')).toHaveCSS("width", "16px");
      await expect(page.locator("[data-chat-launcher]")).toBeVisible();
      // Every control is there and shown, so hiding one cannot pass the check below (found in review).
      const controls = page.locator("[data-office-controls]");
      for (const name of [/^(Unmute|Mute) microphone$/, "Microphone settings", /^Turn (on|off) camera$/, "Camera settings", "Share screen", "Raise your hand", "Leave office"]) {
        await expect(controls.getByRole("button", { name, exact: typeof name === "string" })).toBeVisible();
      }
      expect(await page.evaluate(BLOCKED)).toEqual([]);
      // Scrolled to the top of a room taller than the screen, the buttons still stand at the bottom.
      await page.locator("main").evaluate((main) => main.scrollTo(0, 0));
      expect(await page.evaluate(BLOCKED)).toEqual([]);
    });
  });
}
