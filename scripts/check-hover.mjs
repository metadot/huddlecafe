/**
 * Flat hovers, measured against the running app.
 *
 * scripts/check-shape.mjs can only see an element's own classes. A transparent control
 * takes its ground from whichever ancestor last painted one, and that is not something
 * JSX tells you statically: an earlier attempt guessed it from indentation and read a
 * closed sibling's leaf as a parent. Here the ground is a fact, so this reads it.
 *
 * This file is not a runnable check and `pnpm test` does not call it. It exports one
 * expression to evaluate inside a page that is already open, which is how it was used
 * during the design review:
 *
 *   pnpm dev
 *   # then, in a browser driver pointed at the running app:
 *   const probe = (await import("./scripts/check-hover.mjs")).PROBE;
 *   JSON.parse(await page.evaluate(probe));   // [] when no hover is flat
 *
 * Known limits, because it is a probe rather than a checker: it reads the first
 * `hover:bg-<token>` on an element and ignores opacity modifiers like
 * `hover:bg-raised/70`, variant forms like `group-hover:` and `has-[...]:`, and it takes
 * the first ancestor with a non-transparent background as the ground rather than
 * compositing a translucent one over what is beneath it. It finds the plain case, which
 * is the one that kept recurring; it does not prove the absence of the others.
 */
export const PROBE = `(() => {
  const paintedGround = (el) => {
    for (let n = el.parentElement; n; n = n.parentElement) {
      const bg = getComputedStyle(n).backgroundColor;
      if (bg && bg !== "transparent" && !/rgba\\(0, 0, 0, 0\\)/.test(bg)) return bg;
    }
    return getComputedStyle(document.body).backgroundColor;
  };
  const resolve = (token) => {
    const probe = document.createElement("span");
    probe.style.backgroundColor = "var(--" + token + ")";
    document.body.appendChild(probe);
    const value = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return value;
  };
  const cache = {};
  const flat = [];
  for (const el of document.querySelectorAll("[class*='hover:bg-']")) {
    const match = String(el.className).match(/hover:bg-([a-z0-9-]+)(?![\\w/-])/);
    if (!match) continue;
    const token = match[1];
    const hoverColour = (cache[token] ??= resolve(token));
    if (!hoverColour || /rgba\\(0, 0, 0, 0\\)/.test(hoverColour)) continue;
    const own = getComputedStyle(el).backgroundColor;
    const ground = /rgba\\(0, 0, 0, 0\\)/.test(own) ? paintedGround(el) : own;
    if (ground === hoverColour) {
      flat.push({
        token,
        ground,
        text: (el.textContent || "").trim().slice(0, 36),
        cls: String(el.className).slice(0, 70),
      });
    }
  }
  return JSON.stringify(flat, null, 1);
})()`;
