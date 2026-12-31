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

async function enterRoom(page: Page, user = "Admin", name?: string) {
  await signIn(page, "/workspace/dev-workspace", user);
  // By name it is somebody's own office, which is walked into from the list: its address alone asks first.
  // Not `exact`: the link also says how many are inside.
  if (name) await page.locator("[data-office-drop]").getByRole("link", { name }).click();
  const room = page.locator('a[href*="/office/"]').first();
  await expect(room).toBeAttached({ timeout: 60_000 });
  if (!name) await page.goto((await room.getAttribute("href")) ?? "/");
  await expect(page.locator("[data-office-controls]")).toBeVisible({ timeout: 60_000 });
}

async function openPetPreview(page: Page) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await signIn(page, "/workspace/dev-workspace");
  await page.getByRole("button", { name: "Settings for Admin’s Office" }).click();
  await page.getByRole("button", { name: "Choose extensions" }).click();
  const catalog = page.locator("[data-extension-catalog]");
  await expect(catalog).toBeVisible();
  const add = catalog.getByRole("button", { name: "Add Romeo" });
  if (await add.isVisible()) await add.click();
  return { catalog, dog: catalog.getByRole("button", { name: "Pet Romeo" }) };
}

// Value: protects=Romeo stands on all four paws; fails_when=the paws float above the
// shadow or the far legs end higher; why_new=the side pose looked perched on bent
// legs; seam=SVG geometry before the first stride; no_claim=individual animation frames
test("Romeo's standing paws meet the same floor as his shadow", async ({ page }) => {
  const { dog } = await openPetPreview(page);
  const { floor, feet } = await dog.evaluate(button => ({
    floor: Number(button.querySelector("svg > ellipse")!.getAttribute("cy")),
    feet: [...button.querySelectorAll<SVGPathElement>(".romeo-leg-fill")].map(path => {
      const box = path.getBBox();
      return box.y + box.height;
    }),
  }));
  expect(feet).toHaveLength(4);
  for (const foot of feet) expect(foot).toBeCloseTo(floor, 1);
});

// Value: protects=Marmalade steps into his own tracks; fails_when=the hind paws
// take short steps far behind the front prints; why_new=the old gait shuffled
// even at full speed; seam=rendered paw positions; no_claim=artwork quality
test("Marmalade's hind paw lands in the print left by the front paw", async ({ page }) => {
  const { catalog } = await openPetPreview(page);
  await catalog.getByRole("button", { name: "Remove Romeo" }).click();
  const add = catalog.getByRole("button", { name: "Add Marmalade" });
  if (await add.isVisible()) await add.click();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const walking = catalog.locator('.extra-marmalade[data-pose="walk"]');
  const printGap = await walking.evaluate(async cat => {
    const [, , hind, front] = cat.querySelectorAll<SVGUseElement>('use[href$="#sock"]');
    // Measure in screen space so sliding along with the body can't pass.
    const view = cat.querySelector("svg")!.getScreenCTM()!;
    // The sock origin is four units above the floor at y=88.
    const ankleY = view.f + 84 * view.d;
    const planted = (paw: SVGUseElement) => {
      const { e, f } = paw.getScreenCTM()!;
      return Math.abs(f - ankleY) < 0.1 ? e : null;
    };
    let frontPrint: number | null = null;
    let lifted = false;
    while (cat.getAttribute("data-pose") === "walk") {
      await new Promise(requestAnimationFrame);
      // Skip the turn out of the seated pose.
      if (Math.abs(cat.getBoundingClientRect().x - view.e) < 7 * view.a) continue;
      const x = planted(hind);
      if (frontPrint === null) frontPrint = planted(front);
      else if (x === null) lifted = true;
      else if (lifted) return Math.abs(x - frontPrint) / view.a;
    }
    throw new Error("No complete step during the walk");
  });
  expect(printGap).toBeLessThan(4);
});

// Value: protects=both pets fit and respond independently in a room draft; fails_when=the cat
// has no artwork, covers Romeo or cannot be petted by keyboard; why_new=two interactive pets
// share the ledge; seam=the real chooser without saving; no_claim=shared room persistence
test("Marmalade responds with reduced motion and can walk beside Romeo when motion is enabled", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  const { catalog, dog } = await openPetPreview(page);
  for (const name of ["Marmalade", "Field mouse", "Potted plant"]) {
    const add = catalog.getByRole("button", { name: `Add ${name}` });
    if (await add.isVisible()) await add.click();
  }
  const cat = catalog.getByRole("button", { name: "Pet Marmalade" });
  await expect(cat).toBeVisible();
  await expect(dog).toBeVisible();
  await expect.poll(() => cat.locator("svg").evaluate(svg =>
    (svg as SVGSVGElement).getBBox().width
  )).toBeGreaterThan(0);
  const left = (await dog.boundingBox())!;
  expect(left.x + left.width).toBeLessThanOrEqual((await cat.boundingBox())!.x);
  await cat.press("Enter");
  await expect(cat).toBeFocused();
  await expect(catalog.getByText("Marmalade purrs.")).toBeAttached();
  await expect(cat).toHaveAttribute("data-pose", "purr");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(cat).toHaveAttribute("data-pose", "sit");
  const start = (await cat.boundingBox())!.x;
  await catalog.locator('.extra-marmalade[data-pose="walk"]').waitFor({ timeout: 10000 });
  await expect.poll(async () => Math.abs((await cat.boundingBox())!.x - start), {
    timeout: 10000,
  }).toBeGreaterThan(12);
  const lane = (await catalog.locator(".extension-slot-marmalade").boundingBox())!;
  const moved = (await cat.boundingBox())!;
  expect(moved.x).toBeGreaterThanOrEqual(lane.x);
  expect(moved.x + moved.width).toBeLessThanOrEqual(lane.x + lane.width);
  await cat.press("Space");
  await expect(cat).toHaveAttribute("data-pose", "purr");
  await catalog.getByRole("button", { name: "Remove Marmalade" }).click();
  await expect(cat).toHaveCount(0);
  await expect(dog).toBeVisible();
});

for (const view of ["room chat", "direct messages"]) {
  test(`scrolling ${view} keeps the header and composer in place beside a taller column`, async ({ page }) => {
    if (view === "room chat") {
      await enterRoom(page);
      await page.locator("[data-chat-office]").click();
    } else {
      await signIn(page, "/workspace/dev-workspace/chat");
      await page.locator("[data-chat-recipient]").first().click();
      // Reserve space for a notice even when the browser has dismissed the push prompt.
      await page.addStyleTag({ content: ".chat-recents::before { content: ''; flex: 0 0 12rem }" });
    }
    const transcript = page.locator(".chat-transcript");
    await expect(transcript).toBeVisible();
    await page.setViewportSize({ width: 1365, height: 320 });
    // Exercise a long history without posting to anyone.
    await page.addStyleTag({ content: ".chat-transcript ol::after { content: ''; display: block; height: 200vh }" });
    await transcript.evaluate(node => { node.scrollTop = 0; });
    await transcript.hover();
    await page.mouse.wheel(0, 3000);
    await expect.poll(() => transcript.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    // A second gesture at the end used to scroll the whole conversation away.
    await page.mouse.wheel(0, 3000);
    await transcript.evaluate(node => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        parent.scrollTop = parent.scrollHeight;
      }
    });
    await expect(page.locator(".chat-thread-header")).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".chat-composer")).toBeInViewport({ ratio: 1 });

    if (view === "room chat") {
      await page.setViewportSize({ width: 900, height: 780 });
      const column = await page.locator("[data-nav-column]").boundingBox();
      await expect.poll(() => page.locator(".chat-panel").evaluate(node => node.getBoundingClientRect().left))
        .toBe(column!.x + column!.width);
    }

    // Simulate a phone keyboard shrinking only the visual viewport. The
    // layout viewport still extends to 844px, behind the keyboard.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".chat-textarea").focus();
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, "height", { configurable: true, value: 385 });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect.poll(() => page.locator(".chat-composer").evaluate(node =>
      Math.round(node.getBoundingClientRect().bottom)
    )).toBe(385);
  });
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

/** The header is one thin line: the room's picture and name at its left end, the toolbar at its right. */
async function expectHeader(page: Page) {
  const [header, name, toolbar, stage] = await Promise.all(["[data-office-header]", "[data-room-name]", "[data-room-toolbar]", "[data-office-stage]"]
    .map(async (part) => (await page.locator(part).boundingBox())!));
  // A little taller on a phone, where the button that opens the menu stands in it.
  expect(header.height).toBeLessThan(page.viewportSize()!.width < 768 ? 60 : 52);
  expect(name.x - header.x).toBeLessThan(110);
  expect(toolbar.x).toBeGreaterThanOrEqual(name.x + name.width);
  expect(header.x + header.width - (toolbar.x + toolbar.width)).toBeLessThan(12);
  expect(stage.y, "nobody's picture is under it").toBeGreaterThanOrEqual(header.y + header.height);
}

test("the room's name and toolbar stay in one thin line at the top, also while a screen is shared", async ({ page, browser, baseURL }) => {
  const presenter = await browser.newPage({ baseURL });
  try {
    // Alex's own room has every button the toolbar can have, the door included.
    await enterRoom(page, "Alex", "Alex’s Office");
    await enterRoom(presenter, "Admin", "Alex’s Office");
    await presenter.evaluate(() => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d")!;
        setInterval(() => context.fillRect(0, 0, canvas.width, canvas.height), 100);
        return canvas.captureStream(10);
      };
    });
    const toolbar = page.locator("[data-room-toolbar]");
    const invite = toolbar.getByRole("button", { name: "Ask someone in" });
    const everyButton = [/^Your door/, "Ask someone in", /^Chat/, "Chikaboom Radio", "Change wallpaper", "Room settings"];
    const expectAll = async () => {
      for (const name of everyButton) await expect(toolbar.getByRole("button", { name })).toBeVisible();
      await expect(toolbar.getByRole("button", { name: /room controls$/ })).toHaveCount(0);
    };
    await expectHeader(page);
    await expectAll();
    await presenter.locator("[data-office-controls]").getByRole("button", { name: "Share screen" }).press("Enter");
    await expect(page.locator("[data-stage-featured] video")).toBeVisible({ timeout: 30_000 });
    await expectHeader(page);
    await expectAll();
    // The call bar fades when nobody moves. This one never does.
    await page.mouse.move(400, 400);
    await expect(page.locator("[data-office-controls]")).toHaveAttribute("data-idle", "", { timeout: 10_000 });
    await expect(toolbar).toHaveCSS("opacity", "1");
    // On the narrowest phone they do not fit beside the name, so they fold, also under an open dialog: its own
    // button is gone when it closes, and the arrow gets the focus.
    await invite.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(toolbar.locator("[data-room-invite]")).toBeHidden();
    await page.keyboard.press("Escape");
    const unfold = toolbar.getByRole("button", { name: "Show room controls" });
    await expect(unfold).toBeFocused();
    await expectHeader(page);
    await unfold.press("Enter");
    for (const name of everyButton) await expect(toolbar.getByRole("button", { name })).toBeVisible();
    await page.mouse.move(160, 300);
    await page.mouse.move(165, 305);
    await expect.poll(() => page.evaluate(BLOCKED)).toEqual([]);
  } finally {
    await presenter.close();
  }
});

/** Each call button that is cut off by the screen's edge or has something else over its middle, by its label. */
const BLOCKED = () => {
  const blocked: string[] = [];
  for (const button of document.querySelectorAll<HTMLElement>("[data-office-controls] button, [data-room-toolbar] button")) {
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
      await expectHeader(page);
      // The optional recording control adds one button to the five in this room.
      const hasRecording = await page.locator("[data-recording-launcher]").count() > 0;
      const unfold = page.getByRole("button", { name: "Show room controls" });
      if (phone.width < (hasRecording ? 424 : 380)) await unfold.click();
      else await expect(unfold).toHaveCount(0);
      if (hasRecording) await expect(page.locator("[data-recording-launcher] button")).toBeVisible();
      for (const name of ["Ask someone in", /^Chat/, "Chikaboom Radio"]) await expect(page.locator("[data-room-toolbar]").getByRole("button", { name })).toBeVisible();
      expect(await page.evaluate(BLOCKED)).toEqual([]);
      // Two bars: the room's at the top, the call's at the bottom.
      const [top, bottom] = await Promise.all([page.locator("[data-room-toolbar]").boundingBox(), controls.boundingBox()]);
      expect(top!.y).toBeLessThan(phone.height / 2);
      expect(Math.abs(bottom!.y + bottom!.height - phone.height)).toBeLessThanOrEqual(1);
      // In a room taller than the screen, both stay where they are when it scrolls.
      // (The stage scrolls inside itself, so a real one is only taller by its header, a notice and the call bar.)
      await page.addStyleTag({ content: "[data-office-stage] { flex: 0 0 100vh !important }" });
      const column = page.locator(".chat-main > :first-child");
      expect(await page.evaluate(BLOCKED)).toEqual([]);
      await column.evaluate(node => { node.scrollTop = node.scrollHeight; });
      expect(await column.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
      expect(await page.evaluate(BLOCKED)).toEqual([]);
    });
  });
}
