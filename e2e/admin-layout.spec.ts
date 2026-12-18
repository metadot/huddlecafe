import { expect, test, type Page } from "@playwright/test";

/**
 * The /admin page holds at a phone's width, at 200% zoom and from the keyboard alone (9c): one column, the sections
 * in their order, nothing wider than the screen but the firewall rule, which scrolls in its own box, and the drawer
 * button never over a word.
 */

const SECTIONS = ["Calls from your network", "Sign-up access", "Workspace creation", "Accounts"];
// A saved last run whose UDP check failed: the page then shows the firewall rule, the one command block in 0.2.0.
const LAST_RUN = JSON.stringify({
  at: Date.now(),
  result: { url: "wss://livekit.example.org", signal: { status: "pass", ms: 40 }, udp: { status: "fail", port: 7882, reason: "no packets came back" }, tcp: { status: "pass", port: 7881 } },
});

async function openAdmin(page: Page) {
  await page.addInitScript((saved) => window.localStorage.setItem("huddlecafe.connection-test.last", saved), LAST_RUN);
  await page.goto("/login");
  await page.getByRole("button", { name: "Sign in as Admin" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 60_000 });
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Accounts" })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("#calls code")).toHaveText("allow udp 7882 from anywhere");
  // Found in review: measure the page as people use it, with the account rows loaded, not their placeholders.
  await expect(page.locator("[data-account]").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("[data-accounts-loading]")).toHaveCount(0);
}

/**
 * Elements wider than the screen. Found in review: only the firewall rule may scroll sideways, in its own box; any
 * other wide element counts, scroll box or not (the whole page sits in one), and so does the page's scroll area.
 */
const SPILL = () => {
  const width = document.documentElement.clientWidth;
  const rule = document.querySelector("#calls code");
  // The closed drawer (the workspace rail and its column) waits off screen to the left by design.
  const drawer = [...document.querySelectorAll("[data-workspace-rail], [data-nav-column]")];
  const wide = [...document.querySelectorAll("main *")]
    .filter((element) => !drawer.some((node) => node.contains(element)) && !(rule && rule.contains(element) && element !== rule))
    .filter((element) => {
      const box = element.getBoundingClientRect();
      return box.width > 0 && (box.right > width + 1 || box.left < -1);
    })
    .map((element) => `${element.tagName.toLowerCase()} ${(element.textContent ?? "").trim().slice(0, 40)}`);
  const area = document.querySelector("[data-settings-header]")?.nextElementSibling;
  // Found in review: a scroll area that cannot be found is a failure, never a check skipped.
  if (!area) wide.push("the page's scroll area was not found");
  else if (area.scrollWidth > area.clientWidth + 1) wide.push(`the page's scroll area (${area.scrollWidth} > ${area.clientWidth})`);
  return wide;
};

/** Text the drawer button covers: the notices above the page and the page title. */
const UNDER_TOGGLE = () => {
  const toggle = document.querySelector("[data-nav-toggle]");
  if (!toggle || getComputedStyle(toggle).display === "none") return [];
  const button = toggle.getBoundingClientRect();
  return [...document.querySelectorAll("[data-self-onboarding] p, [data-settings-header] h1, [data-settings-header] p")]
    .filter((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return [...range.getClientRects()].some((line) => line.left < button.right && line.right > button.left && line.top < button.bottom && line.bottom > button.top);
    })
    .map((element) => (element.textContent ?? "").trim().slice(0, 40));
};

// Value: protects=the /admin page fits a 320 px phone and a 1280 px window at 200% zoom (640 CSS px): no sideways
// scrolling but the firewall rule's own box, the sections in order, and the drawer button over no word; fails_when=
// a section or the rule widens the page, or the button covers the install notice or the title (it did, at 320 px);
// why_new=9c page layout; seam=a real browser at each width; no_claim=other pages, or a screen reader's reading
for (const [label, width] of [["a 320 px phone", 320], ["a 1280 px window at 200% zoom", 640]] as const) {
  test(`on ${label}, /admin is one column with nothing wider than the screen`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openAdmin(page);
    await expect(page.locator("main h2")).toHaveText(SECTIONS);
    // Found in review: one column means each section starts below the one before, not only in that order.
    const tops = await page.locator("main h2").evaluateAll((headings) => headings.map((heading) => {
      const box = (heading.closest("section") ?? heading).getBoundingClientRect();
      return { top: box.top, bottom: box.bottom };
    }));
    for (let index = 1; index < tops.length; index++) expect(tops[index].top).toBeGreaterThanOrEqual(tops[index - 1].bottom - 1);
    // Found in review: the install notice must be there to be checked. CI's fresh database shows it to the first admin;
    // on a development database where it was dismissed, the report says the check could not run.
    const notice = page.locator("[data-self-onboarding] p").first();
    if (process.env.CI) await expect(notice).toBeVisible();
    else if (!(await notice.isVisible())) test.info().annotations.push({ type: "not checked", description: "the install notice was dismissed on this database, so the drawer button was not checked against it" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await page.evaluate(SPILL)).toEqual([]);
    expect(await page.evaluate(UNDER_TOGGLE)).toEqual([]);
    // The rule scrolls in its own box rather than widening the page.
    const rule = page.locator("#calls code");
    expect(await rule.evaluate((element) => getComputedStyle(element).overflowX)).toBe("auto");
    expect(await rule.evaluate((element) => element.getBoundingClientRect().right <= document.documentElement.clientWidth + 1)).toBe(true);
  });
}

// Value: protects=from the keyboard alone, the connection test comes before the sign-up form and every stop shows
// where focus is; fails_when=the test button is skipped or comes late, or a control takes focus with no visible
// ring; why_new=9c page layout; seam=Tab in a real browser; no_claim=a screen reader's announcements (the PR records
// one VoiceOver pass)
test("from the keyboard alone, the connection test comes first and every stop shows its focus", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openAdmin(page);
  // Found in review: from the top of the page, so the notice's link, its Dismiss button and the Back link count too.
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); window.scrollTo(0, 0); });
  const stops: { name: string; field: string; ring: boolean }[] = [];
  for (let step = 0; step < 40; step++) {
    await page.keyboard.press("Tab");
    stops.push(await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      if (!element || element === document.body) return { name: "", field: "", ring: true };
      // Found in review: a visually hidden radio shows its focus on its label, so the label is what must show it.
      const box = element.getBoundingClientRect();
      const shown = box.width <= 1 || box.height <= 1 ? ((element as HTMLInputElement).labels?.[0] ?? element.closest("label") ?? element) : element;
      const style = getComputedStyle(shown);
      const outline = style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0;
      // Found in review: a label's shadow marks the selected option, not focus, so a label must show an outline.
      const ring = shown !== element ? outline : outline || style.boxShadow !== "none";
      // A radio or a text box has no text of its own: its label names it.
      const label = (element as HTMLInputElement).labels?.[0]?.textContent;
      return { name: (element.getAttribute("aria-label") || label || element.textContent || element.getAttribute("name") || "").trim().slice(0, 40), field: element.getAttribute("name") ?? "", ring };
    }));
  }
  const names = stops.map((stop) => stop.name);
  const test = names.indexOf("Test my connection");
  // Found in review: Tab enters a radio group on its checked option, so the sign-up stop is found by the group's name.
  const signup = stops.findIndex((stop) => stop.field === "signupPolicy");
  expect(test, names.join(" | ")).toBeGreaterThanOrEqual(0);
  expect(signup, names.join(" | ")).toBeGreaterThanOrEqual(0);
  expect(test).toBeLessThan(signup);
  expect(stops.filter((stop) => stop.name && !stop.ring).map((stop) => stop.name)).toEqual([]);
});
