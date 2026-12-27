import type { ExtensionHost } from "../host";
import { ROMEO_SVG } from "./romeo-art";

type Pose = "sit" | "happy" | "surprise" | "belly" | "sleep" | "walk";
type Mode = "sit" | "walk" | "stand" | "sleep" | "react";

const TAU = Math.PI * 2;
/** Where the paws meet the floor, in the artwork's 120×85 units. */
const GROUND = 79;
/** Walking speed in artwork units per second; the stride below is matched to it. */
const WALK_SPEED = 32;
/** Fraction of each stride a paw spends planted, and how far it travels while planted. */
const STANCE = 0.62;
const REACH = 5;
const STRIDE = (2 * REACH) / STANCE;
const LIFT = 3.4;
/** Paw centre sits this far above the floor so its pad just touches it. */
const ANKLE = 1.7;
/**
 * Three-bone legs. Hind: thigh → stifle (bends forward) → hock (bends back) → paw.
 * Front: upper arm → elbow (bends back) → wrist → short pastern → paw.
 * `angle` is how far the last bone leans forward from vertical when planted; `flex`
 * is how far it folds back mid-swing, so lifted paws tuck like a real dog's.
 * `radii` are the limb's thickness at each joint: a broad haunch or forearm tapering to a slim ankle.
 */
const HIND = {
  bones: [8, 8.6, 8],
  angle: 14,
  flex: -48,
  bend: 1,
  radii: [5.2, 3.3, 1.9, 1.75],
  paw: [3.5, 1.85],
};
const FORE = {
  bones: [8.5, 11.5, 5],
  angle: 22,
  flex: -78,
  bend: -1,
  radii: [4.3, 2.7, 2, 1.85],
  paw: [3.4, 1.8],
};
/** A lateral walk: each hind paw is followed a quarter-stride later by the front paw on its side. */
const LEGS = [
  {
    id: "far-hind",
    hipX: 39,
    hipY: 57,
    rest: 1,
    offset: 0.5,
    ...HIND,
    size: 0.9,
  },
  {
    id: "far-front",
    hipX: 77,
    hipY: 54,
    rest: -1,
    offset: 0.75,
    ...FORE,
    size: 0.9,
  },
  { id: "near-hind", hipX: 34, hipY: 57, rest: 1, offset: 0, ...HIND, size: 1 },
  {
    id: "near-front",
    hipX: 71,
    hipY: 54,
    rest: -1,
    offset: 0.25,
    ...FORE,
    size: 1,
  },
] as const;

type Point = [number, number];
/** A limb bone as a tapered capsule; every subpath winds the same way so they fill as one shape. */
function capsule([x0, y0]: Point, r0: number, [x1, y1]: Point, r1: number) {
  const length = Math.hypot(x1 - x0, y1 - y0) || 0.001;
  const nx = -(y1 - y0) / length,
    ny = (x1 - x0) / length;
  const f = (n: number) => n.toFixed(2);
  return (
    `M${f(x0 + nx * r0)} ${f(y0 + ny * r0)}L${f(x1 + nx * r1)} ${f(y1 + ny * r1)}` +
    `A${f(r1)} ${f(r1)} 0 0 0 ${f(x1 - nx * r1)} ${f(y1 - ny * r1)}` +
    `L${f(x0 - nx * r0)} ${f(y0 - ny * r0)}A${f(r0)} ${f(r0)} 0 0 0 ${f(x0 + nx * r0)} ${f(y0 + ny * r0)}Z`
  );
}
const TILTS = [0, 0, 0, -7, 6, -4, 3];

const random = (min: number, max: number) => min + Math.random() * (max - min);
/** Frame-rate independent easing toward a target; `ms` is the time constant. */
const approach = (from: number, to: number, delta: number, ms: number) =>
  to + (from - to) * Math.exp(-delta / ms);
const smooth = (t: number) => t * t * (3 - 2 * t);
const fixed = (n: number) => n.toFixed(2);

/** Romeo's licensed shapes and four-legged SVG rig, with Huddle Cafe's bounded, silent behavior. */
export function activate(host: ExtensionHost) {
  const pet = document.createElement("button");
  pet.type = "button";
  pet.className = "extra-romeo";
  pet.setAttribute("aria-label", "Pet Romeo");
  // Literal reviewed artwork only; namespace every paint server before live/preview co-mount.
  pet.innerHTML = ROMEO_SVG.replaceAll(
    'id="romeo-',
    `id="${host.instanceId}-`,
  ).replaceAll("#romeo-", `#${host.instanceId}-`);
  host.mount.append(pet);

  const part = <T extends Element = SVGGElement>(selector: string) =>
    pet.querySelector<T>(selector);
  const facing = part(".romeo-facing")!;
  const parts = {
    torso: part(".romeo-torso"),
    fore: part(".romeo-fore"),
    head: part(".romeo-awake .romeo-head"),
    tail: part(".romeo-tail"),
    upright: part(".romeo-upright"),
    chest: part(".romeo-upright-chest"),
    frontHead: part(".romeo-front-head"),
    sitTail: part(".romeo-sit-tail"),
    raisedPaws: part(".romeo-raised-paws"),
    nap: part(".romeo-asleep .romeo-nap-body"),
    belly: part(".romeo-belly-breathe"),
    bellyHind: part(".romeo-belly-hind"),
    bellyPaws: part(".romeo-loose-paws"),
    zzz: [...pet.querySelectorAll<SVGPathElement>(".romeo-zzz path")],
  };
  const eyes = [
    { node: part(".romeo-awake .romeo-eye"), y: 29 },
    { node: part(".romeo-front-head .romeo-eye"), y: 26 },
    { node: part(".romeo-belly-head .romeo-eye"), y: 26 },
  ];
  const legs = LEGS.map((spec) => {
    const node = pet.querySelector(`[data-rig-leg="${spec.id}"]`)!;
    return {
      ...spec,
      outline: pet.querySelector(`.romeo-leg-outline[data-leg="${spec.id}"]`),
      fill: node.querySelector(".romeo-leg-fill"),
      toes: node.querySelector(".romeo-leg-toes"),
    };
  });

  /** Only writes an attribute when it changes, so an idle dog costs almost nothing. */
  function set(node: Element | null, name: string, value: string) {
    if (node && node.getAttribute(name) !== value)
      node.setAttribute(name, value);
  }
  function pose(value: Pose) {
    if (pet.dataset.pose !== value) pet.dataset.pose = value;
  }

  /**
   * Places a leg with its paw at (fx, fy). `swing` (0–1) folds the last bone back as the paw lifts;
   * the upper two bones are then solved so the stifle or elbow bends the way a dog's does.
   */
  function placeLeg(
    leg: (typeof legs)[number],
    hipY: number,
    fx: number,
    fy: number,
    swing = 0,
  ) {
    const [upper, lower, last] = leg.bones.map((b) => b * leg.size);
    const lean = ((leg.angle + leg.flex * swing) * Math.PI) / 180;
    const ankle: Point = [fx, fy - ANKLE];
    const joint: Point = [
      ankle[0] - Math.sin(lean) * last,
      ankle[1] - Math.cos(lean) * last,
    ];
    const dx = joint[0] - leg.hipX,
      dy = joint[1] - hipY;
    const reach = Math.min(
      upper + lower - 0.01,
      Math.max(Math.abs(upper - lower) + 0.01, Math.hypot(dx, dy)),
    );
    const ux = dx / reach,
      uy = dy / reach;
    const along = (upper * upper - lower * lower + reach * reach) / (2 * reach);
    const out = Math.sqrt(Math.max(0, upper * upper - along * along));
    const knee: Point = [
      leg.hipX + ux * along + uy * out * leg.bend,
      hipY + uy * along - ux * out * leg.bend,
    ];
    const hip: Point = [leg.hipX, hipY];
    const [r0, r1, r2, r3] = leg.radii.map((r) => r * leg.size);
    const [rx, ry] = leg.paw.map((r) => r * leg.size);
    // The paw rolls with the last bone: flat when planted, tipped toes-down as it lifts.
    const tip = swing * 28;
    const px = ankle[0] + 1.1 * leg.size,
      py = ankle[1] + 0.15;
    const paw =
      `M${fixed(px - rx)} ${fixed(py)}A${fixed(rx)} ${fixed(ry)} ${fixed(tip)} 0 0 ${fixed(px + rx)} ${fixed(py)}` +
      `A${fixed(rx)} ${fixed(ry)} ${fixed(tip)} 0 0 ${fixed(px - rx)} ${fixed(py)}Z`;
    const d =
      capsule(hip, r0, knee, r1) +
      capsule(knee, r1, joint, r2) +
      capsule(joint, r2, ankle, r3) +
      paw;
    set(leg.outline, "d", d);
    set(leg.fill, "d", d);
    set(
      leg.toes,
      "d",
      `M${fixed(px + rx * 0.2)} ${fixed(py + ry * 0.1)}l.5 ${fixed(ry * 0.8)}M${fixed(px + rx * 0.62)} ${fixed(py - ry * 0.05)}l.45 ${fixed(ry * 0.8)}`,
    );
  }

  let time = 0,
    mode: Mode = "sit",
    modeUntil = random(3500, 7000),
    awakeFor = 0,
    walksLeft = 0,
    reaction: Pose = "happy",
    focused = false,
    // Position along the ledge (px), the way he is heading, and how far he has turned toward it.
    x = 0,
    target = 0,
    direction = 1,
    turn = 1,
    speed = 0,
    stride = 0,
    gait = 0,
    sniff = 0,
    tilt = 0,
    tiltTarget = 0,
    tiltAt = random(1500, 4000),
    tailPhase = 0,
    tailSwing = 4,
    blinkAt = random(1200, 4000),
    blinkStart = -1,
    // He greets the room when he arrives and whenever he wakes up.
    greetUntil = 2500,
    sniffUntil = 0,
    span = 0;

  function enter(next: Mode, duration: number) {
    if (mode === "sleep" && next !== "sleep") greetUntil = time + 2500;
    if (next === "stand") sniffUntil = time + duration * random(0.45, 0.75);
    mode = next;
    modeUntil = time + duration;
  }
  function startWalk() {
    if (span < 24) return enter("stand", random(2000, 4000));
    // Go somewhere worth walking to, not a shuffle on the spot.
    let next = random(0, span);
    for (let tries = 0; tries < 4 && Math.abs(next - x) < span * 0.3; tries++)
      next = random(0, span);
    target = next;
    direction = target >= x ? 1 : -1;
    // Facing the camera there is no side to turn from; only turn on screen when already side-on.
    if (pet.dataset.pose !== "walk") turn = direction;
    enter("walk", 30000);
  }
  function decide() {
    if (mode === "react" || mode === "sleep") {
      awakeFor = mode === "sleep" ? 0 : awakeFor;
      return enter("sit", random(4000, 8000));
    }
    if (mode === "walk") return enter("stand", random(1400, 3600));
    if (mode === "stand" && walksLeft > 0 && !focused) {
      walksLeft--;
      return startWalk();
    }
    if (mode === "sit" && awakeFor > 45000 && Math.random() < 0.5)
      return enter("sleep", random(14000, 26000));
    if (mode === "sit" && !focused && Math.random() < 0.8) {
      walksLeft = Math.floor(random(0, 3));
      return startWalk();
    }
    enter("sit", random(4000, 8000));
  }

  pose("sit");
  // Give the walking rig real legs before its first frame, including under reduced motion.
  for (const leg of legs) placeLeg(leg, leg.hipY, leg.hipX + leg.rest, GROUND);

  host.listen(pet, "focus", () => {
    focused = true;
  });
  host.listen(pet, "blur", () => {
    focused = false;
  });
  host.listen(pet, "keydown", (e) => {
    const event = e as KeyboardEvent;
    if ((event.key === "Enter" || event.key === " ") && event.repeat)
      event.preventDefault();
  });
  host.listen(pet, "click", (event) => {
    const e = event as MouseEvent,
      box = pet.getBoundingClientRect();
    const precise = e.detail > 0 && matchMedia("(pointer: fine)").matches;
    const px = (e.clientX - box.left) / box.width,
      py = (e.clientY - box.top) / box.height;
    reaction =
      precise && px > 0.75 && py < 0.5
        ? "surprise"
        : precise && py > 0.55 && px > 0.25 && px < 0.75
          ? "belly"
          : "happy";
    enter("react", reaction === "belly" ? 3600 : 2600);
    speed = 0;
    pose(host.reducedMotion ? "happy" : reaction);
    host.announce(
      reaction === "belly"
        ? "Romeo loves a tummy scratch."
        : "Romeo enjoyed that pat.",
    );
  });

  if (!host.reducedMotion)
    host.schedule((_now, delta) => {
      time += delta;
      if (mode !== "sleep") awakeFor += delta;
      // Read layout before any write this frame.
      const k = pet.clientWidth / 120 || 1;
      span = Math.max(0, host.mount.clientWidth - pet.offsetWidth);
      x = Math.min(x, span);
      if (focused && (mode === "walk" || mode === "sleep"))
        enter("sit", random(4000, 8000));
      if (time >= modeUntil) decide();

      let moving = false;

      // Walking: turn first, then ease up to speed and glide to a stop at the target.
      if (mode === "walk") {
        target = Math.min(target, span);
        const remaining = (target - x) * direction;
        const facingDone = Math.abs(turn - direction) < 0.08;
        const want = !facingDone
          ? 0
          : WALK_SPEED * k * Math.min(1, Math.max(0.18, remaining / (14 * k)));
        speed = approach(speed, want, delta, want > speed ? 260 : 90);
        if (remaining <= 0.4) {
          x = target;
          speed = 0;
          decide();
        } else {
          const step = Math.min(remaining, (speed * delta) / 1000);
          x += direction * step;
          gait = (gait + step / k / STRIDE) % 1;
        }
        moving = true;
      } else speed = approach(speed, 0, delta, 90);
      stride = approach(
        stride,
        mode === "walk" && speed > 0.5 ? 1 : 0,
        delta,
        140,
      );
      turn = approach(turn, direction, delta, 75);

      const sideways = mode === "walk" || mode === "stand";
      pose(
        mode === "react"
          ? reaction
          : mode === "sleep"
            ? "sleep"
            : sideways
              ? "walk"
              : time < greetUntil
                ? "happy"
                : "sit",
      );
      pet.style.transform = `translateX(${fixed(x)}px)`;
      set(
        facing,
        "transform",
        `translate(60 0) scale(${fixed(Math.abs(turn) < 0.04 ? 0.04 * Math.sign(turn || 1) : turn)} 1) translate(-60 0)`,
      );

      // Blinks: quick, with the odd double blink.
      if (time >= blinkAt) {
        blinkStart = time;
        blinkAt = time + (Math.random() < 0.18 ? 260 : random(2200, 6000));
      }
      const blinkT = (time - blinkStart) / 150;
      const open =
        mode === "sleep"
          ? 1
          : blinkT >= 0 && blinkT < 1
            ? 1 - 0.92 * Math.sin(Math.PI * blinkT)
            : 1;
      for (const eye of eyes)
        set(
          eye.node,
          "transform",
          open === 1
            ? ""
            : `translate(0 ${eye.y}) scale(1 ${fixed(open)}) translate(0 ${-eye.y})`,
        );

      // Tail: one oscillator whose speed and swing ease between moods, so it never jumps.
      const excited = mode === "react" && reaction !== "belly";
      const tailRate = excited
        ? 4.6
        : moving
          ? 2.4
          : mode === "stand"
            ? 1.4
            : 0.45;
      tailSwing = approach(
        tailSwing,
        excited
          ? 17
          : moving
            ? 9
            : mode === "stand"
              ? 6
              : mode === "sleep"
                ? 0
                : 3,
        delta,
        220,
      );
      tailPhase = (tailPhase + (delta / 1000) * tailRate) % 1;
      const wag = Math.sin(tailPhase * TAU) * tailSwing;

      if (sideways) {
        // Paws plant and push back at exactly the ground speed, then swing forward in an arc.
        const bob = stride * 0.55 * Math.sin(gait * 2 * TAU);
        sniff = approach(
          sniff,
          mode === "stand" && time < sniffUntil ? 1 : 0,
          delta,
          260,
        );
        for (const leg of legs) {
          const t = (gait + leg.offset) % 1;
          let fx: number,
            fy: number,
            fold = 0;
          if (t < STANCE) {
            fx = REACH - (2 * REACH * t) / STANCE;
            fy = 0;
          } else {
            const u = (t - STANCE) / (1 - STANCE);
            fx = -REACH + 2 * REACH * smooth(u);
            fy = LIFT * Math.sin(Math.PI * u);
            // Fold hardest just after lift-off, then reach the paw out flat to land.
            fold = Math.sin(Math.PI * Math.min(1, u * 1.25));
          }
          placeLeg(
            leg,
            leg.hipY - bob,
            leg.hipX + leg.rest + fx * stride,
            GROUND - fy * stride,
            fold * stride,
          );
        }
        set(parts.torso, "transform", `translate(0 ${fixed(-bob)})`);
        set(parts.fore, "transform", `translate(0 ${fixed(-bob * 1.15)})`);
        const nod = stride * 1.6 * Math.sin(gait * 2 * TAU + 0.8);
        const nose = sniff * (13 + 2.5 * Math.sin(time / 90));
        set(parts.head, "transform", `rotate(${fixed(nod + nose)} 81 41)`);
        set(
          parts.tail,
          "transform",
          `rotate(${fixed(wag - 4 * stride)} 32 46)`,
        );
      }

      // Sitting: breathing, a curious head tilt now and then, a lazy tail sweep.
      if (pet.dataset.pose !== "walk" && pet.dataset.pose !== "sleep") {
        if (time >= tiltAt) {
          tiltTarget = TILTS[Math.floor(Math.random() * TILTS.length)];
          tiltAt = time + random(1800, 5200);
        }
        const panting = mode === "react";
        tilt = approach(
          tilt,
          mode === "react" && reaction === "happy" ? 5 : tiltTarget,
          delta,
          240,
        );
        const breath =
          Math.sin((time / (panting ? 380 : 3100)) * TAU) *
          (panting ? 0.022 : 0.014);
        set(
          parts.chest,
          "transform",
          `translate(61 76) scale(${fixed(1 + breath * 0.35)} ${(1 + breath).toFixed(4)}) translate(-61 -76)`,
        );
        set(
          parts.frontHead,
          "transform",
          `translate(0 ${fixed(-breath * 30)}) rotate(${fixed(tilt)} 61 46)`,
        );
        set(parts.sitTail, "transform", `rotate(${fixed(wag)} 44 73)`);
        const wiggle =
          mode === "react" && reaction !== "belly"
            ? Math.sin(time / 55) *
              1.6 *
              Math.max(0, 1 - (time - (modeUntil - 2600)) / 2600)
            : 0;
        set(parts.upright, "transform", `rotate(${fixed(wiggle)} 61 81)`);
        set(
          parts.raisedPaws,
          "transform",
          `rotate(${fixed(Math.sin(time / 120) * 3)} 61 56)`,
        );
      }

      // Belly up: wriggling on his back with paws paddling the air.
      if (pet.dataset.pose === "belly") {
        set(
          parts.belly,
          "transform",
          `rotate(${fixed(Math.sin(time / 170) * 2.2)} 56 80) translate(0 ${fixed(Math.sin(time / 95) * 0.35)})`,
        );
        set(
          parts.bellyPaws,
          "transform",
          `rotate(${fixed(Math.sin(time / 130) * 9)} 77 63)`,
        );
        set(
          parts.bellyHind,
          "transform",
          `rotate(${fixed(Math.sin(time / 150 + 1.3) * 7)} 34 59)`,
        );
      }

      // Asleep: slow, deep breaths and drifting Zs.
      if (mode === "sleep") {
        const breath = Math.sin((time / 4200) * TAU);
        set(
          parts.nap,
          "transform",
          `translate(60 81) scale(${(1 + breath * 0.006).toFixed(4)} ${(1 + breath * 0.028).toFixed(4)}) translate(-60 -81)`,
        );
        // The Zs sit outside the mirrored rig; keep them over his head when he faces left.
        const left = turn < 0;
        parts.zzz.forEach((z, i) => {
          const u = (time / 3400 + i * 0.5) % 1;
          set(
            z,
            "transform",
            `translate(${fixed((left ? -74 : 0) + (left ? -u : u) * 3)} ${fixed(-u * 7)})`,
          );
          set(z, "opacity", fixed(Math.sin(Math.PI * u) * 0.9));
        });
      }

      return moving ||
        mode === "react" ||
        Math.abs(turn - direction) > 0.01 ||
        stride > 0.01
        ? 0
        : 1000 / 30;
    });
  return () => pet.remove();
}
