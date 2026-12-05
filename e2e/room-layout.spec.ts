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

async function enterRoom(page: Page) {
  await page.goto("/login");
  await page.getByRole("button", { name: "Log in as Admin" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 60_000 });
  await page.goto("/workspace/dev-workspace");
  const room = page.locator('a[href*="/office/"]').first();
  await expect(room).toBeAttached({ timeout: 60_000 });
  await page.goto((await room.getAttribute("href")) ?? "/");
  await expect(page.locator("[data-office-controls]")).toBeVisible({ timeout: 60_000 });
}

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
