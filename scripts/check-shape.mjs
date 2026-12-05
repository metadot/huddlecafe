/**
 * The shape and palette rules from DESIGN.md, enforced.
 *
 * check-themes.mjs guarantees a theme's colours can carry text. This one guarantees the
 * components actually use them, and that corners stay on the scale. Both run in
 * `pnpm test`, because every rule here is one that had already rotted once: the audit
 * found 24 arbitrary radii, 14 bare `rounded` (Tailwind's own 4px, rendering beside
 * everything else's 2px) and 380 raw palette classes living alongside a token set that
 * was supposed to have replaced them.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("../src/", import.meta.url).pathname;

const RULES = [
  {
    id: "arbitrary-radius",
    // rounded-[10px] and friends bypass the scale entirely
    re: /\brounded(?:-[trbl]{1,2})?-\[[^\]]+\]/g,
    why: "arbitrary radius; use rounded-xs / rounded-sm / rounded-panel / rounded-row",
  },
  {
    id: "bare-rounded",
    // Tailwind's unsuffixed `rounded` is its own 0.25rem and ignores --radius-*
    re: /\brounded(?=["'`\s])/g,
    why: "bare `rounded` renders 4px off-scale; name a step",
  },
  {
    id: "hardcoded-colour",
    // A literal colour cannot follow a theme. The class rules below never saw this one:
    // the workspace loading skeleton kept a navy `style={{ backgroundColor: "#1a1f2e" }}`
    // through the whole overhaul and showed a dark sidebar on every light theme.
    re: /(?:background|backgroundColor|background-color|\bcolor|borderColor|border(?:-[a-z]+)?-color|fill|fillStyle|stroke|strokeStyle|stopColor|stop-color|boxShadow|box-shadow|outlineColor|outline-color|shadowColor)\s*[:=]\s*["'`]?\s*(?:#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\()/gi,
    why: "hardcoded colour; use a token from the contract",
  },
  {
    id: "opacity-hover-on-fill",
    // bg-accent/NN composites the accent toward whatever is behind the button, so the
    // label's --accent-ink stops passing on the light themes. --accent-hover is a real
    // token each theme defines and the checker measures.
    re: /hover:bg-accent\/\d+/g,
    why: "use hover:bg-accent-hover; an opacity on the fill drops the label below AA",
  },
  {
    id: "line-as-ground",
    // --line is a hairline: it has to stay close to --surface to read as a rule, which
    // is precisely what stops it carrying text. The solver cannot make it do both. Six
    // retry buttons hovered onto it and dropped their label to 4.15:1. Drawing an actual
    // 1px rule with it is still fine, so only the state variants are refused.
    re: /(?:hover|focus|active|group-hover|data-\[[^\]]+\]):bg-line\b/g,
    why: "--line is a hairline, not a ground; use --raised or --raised-hover",
  },
  {
    id: "hue-tint",
    // A tint of a signal colour is not a surface. Under that same hue's text it measured
    // 3.18-4.18:1 at every opacity tried, and even --ink dropped to 4.27:1 on a 15% tint
    // over some grounds. The hue belongs on the border or the text, over --surface,
    // --canvas or --raised, all of which are measured. An earlier version of this rule
    // used a backreference and so could only ever match bg-accent-text/NN, which does
    // not exist, letting the accent pairing through entirely.
    re: /\bbg-(?:accent(?:-hover|-text)?|open|ask|shut|alert)\/(?:\[[^\]]+\]|\([^)]+\)|[\d.]+%?)/g,
    why: "a hue tint is not a surface; use --raised and put the hue on the border or text",
  },
  {
    id: "retired-token",
    // These names were replaced by the contract. Tailwind generates nothing for them, so
    // the element silently inherits instead of failing: raised-hand icons once kept
    // `text-idle` through a merge and lost their colour with no error anywhere.
    re: /\b(?:bg|text|border|ring|outline|fill|stroke|divide)-(?:brand(?:-ink|-soft)?|overlay|line-soft|online|idle|dnd|offline)\b/g,
    why: "retired token name; Tailwind emits no utility for it. See DESIGN.md for the current name",
  },
  {
    id: "raw-palette",
    // a raw palette colour cannot follow a theme
    re: /\b(?:bg|text|border|ring|outline|from|via|to|divide|placeholder:text|decoration)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d{1,3})?\b/g,
    why: "raw palette class; use the token contract in DESIGN.md",
  },
  {
    id: "stray-circle",
    // DESIGN.md allows exactly two round things: a status light and a spinner. Anything
    // else reaching for rounded-full is a badge, a pill, an avatar or an icon bubble.
    re: /\brounded-full\b/g,
    why: "a circle is only for the presence dot and a spinner; add `design-allow` with a reason if this is one",
  },
];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(tsx|ts)$/.test(full)) out.push(full);
  }
  return out;
}

/*
 * An element's classes are often spread over several lines of a `cn(...)` call, so a
 * line-by-line scan sees only part of them: the selected access-settings card carried
 * `hover:bg-raised` on one line and its resting `bg-raised` two lines later, and no
 * line-based rule could see both. These are the complete className expressions.
 *
 * Ancestors are deliberately not resolved here. The previous attempt walked backwards to
 * the first line at a smaller indent, which is not ancestry: it read a closed sibling's
 * leaf as a parent, stopped after sixty lines, and still missed the case above. A
 * transparent control inheriting its ground from a parent is checked at runtime instead,
 * by scripts/check-hover.mjs against the running app, where the ground is a fact rather
 * than a guess.
 */
function classExpressions(text) {
  const out = [];
  const re = /className=(?:\{([\s\S]*?)\}|("(?:[^"\\]|\\.)*"))/g;
  let m;
  while ((m = re.exec(text))) {
    const body = m[1] ?? m[2] ?? "";
    out.push({ body, line: text.slice(0, m.index).split("\n").length });
  }
  return out;
}

/**
 * The class sets an element can actually have at once.
 *
 * A `cn(...)` call mixes literals that always apply with `cond ? "a" : "b"` branches that
 * never apply together, so testing the whole expression at once reports an element as
 * flat when its resting and hover classes live in opposite branches. Every one of the
 * first four hits was that false positive.
 */
function classCombinations(body) {
  // Each branch carries the text of the condition that selects it, so two branches
  // governed by the same condition, or by a condition and its negation, are not offered
  // as independent choices. Without that, `opensGroup && "a"` beside `!opensGroup && "b"`
  // produces a set holding both and a set holding neither, and an element reported flat
  // on a pairing it can never have would fail CI for a hover that works.
  const branches = [];
  let rest = body;
  rest = rest.replace(
    /([!A-Za-z_$][\w$.!=<>\s&|'"()[\]-]*?)\s*\?\s*("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*")/g,
    (_, cond, a, b) => {
      // Index 0 means "the key condition is true"; a negated test picks its branches the
      // other way round. The && form below already did this; the ternary did not.
      branches.push({ key: conditionKey(cond), options: isNegated(cond) ? [b, a] : [a, b] });
      return " ";
    }
  );
  rest = rest.replace(
    /([!A-Za-z_$][\w$.!=<>\s&|'"()[\]-]*?)\s*&&\s*("(?:[^"\\]|\\.)*")/g,
    (_, cond, a) => {
      // Index 0 always means "the key condition is true", so a negated guard puts its
      // string on the other side. Without that, `x && "a"` and `!x && "b"` are grouped
      // but still produce a world holding both.
      branches.push({ key: conditionKey(cond), options: isNegated(cond) ? ["", a] : [a, ""] });
      return " ";
    }
  );
  const always = (rest.match(/"(?:[^"\\]|\\.)*"/g) ?? []).join(" ");

  // branches sharing a condition move together: index 0 of each is the same world
  const byKey = new Map();
  for (const branch of branches) {
    const list = byKey.get(branch.key) ?? [];
    list.push(branch);
    byKey.set(branch.key, list);
  }

  let combos = [always];
  for (const group of byKey.values()) {
    combos = combos.flatMap((base) => [
      `${base} ${group.map((b) => b.options[0]).join(" ")}`,
      `${base} ${group.map((b) => b.options[1]).join(" ")}`,
    ]);
    if (combos.length > 256) break; // a cn() this wide is past what this can usefully model
  }
  return combos;
}

/**
 * `!x` and `x` are the same question, so they select opposite sides of one branch.
 *
 * The capture runs back to the start of the expression, so the first branch of
 * `cn(sel ? ... , sel ? ...)` arrives as `cn(sel` and the second as `sel`. Keeping only
 * what follows the last bracket or comma makes them the same key, which is the whole
 * point of having one.
 */
function isNegated(condition) {
  // Same tail as conditionKey: the capture runs back to the start of the expression, so
  // `cn(!sel` must be read as negated even though the raw text begins with `c`.
  return (condition.split(/[(,]/).pop() ?? condition).trim().startsWith("!");
}

function conditionKey(condition) {
  const tail = condition.split(/[(,]/).pop() ?? condition;
  const text = tail.trim().replace(/\s+/g, " ");
  return text.startsWith("!") ? text.slice(1).replace(/^\(|\)$/g, "") : text;
}

/** A control that, in some one state, rests on a surface and hovers to the same one. */
function flatHovers(text) {
  const out = [];
  for (const { body, line } of classExpressions(text)) {
    if (body.includes("design-allow")) continue;
    for (const combo of classCombinations(body)) {
      for (const token of ["raised", "surface", "canvas", "raised-hover", "accent", "accent-hover", "open", "ask", "shut", "alert"]) {
        const rests = new RegExp(`(?:^|[\\s"'\`])bg-${token}(?![-\\w/])`).test(combo);
        const hovers = new RegExp(`hover:bg-${token}(?![-\\w/])`).test(combo);
        if (rests && hovers && !out.some((o) => o.line === line && o.token === token)) {
          out.push({ line, token });
        }
      }
    }
  }
  return out;
}

let failed = 0;
for (const file of walk(ROOT).sort()) {
  const text = readFileSync(file, "utf8");
  // A whole file can opt out when it is not themed UI: an illustration with its own art
  // palette, or an email template, which cannot read a custom property at all. The marker
  // has to carry a reason on the same line.
  if (/design-allow-file:\s*\S/.test(text)) continue;
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    // An opt-out says why, either on the line itself or on the one above it: in JSX the
    // natural place for the comment is the preceding line.
    if (line.includes("design-allow") || (lines[i - 1] ?? "").includes("design-allow")) return;
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      const hits = line.match(rule.re);
      if (!hits) continue;
      failed++;
      console.error(`${relative(ROOT, file)}:${i + 1}  [${rule.id}] ${hits[0]}`);
      console.error(`      ${rule.why}`);
    }
  });

  for (const { line, token } of flatHovers(text)) {
    failed++;
    console.error(`${relative(ROOT, file)}:${line}  [flat-hover] bg-${token} with hover:bg-${token}`);
    console.error("      the hover equals the resting surface; step to --raised-hover");
  }
}

if (failed) {
  console.error(`\n${failed} shape or palette violations. See DESIGN.md.`);
  process.exit(1);
}
console.log("Shape and palette rules hold.");
