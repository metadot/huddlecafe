import { expect, test, type Page } from "@playwright/test";
import { stations } from "../src/lib/room-radio/catalog";

// A minute of test audio for the browser decoder. No automated listener should
// disclose its IP to a broadcaster or rely on a third party being online.
const toneAmplitude = 12000;
function testBroadcast(hz: number, secondsOfTone = 60, channelAt?: (seconds: number) => 0 | 1 | null) {
  const samples = 8000 * 60;
  const channels = channelAt ? 2 : 1;
  const frameBytes = channels * 2;
  const bytes = samples * frameBytes;
  const body = Buffer.alloc(44 + bytes);
  body.write("RIFF");
  body.writeUInt32LE(36 + bytes, 4);
  body.write("WAVEfmt ", 8);
  body.writeUInt32LE(16, 16);
  body.writeUInt16LE(1, 20);
  body.writeUInt16LE(channels, 22);
  body.writeUInt32LE(8000, 24);
  body.writeUInt32LE(8000 * frameBytes, 28);
  body.writeUInt16LE(frameBytes, 32);
  body.writeUInt16LE(16, 34);
  body.write("data", 36);
  body.writeUInt32LE(bytes, 40);
  for (let i = 0; i < secondsOfTone * 8000; i++) {
    const channel = channelAt ? channelAt(i / 8000) : 0;
    if (channel !== null) {
      const sample = Math.round(toneAmplitude * Math.sin(2 * Math.PI * hz * i / 8000));
      body.writeInt16LE(sample, 44 + i * frameBytes + channel * 2);
    }
  }
  return body;
}

const player = (p: Page) => p.getByRole("region", { name: "Chikaboom Radio" });
const button = (p: Page, name: string | RegExp) =>
  player(p).getByRole("button", { name, exact: typeof name === "string" });
// Read the displayed columns. A timer that waves preset heights cannot pass
// the two frequency checks or the silence in a still-playing broadcast.
function expectPeak(p: Page, band: number) {
  return expect.poll(() => player(p).locator("[data-radio-bars] > span").evaluateAll(columns => {
    if (columns.length !== 24) return -2;
    const heights = columns.map(column => column.getBoundingClientRect().height);
    const peak = Math.max(...heights);
    return peak === 0 ? -1 : heights.indexOf(peak);
  }), { timeout: 12_000 }).toBe(band);
}
const theater = "/workspace/dev-workspace/office/dev-office-1";
const toneHz = new Map<string, number>([[stations[2].stream, 2000], [stations[3].stream, 63]]);

async function broadcasts(page: Page, titles = new Map<string, string>()) {
  // Somebody who keeps the full player open. Left alone it waits behind the
  // toolbar's Radio button (tests/room-radio.test.mjs).
  await page.addInitScript(() => {
    const key = "huddlecafe.radio.layout";
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ mode: "full", position: null }));
  });
  const requests: string[] = [];
  await page.route(url => stations.some(s => s.stream === url.href), route => {
    const url = route.request().url();
    requests.push(url);
    const hz = toneHz.get(url) ?? 220;
    return route.fulfill({
      contentType: "audio/wav", body: testBroadcast(hz, url === stations[0].stream ? 6 : 60),
      headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
    });
  });
  await page.route("**/api/radio/*/now-playing", route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2);
    return route.fulfill({ json: { track: titles.get(id ?? "") ?? "Test artist · " + id } });
  });
  return requests;
}

async function login(page: Page, account: string) {
  await page.goto("/login?redirect=/workspace/dev-workspace");
  await page.getByRole("button", { name: "Sign in as " + account }).click();
  await page.waitForURL("**/workspace/dev-workspace", { timeout: 60_000 });
}

async function enterTheater(page: Page, account: string) {
  await login(page, account);
  // Walk in through the actual link, as a caller does. The listener never
  // needs to open the radio or click a playback control to receive room Play.
  await page.locator(`[data-room-directory] a[href="${theater}"]`).click();
  await expect(player(page)).toBeVisible({ timeout: 30_000 });
}

/** Whether every key in the big radio's title bar is on one row, with none past its edge. */
const keysFit = (page: Page) => player(page).locator(".radio-titlebar").evaluate(bar => {
  const tops = [...bar.querySelectorAll(".radio-key")].map(key => key.getBoundingClientRect().top);
  return Math.max(...tops) - Math.min(...tops) < 2 && bar.scrollWidth <= bar.clientWidth;
});

test("the directory shows a static on-air sign and never opens a stream", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const outside = await broadcasts(page);
  await login(page, "Admin");
  const link = page.getByRole("link", { name: "Go into your own room" });
  const card = page.getByRole("listitem").filter({ has: link });
  const href = await link.getAttribute("href");
  if (!href) throw new Error("Missing personal office link");
  const row = page.locator(`[data-office-drop] a[href="${href}"]`);
  const room = await page.context().newPage();
  await broadcasts(room);
  try {
    await room.goto(href);
    await button(room, "Play radio for everyone").click();
    await expect(player(room).getByText("Listening", { exact: true })).toBeVisible();
    await expectPeak(room, 6);
    await room.emulateMedia({ reducedMotion: "reduce" });
    await expectPeak(room, -1);
    await room.emulateMedia({ reducedMotion: "no-preference" });
    await expectPeak(room, 6);
    await expectPeak(room, -1); // the 220 Hz tone ended, the decoder is still playing
    await expect(player(room).getByText("Listening", { exact: true })).toBeVisible();
    await button(room, "Stop listening").click();
    await expectPeak(room, -1);
    await page.bringToFront();
    const icon = { name: "Chikaboom Radio is on" };
    await expect(row.getByRole("img", icon)).toBeVisible({ timeout: 12_000 });
    await expect(card.getByRole("img", icon).locator("span").first()).toHaveCSS("animation-name", "none");
    expect(outside).toEqual([]);
    await room.bringToFront();
    await button(room, "Stop radio for everyone").click();
    await expect(button(room, "Play radio for everyone")).toBeVisible();
  } finally {
    await room.close();
  }
  await page.bringToFront();
  await expect(row.locator("[data-radio-bars]")).toHaveCount(0, { timeout: 12_000 });
  await expect(card.locator("[data-radio-bars]")).toHaveCount(0);
});

test("a guest can see how radio listening connects in someone else’s office", async ({ page }) => {
  await broadcasts(page);
  await login(page, "Admin");
  const office = page.locator("[data-office-drop]").getByRole("link", { name: "Alex’s Office", exact: true });
  await office.click();
  const radio = player(page);
  await expect(radio.getByText(/only Alex can tune/i)).toBeVisible({ timeout: 30_000 });
  await expect(radio.getByText(/broadcaster can see your IP address/i)).toBeVisible();
  await expect(radio).toHaveAccessibleDescription(/IP address.*muted/i);
  await expect(button(page, /Choose room station/)).toHaveCount(0);
});

test("one room transport reaches both browsers, with local mute, live titles and a shared stop", async ({ browser, page }) => {
  const alex = await browser.newPage({ viewport: { width: 320, height: 568 }, hasTouch: true });
  const titles = new Map<string, string>();
  const requests = await Promise.all([broadcasts(page, titles), broadcasts(alex, titles)]);
  try {
    await enterTheater(page, "Admin");
    await enterTheater(alex, "Alex");
    await expect(button(page, "Player skin, Silver Hi-Fi")).toBeVisible();
    await button(page, "Preset 3, Radio.Fish").click();
    await expect(button(page, /Choose room station, Radio.Fish/)).toBeVisible();
    await button(page, /Choose room station/).click();
    await page.getByRole("menuitemradio", { name: /Jazz FM/ }).click();
    await expect(button(page, /Choose room station, Jazz FM/)).toBeFocused();
    expect(requests).toEqual([[], []]);
    await button(page, "Play radio for everyone").click();
    for (const [index, p] of [page, alex].entries()) {
      await expect(player(p).getByText("Listening", { exact: true })).toBeVisible({ timeout: 12_000 });
      await expect(player(p).getByText("Test artist · jazz-fm")).toBeVisible();
      expect(requests[index]).toContain(stations[1].stream);
      await expectPeak(p, 6);
    }
    expect(await player(alex).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await button(alex, "Equalizer").click();
    const phoneEq = alex.getByRole("dialog", { name: "Your equalizer" });
    const phonePreset = phoneEq.getByRole("combobox", { name: "Equalizer preset" });
    await expect(phonePreset).toHaveValue("Loudness");
    await expect(phoneEq.getByRole("slider", { name: "63 Hz", exact: true })).toHaveValue("4");
    await expect(phoneEq.getByRole("button", { name: "Loudness" })).toHaveCount(0);
    await phonePreset.selectOption("Warm");
    await button(page, "Equalizer").click();
    await expect(player(page).getByRole("combobox", { name: "Equalizer preset" })).toHaveValue("Loudness");
    await button(page, "Equalizer").click();
    await phoneEq.getByRole("button", { name: "Close", exact: true }).click();
    await button(alex, "Mute radio for me").click();
    await expectPeak(alex, -1);
    await expectPeak(page, 6);
    // Songs change even when nobody touches the dial or a caller is muted.
    titles.set("jazz-fm", "Next artist · Next song");
    for (const p of [page, alex]) {
      await expect(player(p).getByText("Next artist · Next song")).toBeVisible({ timeout: 26_000 });
    }
    await button(page, "Next station").click();
    for (const [index, p] of [page, alex].entries()) {
      await expect(player(p).getByText("Test artist · radio-fish")).toBeVisible();
      expect(requests[index]).toContain(stations[2].stream);
    }
    await expectPeak(alex, -1);
    await expectPeak(page, 15);
    await button(alex, "Unmute radio for me").click();
    await expectPeak(alex, 15);

    // A late arrival gets the live station on entry; it takes no radio click.
    await alex.getByRole("button", { name: "Leave office", exact: true }).click();
    await alex.locator(`[data-room-directory] a[href="${theater}"]`).click();
    await expect(player(alex).getByText("Listening", { exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(player(alex).getByText("Test artist · radio-fish")).toBeVisible();

    await button(page, "Stop radio for everyone").click();
    for (const p of [page, alex]) {
      await expect(player(p).getByText("Off", { exact: true })).toBeVisible({ timeout: 10_000 });
      await expectPeak(p, -1);
      await expect(player(p).locator("[data-radio-track]")).toHaveCount(0);
    }
  } finally {
    await alex.close();
  }
});

test("a listener can hear EQ changes with the meter still, bypass them and keep their skin and curve", async ({ page }) => {
  type MeterWindow = Window & { radioOutput?: AnalyserNode };
  // Observe the final node connected to the speakers, independently of the painted graph.
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: Parameters<typeof connect>) {
      const result = Reflect.apply(connect, this, args);
      if (this instanceof AnalyserNode && Object.is(args[0], this.context.destination)) {
        (window as MeterWindow).radioOutput = this;
      }
      return result;
    } as typeof connect;
  });
  const level = () => page.evaluate(() => {
    const output = (window as MeterWindow).radioOutput;
    if (!output) return 0;
    const samples = new Float32Array(output.fftSize);
    output.getFloatTimeDomainData(samples);
    return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
  });
  const flat = toneAmplitude / 32768 * 0.25 / Math.SQRT2;
  const expectGain = (factor: number, tolerance = 0.06) => expect.poll(
    async () => Math.abs(await level() / flat - factor),
    { timeout: 8000, message: `Speaker amplitude should reach ${factor}× the flat 63 Hz tone` }
  ).toBeLessThan(tolerance);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const streams = await broadcasts(page);
  await login(page, "Admin");
  await page.getByRole("link", { name: "Go into your own room" }).click();
  await button(page, /Choose room station/).click();
  await page.getByRole("menuitemradio", { name: /9128\.live/ }).click();
  await expect(button(page, /^(Play|Stop) radio for everyone$/)).toBeVisible();
  await button(page, "Equalizer").click();
  const preset = player(page).getByRole("combobox", { name: "Equalizer preset" });
  const bands = player(page).getByRole("slider", { name: /^\d+ k?Hz$/ });
  const expectBands = (values: number[]) => expect.poll(() => bands.evaluateAll(inputs =>
    inputs.map(input => (input as HTMLInputElement).valueAsNumber))).toEqual(values);
  const defaultBands = [5, 4, 3, 1, 0, 0, 0, 1, 2, 2];
  await expect(preset).toHaveValue("Loudness");
  await expectBands(defaultBands);
  await expect(preset.getByRole("option", { name: "Custom", exact: true })).toHaveCount(0);
  await expect(button(page, "Loudness")).toHaveCount(0);
  const play = button(page, "Play radio for everyone");
  if (await play.isVisible()) await play.click();
  await expect(player(page).getByText(/^(Bass|Treble)$/)).toHaveCount(0);
  // The overlapping 31, 63 and 125 Hz bands lift the 63 Hz tone by about 4.9 dB.
  await expectGain(1.76, 0.08);
  const beforeInterruption = streams.length;
  await page.evaluate(() => ((window as MeterWindow).radioOutput!.context as AudioContext).suspend());
  const resumeAudio = button(page, "Resume listening");
  await expect(resumeAudio).toBeVisible();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(resumeAudio).toHaveCount(0);
  await expectGain(1.76, 0.08);
  expect(streams).toHaveLength(beforeInterruption);
  await expectPeak(page, -1);
  await button(page, "Bypass equalizer").click();
  await expectGain(1);
  await expect(preset).toHaveValue("Loudness");
  await button(page, "Bypass equalizer").click();
  await expectGain(1.76, 0.08);
  await preset.selectOption("Flat");
  await expectBands(Array(10).fill(0));
  await expectGain(1);
  await preset.selectOption("Loudness");
  await expectBands(defaultBands);
  await expectGain(1.76, 0.08);
  const preamp = player(page).getByRole("slider", { name: "Equalizer preamp" });
  await preamp.press("ArrowLeft");
  await expect(preset).toHaveValue("Custom");
  await expect(preset.locator("option:checked")).toHaveText("Custom");
  await expectBands(defaultBands);
  await expectGain(1.76 * 10 ** (-1 / 20)); // Custom keeps the curve under the edited preamp.
  await preset.selectOption("Loudness");
  await expect(preamp).toHaveValue("0");
  await expectGain(1.76, 0.08);
  await preset.selectOption("Custom");
  await expect(preamp).toHaveValue("-1");
  await preamp.press("ArrowRight");
  await expect(preset).toHaveValue("Custom");
  await expectGain(1.76, 0.08);
  await preset.selectOption("Flat");
  await expect(preamp).toHaveValue("0");
  const band = player(page).getByRole("slider", { name: "63 Hz", exact: true });
  await band.press("End");
  await expectGain(3.98, 0.17);
  await band.press("Home");
  await expect(band).toHaveValue("-12");
  await expect(preset).toHaveValue("Custom");
  // A 12 dB cut leaves about a quarter of the original tone amplitude.
  await expectGain(0.25);
  await button(page, "Equalizer").click();
  await expectGain(0.25);
  await button(page, "Equalizer").click();
  await button(page, "Bypass equalizer").click();
  await expectGain(1);
  await expect(band).toHaveValue("-12");
  await preset.selectOption("Flat");
  await expect(band).toHaveValue("0");
  await preamp.press("Home");
  await expectGain(0.25);
  await preset.selectOption("Loudness");
  const connections = streams.length;
  const volume = player(page).getByRole("slider", { name: "Your radio volume" });
  const dial = await volume.boundingBox();
  if (!dial) throw new Error("Volume dial missing");
  await volume.press("End");
  await expectBands(Array(10).fill(0));
  await volume.click({ position: { x: dial.width / 2, y: 4 } });
  await expect(volume).toHaveValue("50");
  await expectBands([3, 3, 2, 1, 0, 0, 0, 1, 1, 2]);
  await expect(preset).toHaveValue("Loudness");
  await volume.press("ArrowRight");
  await expect(volume).toHaveValue("51");
  await preset.selectOption("Bright");
  for (const skin of ["Clear Shell", "Jackie Chan", "Midnight Drive"]) {
    await button(page, /Player skin/).click();
    await page.getByRole("menuitemradio", { name: skin, exact: true }).click();
    await expect(button(page, "Player skin, " + skin)).toBeVisible();
    await expect(volume).toHaveValue("51");
    await expect(preset).toHaveValue("Bright");
    await expect(player(page).getByText("Listening", { exact: true })).toBeVisible();
    expect(streams.length).toBe(connections);
  }
  await button(page, /Player skin/).click();
  await page.getByRole("menuitemradio", { name: "Minimal" }).click();
  await expect(player(page)).toHaveAttribute("data-radio-skin", "minimal");
  await button(page, "Stop radio for everyone").click();
  await expect(button(page, "Play radio for everyone")).toBeVisible();
  await page.reload();
  await expect(player(page)).toHaveAttribute("data-radio-skin", "minimal");
  await button(page, "Equalizer").click();
  await expect(preset).toHaveValue("Bright");
  await preset.selectOption("Custom");
  await expect(preamp).toHaveValue("-12");
  await page.setViewportSize({ width: 320, height: 568 });
  const phoneEq = page.getByRole("dialog", { name: "Your equalizer" });
  await phoneEq.getByRole("slider", { name: "16 kHz", exact: true }).click();
  expect(await phoneEq.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(button(page, "Equalizer")).toBeFocused();
  expect(await keysFit(page), "the keys share a row inside the bar").toBe(true);
});

test("Studio VU follows the left and right audio, silence and the listener's volume", async ({ page }) => {
  const streams = await broadcasts(page);
  // The station stays on air as its test tone moves left, then right, then goes silent.
  const pan = [0, 1, null] as const;
  const stereo = testBroadcast(1000, 60, seconds => pan[Math.floor(seconds / 3) % pan.length]);
  await page.route(stations[1].stream, route => route.fulfill({
    contentType: "audio/wav", body: stereo, headers: { "Access-Control-Allow-Origin": "*" },
  }));
  await login(page, "Alex");
  await page.getByRole("link", { name: "Go into your own room" }).press("Enter");
  await button(page, /Player skin/).click();
  const skin = page.getByRole("menuitemradio", { name: "Studio VU", exact: true });
  await expect(skin).toBeVisible();
  await skin.click();
  const meters = player(page).getByRole("img", { name: "Stereo VU meters" });
  await expect(meters).toBeVisible();
  const angles = () => meters.locator(".radio-vu-needle").evaluateAll(needles => needles.map(needle => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(needle).transform);
    return Math.atan2(matrix.b, matrix.a) * 180 / Math.PI;
  }));
  const expectNeedles = (left: "up" | "rest", right: "up" | "rest") => expect.poll(async () =>
    (await angles()).map(angle => angle < -44 ? "rest" : angle > -12 ? "up" : "moving"),
    { timeout: 10_000 }).toEqual([left, right]);
  await button(page, "Preset 2, Jazz FM").click();
  await button(page, "Play radio for everyone").click();
  await expect(player(page).getByText("Listening", { exact: true })).toBeVisible();
  await expectNeedles("up", "rest");
  await expectNeedles("rest", "up");
  await expectNeedles("rest", "rest");
  await expect(player(page).getByText("Listening", { exact: true })).toBeVisible();

  await button(page, "Next station").click(); // mono broadcast feeds both speakers
  await expectNeedles("up", "up");
  await button(page, "Switch to mini player").click();
  await expect(meters).toBeVisible();
  await expectNeedles("up", "up");
  await button(page, "Expand radio").click();
  const volume = player(page).getByRole("slider", { name: "Your radio volume" });
  await volume.press("Home");
  await expectNeedles("rest", "rest");
  await volume.press("End");
  await expect.poll(angles).toEqual([expect.closeTo(45, 0), expect.closeTo(45, 0)]);
  const connections = streams.length;
  await button(page, /Player skin/).click();
  await page.getByRole("menuitemradio", { name: "Silver Hi-Fi" }).click();
  await expect.poll(() => player(page).locator("[data-radio-bars] > span").evaluateAll(bars =>
    bars.some(bar => bar.getBoundingClientRect().height > 0))).toBe(true);
  await button(page, /Player skin/).click();
  await skin.click();
  await expectNeedles("up", "up");
  expect(streams.length).toBe(connections);
  await button(page, "Mute radio for me").click();
  await expectNeedles("rest", "rest");
  await button(page, "Unmute radio for me").click();
  await expectNeedles("up", "up");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expectNeedles("rest", "rest");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expectNeedles("up", "up");
  await button(page, "Stop radio for everyone").click();
  await expectNeedles("rest", "rest");
  await page.reload();
  await expect(button(page, "Player skin, Studio VU")).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(meters).toBeVisible();
  expect(await player(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await player(page).locator(".radio-titlebar button").evaluateAll(keys =>
    keys.every(key => key.scrollWidth <= key.clientWidth)), "the Skin and EQ labels fit inside their keys").toBe(true);
});

test("the amp can close, reopen and float while the same broadcast keeps playing", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const streams = await broadcasts(page);
  await login(page, "Admin");
  await page.locator('[data-room-directory] a[href="/workspace/dev-workspace/office/dev-office-2"]').click();
  const minimize = button(page, "Switch to mini player");
  await expect(player(page)).toBeVisible({ timeout: 30_000 });
  await expect(minimize).toHaveText("");
  await expect(minimize.locator("svg")).toBeVisible();
  await minimize.click();
  await button(page, /Choose room station/).click();
  await page.getByRole("menuitemradio", { name: /Jazz FM/ }).click();
  await button(page, "Play radio for everyone").click();
  await expectPeak(page, 6);
  await button(page, "Expand radio").click();
  await button(page, "Equalizer").click();
  const preset = player(page).getByRole("combobox", { name: "Equalizer preset" });
  await preset.selectOption("Warm");
  await minimize.click();

  const mini = player(page);
  const expand = button(page, "Expand radio");
  const grip = button(page, "Move mini player");
  await expect(expand).toBeFocused();
  await expect(mini).toHaveCSS("position", "fixed");
  await expect(mini.getByText("Test artist · jazz-fm")).toBeVisible();
  await expectPeak(page, 6);
  const start = (await mini.boundingBox())!;
  const handle = (await grip.boundingBox())!;
  expect(start.width).toBeLessThan(380);
  expect(start.height).toBeLessThan(130);
  const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 130 - start.x, y + 180 - start.y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await mini.boundingBox())!.x)).toBeCloseTo(130, -1);
  await expect.poll(async () => Math.round((await mini.boundingBox())!.y)).toBeCloseTo(180, -1);
  await grip.press("ArrowRight");
  const placed = (await mini.boundingBox())!;
  expect(placed.x).toBeGreaterThan(130);
  await button(page, "Mute radio for me").click();
  await expectPeak(page, -1);
  await button(page, "Unmute radio for me").click();
  await expand.click();
  await expect(minimize).toBeFocused();
  await expect(preset).toHaveValue("Warm");
  await button(page, "Close radio").click();
  const open = page.locator("[data-room-toolbar]").getByRole("button", { name: "Chikaboom Radio", exact: true });
  await expect(open).toBeFocused();
  await expect(open.locator("svg")).toBeVisible();
  await expect(mini).toHaveCount(0);
  await open.press("Enter");
  await expect(minimize).toBeFocused();
  await expectPeak(page, 6);
  // Its button stays in the toolbar, so nothing there moves, and closes it too.
  await expect(open).toHaveAttribute("aria-expanded", "true");
  await open.click();
  await expect(minimize).toHaveCount(0);
  await expect(open).toBeFocused();
  await open.click();
  await expectPeak(page, 6);
  expect(streams).toEqual([stations[1].stream]);
  await minimize.click();
  await expect.poll(async () => Math.round((await mini.boundingBox())!.x)).toBe(Math.round(placed.x));
  await expect.poll(async () => Math.round((await mini.boundingBox())!.y)).toBe(Math.round(placed.y));
  await button(page, "Stop listening").click();
  await expectPeak(page, -1);
  await expect(button(page, "Stop radio for everyone")).toBeEnabled();
  await button(page, "Listen").click();
  await expectPeak(page, 6);
  await button(page, "Stop radio for everyone").click();
  await expect(button(page, "Play radio for everyone")).toBeVisible();
  await button(page, "Close radio").click();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.reload();
  await page.getByRole("button", { name: "Show room controls" }).click({ timeout: 30_000 });
  await expect(open).toBeVisible();
  await expect(open.locator("svg")).toBeVisible();
  await open.click();
  await expect(minimize).toBeVisible();
});

/** Where the player is, in whole pixels. Not by its role: an open menu hides the rest of the page from those. */
const at = async (page: Page) => {
  const box = (await page.locator("section[data-room-radio]").boundingBox())!;
  return { x: Math.round(box.x), y: Math.round(box.y) };
};

test("the big radio is dragged out of the room by its title bar, remembered, and put back", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const streams = await broadcasts(page);
  await enterTheater(page, "Admin");
  await expect(button(page, "Switch to mini player")).toBeVisible({ timeout: 30_000 });
  const stage = page.locator("[data-office-stage]");
  const grip = button(page, "Move radio");
  const home = await at(page);
  const below = (await stage.boundingBox())!.y;
  expect(below, "it starts above the room, covering nobody").toBeGreaterThan(home.y);
  // A click on the bar is not a drag.
  const title = player(page).getByRole("heading", { name: "Chikaboom Radio" });
  await title.click();
  await expect(player(page)).not.toHaveCSS("position", "fixed");

  const bar = (await title.boundingBox())!;
  const from = { x: bar.x + bar.width / 2, y: bar.y + bar.height / 2 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 60, from.y + 150, { steps: 6 });
  await expect(player(page), "it lifts out while the button is still down").toHaveCSS("position", "fixed");
  await page.mouse.move(from.x + 90, from.y + 320, { steps: 6 });
  await page.mouse.up();
  const placed = await at(page);
  expect(placed.y - home.y).toBeGreaterThan(300);
  expect((await stage.boundingBox())!.y, "the room gets the space back").toBeLessThan(below);
  // Letting go ends it.
  await page.mouse.move(400, 300);
  expect(await at(page)).toEqual(placed);
  // So does letting go where the page can't see it: the next move arrives with no button down.
  const held = (await title.boundingBox())!;
  await page.mouse.move(held.x + 20, held.y + 5);
  await page.mouse.down();
  await page.mouse.move(held.x + 60, held.y - 35, { steps: 4 });
  const lost = await at(page);
  expect(lost).not.toEqual(placed);
  await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, isPrimary: true, buttons: 0, clientX: 300, clientY: 200 })));
  await page.mouse.move(400, 300, { steps: 2 });
  expect(await at(page)).toEqual(lost);
  await page.mouse.up();
  expect(await at(page)).toEqual(lost);
  // The menus belong to the bar for React, but pressing in one does not drag the radio.
  await button(page, /Player skin/).click();
  const skin = (await page.getByRole("menuitemradio", { name: "Minimal", exact: true }).boundingBox())!;
  await page.mouse.move(skin.x + 20, skin.y + 10);
  await page.mouse.down();
  await page.mouse.move(skin.x + 60, skin.y + 40, { steps: 4 });
  expect(await at(page)).toEqual(lost);
  await page.mouse.up();
  await page.keyboard.press("Escape");

  // The small one has a place of its own.
  await button(page, "Switch to mini player").click();
  await button(page, "Expand radio").click();
  await expect.poll(() => at(page)).toEqual(lost);
  await page.reload();
  await expect(grip).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => at(page)).toEqual(lost);

  await button(page, "Put radio back in the room").click();
  await expect(player(page)).not.toHaveCSS("position", "fixed");
  expect(await at(page)).toEqual(home);
  await expect(button(page, "Put radio back in the room")).toHaveCount(0);
  await expect(button(page, "Switch to mini player")).toBeFocused();
  // From the keyboard too, and the focus stays on the grip.
  await grip.focus();
  await grip.press("ArrowDown");
  await expect(player(page)).toHaveCSS("position", "fixed");
  await expect(grip).toBeFocused();
  await grip.press("ArrowDown");
  expect((await at(page)).y - home.y).toBe(32);
  expect(streams.length, "no second stream was opened").toBeLessThanOrEqual(2);
});

test.describe("room radio on a touch screen", () => {
  test.use({ viewport: { width: 600, height: 800 }, hasTouch: true });

  test("dragging the mini player by touch leaves its controls available after a resize", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await broadcasts(page);
    await enterTheater(page, "Alex");
    await expect(button(page, "Switch to mini player")).toBeVisible();
    await button(page, "Switch to mini player").tap();
    const messages = page.locator("[data-chat-launcher]");
    await expect(messages).toBeVisible();
    await button(page, /^(Stay silent|Stop listening)$/).tap();
    await button(page, /^(Listen along|Listen)$/).tap();
    const miniBox = (await player(page).boundingBox())!;
    const messagesBox = (await messages.boundingBox())!;
    expect(miniBox.y + miniBox.height).toBeLessThan(messagesBox.y);
    await page.setViewportSize({ width: 600, height: 800 });
    const grip = button(page, "Move mini player");
    const bounds = (await grip.boundingBox())!;
    const from = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 560, y: 48 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(async () => (await player(page).boundingBox())!.y).toBeLessThan(70);
    await page.setViewportSize({ width: 320, height: 568 });
    const fits = () => player(page).evaluate(node => {
      const r = node.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && node.scrollWidth <= node.clientWidth;
    });
    await expect.poll(fits).toBe(true);
    await page.reload();
    await expect(grip).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await player(page).boundingBox())!.y).toBeLessThan(70);
    await expect.poll(fits).toBe(true);
    await button(page, "Expand radio").tap();
    await expect(button(page, "Equalizer")).toBeVisible();
    await expect.poll(fits).toBe(true);
    // Finger-sized keys share one row, inside the bar, whether the player is docked or has been moved.
    for (const moved of [false, true]) {
      if (moved) await button(page, "Move radio").press("ArrowDown");
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 640 });
        for (const skin of ["Studio VU", "Minimal"]) {
          await button(page, /Player skin/).tap();
          await page.getByRole("menuitemradio", { name: skin, exact: true }).tap();
          await expect.poll(() => keysFit(page), `${skin} at ${width}px${moved ? ", moved" : ""}`).toBe(true);
        }
      }
    }
  });

  test("the big radio is dragged by touch", async ({ page }) => {
    await broadcasts(page);
    await enterTheater(page, "Alex");
    await expect(button(page, "Move radio")).toBeVisible({ timeout: 30_000 });
    const home = await at(page);
    const bar = (await player(page).getByRole("heading", { name: "Chikaboom Radio" }).boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: string, dy?: number) => cdp.send("Input.dispatchTouchEvent", {
      type: type as "touchStart", touchPoints: dy === undefined ? [] : [{ x: bar.x + 20, y: bar.y + 10 + dy }],
    });
    await touch("touchStart", 0);
    for (const dy of [20, 80, 140, 200]) await touch("touchMove", dy);
    await touch("touchEnd");
    await expect(player(page)).toHaveCSS("position", "fixed");
    await expect.poll(async () => Math.abs((await at(page)).y - home.y - 200)).toBeLessThan(3);
  });

  test("the transport and five preset keys have separate touch targets", async ({ page }) => {
    await broadcasts(page);
    await enterTheater(page, "Admin");
    for (const name of ["Jackie Chan", "Midnight Drive"]) {
      await button(page, /Player skin/).click();
      await page.getByRole("menuitemradio", { name, exact: true }).click();
      const [transport, presets] = await Promise.all(["Room playback", "Station presets"].map(group =>
        player(page).getByRole("group", { name: group }).boundingBox()));
      if (!transport || !presets) throw new Error(name + " is missing station controls");
      expect(transport.y + transport.height <= presets.y || transport.x + transport.width <= presets.x,
        name + " transport overlaps its preset keys").toBe(true);
      await button(page, "Preset 2, Jazz FM").click();
      await expect(button(page, "Choose room station, Jazz FM")).toBeVisible();
    }
    await page.reload();
    await expect(button(page, "Player skin, Midnight Drive")).toBeVisible();
  });
});
