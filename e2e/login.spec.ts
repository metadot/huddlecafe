import { expect, test, type Page, type Route } from "@playwright/test";
import { PENDING_KEY, PENDING_MS } from "../src/lib/sign-in-pending";

const address = "alex@example.com";
const login = "/login?redirect=%2Fjoin%2Fteam";
const submit = (page: Page) => page.locator('button[type="submit"]');

test("the email field and submit button stay in view after rotating or resizing", async ({ page }) => {
  await page.goto(login);
  const email = page.getByLabel("Email address");
  // Resize the same tab. WebKit could keep the portrait layout after a
  // height change, leaving the form below the fold in landscape.
  for (const [width, height] of [[820, 870], [820, 640], [390, 844], [667, 375], [320, 568]]) {
    await page.setViewportSize({ width, height });
    await expect(email).toBeInViewport({ ratio: 1 });
    await expect(submit(page)).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.body.scrollWidth)).toBe(width);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await email.focus();
  await expect(page.locator(".login-door")).toHaveCSS("transform", "none");
});

// Intercept the Next server action once the session check has finished. No
// sign-in request should reach an outbox, even on a developer's own server.
function answer(route: Route, result: object) {
  return route.fulfill({
    contentType: "text/x-component",
    body: '0:{"a":"$@1","q":"","i":true,"b":"development"}\n1:' + JSON.stringify(result) + "\n",
  });
}

test("a slow request accepts one submission, resend keeps the invite and change email restores focus", async ({ page }) => {
  await page.goto(login);
  const email = page.getByLabel("Email address");
  await email.fill(address);
  const requests: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/login?*", async route => {
    requests.push(route.request().postData() ?? "");
    await wait;
    await answer(route, { success: true });
  });
  await email.press("Enter");
  await expect(submit(page)).toHaveText("Requesting email…");
  await expect(submit(page)).toBeDisabled();
  await expect(email).not.toBeEditable();
  await page.locator("form").evaluate(form => { (form as HTMLFormElement).requestSubmit(); });
  release();
  const code = page.getByLabel("Huddle Cafe sign-in code");
  await expect(code).toBeFocused();
  await expect(code).toHaveAccessibleDescription(/alex@example.com.*six-digit.*15 minutes/);
  const resend = page.getByRole("button", { name: "Resend email" });
  expect((await resend.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await resend.click();
  await expect(page.getByRole("status")).toContainText("New email requested");
  await expect(code).toBeFocused();
  await page.getByRole("button", { name: "Change email" }).click();
  await expect(email).toHaveValue(address);
  await expect(email).toBeFocused();
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request).toContain(address);
    expect(request).toContain("/join/team");
  }
  expect(await page.evaluate(key => localStorage.getItem(key), PENDING_KEY)).toBeNull();
});

test("resend keeps the original invite after an app restart and never reuses the address for another invite", async ({ page }) => {
  await page.goto(login);
  await page.getByLabel("Email address").fill(address);
  const succeed = (route: Route) => answer(route, { success: true });
  await page.route("**/login?*", succeed);
  await submit(page).click();
  await expect(page.getByLabel("Huddle Cafe sign-in code")).toBeVisible();
  await page.unroute("**/login?*", succeed);

  // Relaunching from the home screen starts at /, not the original invite URL.
  await page.goto("/");
  const resend = page.getByRole("button", { name: "Resend email" });
  await expect(resend).toBeVisible();
  await page.route("**/login?*", succeed);
  const request = page.waitForRequest(r => r.method() === "POST");
  await resend.click();
  expect((await request).postData()).toContain("/join/team");
  await expect(page.getByRole("status")).toContainText("New email requested");
  await page.unroute("**/login?*", succeed);

  await page.goto("/login?redirect=%2Fjoin%2Fanother");
  await expect(page.getByLabel("Email address")).toHaveValue("");
  await expect(resend).toHaveCount(0);

  await page.goto("/");
  await page.getByRole("button", { name: "Change email" }).click();
  await page.getByLabel("Email address").fill("other@example.com");
  const next = page.waitForRequest(r => r.method() === "POST");
  await page.route("**/login?*", succeed);
  await submit(page).click();
  expect((await next).postData()).not.toContain("/join/team");
  expect(await page.evaluate(() => document.cookie)).not.toContain(encodeURIComponent("/join/team"));
});

test("a held-back resend never promises more time for an existing code, even after reload", async ({ page }) => {
  await page.clock.install();
  await page.goto(login);
  await page.getByLabel("Email address").fill(address);
  // The fourth request is held back. It deliberately has the same answer
  // as the first three, so the browser cannot tell if a new code exists.
  const reply = (route: Route) => answer(route, { success: true, message: "Check your email for next steps." });
  await page.route("**/login?*", reply);
  await submit(page).click();
  const code = page.getByLabel("Huddle Cafe sign-in code");
  await expect(code).toHaveAccessibleDescription(/15 minutes left/);
  for (const minutes of [1, 1, 12]) {
    await page.clock.fastForward(minutes * 60_000);
    await page.getByRole("button", { name: "Resend email" }).click();
    await expect(code).toBeFocused();
  }
  await expect(code).not.toHaveAccessibleDescription(/minutes? left/);
  await page.unroute("**/login?*", reply);
  await page.clock.fastForward(4 * 60_000);
  await page.reload();
  await expect(code).toBeEditable();
  await expect(code).toHaveAccessibleDescription(/15 minutes/);
  await expect(code).not.toHaveAccessibleDescription(/minutes? left/);
});

test("interrupted session checks and sends can be retried without losing the invite or address", async ({ page }) => {
  await page.route("**/login?*", route => route.request().method() === "POST" ? route.abort() : route.continue());
  await page.goto(login);
  await expect(page.getByRole("main").getByRole("alert")).toContainText("check your session");
  await page.unroute("**/login?*");
  await page.getByRole("button", { name: "Try again" }).click();
  const email = page.getByLabel("Email address");
  await expect(email).toBeVisible();
  expect(new URL(page.url()).searchParams.get("redirect")).toBe("/join/team");
  await page.route("**/login?*", route => route.abort());
  await email.fill(address);
  await submit(page).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Check your inbox");
  await expect(email).toHaveValue(address);
  await expect(submit(page)).toBeEnabled();
});

test("the installed app leads with the code and handles paste, rejection and local expiry", async ({ browser }) => {
  const page = await browser.newPage({ userAgent: "iPhone", viewport: { width: 320, height: 568 }, hasTouch: true });
  try {
    await page.clock.install();
    await page.addInitScript(({ key, address }) => {
      Object.defineProperty(navigator, "standalone", { value: true });
      localStorage.setItem(key, JSON.stringify({ email: address, at: Date.now() - 13 * 60_000, redirect: "/join/team" }));
    }, { key: PENDING_KEY, address });
    await page.goto(login);
    const code = page.getByLabel("Huddle Cafe sign-in code");
    await expect(code).toHaveAccessibleDescription(/sign in to this app.*2 minutes left/);
    expect(await page.evaluate(() => document.body.scrollWidth)).toBe(320);
    const requests: string[] = [];
    await page.route("**/login?*", route => {
      requests.push(route.request().postData() ?? "");
      return answer(route, { success: false, error: "That code did not work." });
    });
    for (const value of ["12", "1234567"]) {
      await code.fill(value);
      await submit(page).tap();
      await expect(page.getByRole("main").getByRole("alert")).toContainText("six digits");
      await expect(code).toHaveValue(value);
    }
    expect(requests).toHaveLength(0);
    await code.fill("01 23 45");
    await expect(code).toHaveValue("012345");
    await submit(page).tap();
    await expect(page.getByRole("main").getByRole("alert")).toContainText("did not work");
    await expect(code).toHaveValue("012345");
    expect(requests[0]).toContain("012345");
    await page.clock.fastForward(PENDING_MS - 13 * 60_000);
    await expect(submit(page)).toHaveText("Request a new email");
    await expect(code).toHaveCount(0);
    await expect(page.getByText("That code did not work.")).toHaveCount(0);
  } finally {
    await page.close();
  }
});

test("a late session response cannot replace the timeout recovery screen", async ({ page }) => {
  await page.clock.install();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/login?*", async route => {
    if (route.request().method() !== "POST") return route.continue();
    await wait;
    await answer(route, { authenticated: false });
  });
  const checking = page.waitForRequest(request => request.method() === "POST");
  await page.goto(login);
  await checking;
  await page.clock.fastForward(11_000);
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  const response = page.waitForResponse(r => r.request().method() === "POST");
  release();
  await response;
  await expect(retry).toBeVisible();
});
