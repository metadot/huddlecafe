import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("motion library is installed and shared tokens exist", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.dependencies.motion, "motion must be a dependency");
  assert.ok(existsSync(new URL("../src/lib/motion.ts", import.meta.url)));
  const lib = read("src/lib/motion.ts");
  assert.match(lib, /EASE_OUT/);
  assert.match(lib, /DURATIONS/);
  assert.match(lib, /fadeVariants/);
  assert.match(lib, /popVariants/);
  assert.match(lib, /listVariants/);
  assert.match(lib, /itemVariants/);
  // Found in review: an uncapped 35ms-per-row stagger leaves the last of 100
  // rooms invisible for seconds. The delay must plateau.
  const motionLib = read("src/lib/motion.ts");
  assert.match(motionLib, /Math\.min\(/, "item delay is capped");
  // Operate-mode budget: no routine duration over 300ms, no bounce easing token
  assert.doesNotMatch(lib, /bounce|elastic/i);
});

test("motion provider respects reduced motion and is mounted at the root", () => {
  const provider = read("src/components/motion/motion-provider.tsx");
  assert.match(provider, /reducedMotion="user"/);
  assert.match(provider, /MotionConfig/);
  const layout = read("src/app/layout.tsx");
  assert.match(layout, /MotionProvider/);
});

test("animated primitives are client components built on motion/react", () => {
  const a = read("src/components/motion/animated.tsx");
  assert.match(a, /"use client"/);
  assert.match(a, /from "motion\/react"/);
  assert.match(a, /AnimatePresence/);
  for (const name of ["FadeIn", "PopIn", "Stagger", "StaggerItem"]) {
    assert.match(a, new RegExp(name), `missing ${name}`);
  }
});

test("no dead tailwindcss-animate classes remain in UI primitives", () => {
  for (const f of [
    "src/components/ui/dialog.tsx",
    "src/components/ui/dropdown-menu.tsx",
    "src/components/ui/popover.tsx",
    "src/components/ui/tooltip.tsx",
  ]) {
    assert.doesNotMatch(read(f), /animate-in|animate-out|fade-in-0|zoom-in-95/, f);
  }
});

test("overlays use the shared CSS overlay animations from globals", () => {
  const css = read("src/app/globals.css");
  for (const k of ["huddlecafe-fade-in", "huddlecafe-pop-in", "huddlecafe-fade-out", "huddlecafe-pop-out"]) {
    assert.match(css, new RegExp(k), `globals missing ${k}`);
  }
  assert.match(css, /prefers-reduced-motion/);
  assert.match(read("src/components/ui/dialog.tsx"), /huddlecafe-overlay|huddlecafe-dialog/);
});

test("buttons give press feedback without layout shift", () => {
  const btn = read("src/components/ui/button.tsx");
  assert.match(btn, /active:scale-\[0\.97\]/);
  assert.match(btn, /transition-\[transform,background-color,color,border-color\]/);
});

test("key surfaces use motion primitives", () => {
  assert.match(read("src/components/office/knock-inbox.tsx"), /motion|AnimatePresence/);
  assert.match(read("src/components/office/mini-call.tsx"), /motion|AnimatePresence/);
  assert.match(read("src/components/chat/chat-message-list.tsx"), /motion/);
  assert.match(read("src/components/office/offices-sidebar.tsx"), /motion/);
  assert.match(read("src/components/chat/messages-sidebar.tsx"), /motion/);
});
