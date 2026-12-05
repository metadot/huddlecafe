import type { ExtensionHost } from "../host";
import { ROMEO_SVG } from "./romeo-art";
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
  let time = 0,
    pettedUntil = 0,
    reaction = "sit",
    focused = false,
    x = 0,
    direction = 1;
  const facing = pet.querySelector<SVGGElement>(".romeo-facing")!;
  const tail = pet.querySelector<SVGElement>(".romeo-tail");
  const specs = [
    { id: "far-hind", x: 39, y: 58, p: 0.5 },
    { id: "far-front", x: 77, y: 57, p: 0.25 },
    { id: "near-hind", x: 34, y: 58, p: 0 },
    { id: "near-front", x: 71, y: 57, p: 0.75 },
  ].map((s) => ({
    ...s,
    node: pet.querySelector(`[data-rig-leg="${s.id}"]`)!,
  }));
  function pose(value: string) {
    if (pet.dataset.pose !== value) pet.dataset.pose = value;
  }
  pose("sit");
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
    pettedUntil = time + 2600;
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
      if (time < pettedUntil) {
        pose(reaction);
        if (tail)
          tail.style.transform = `rotate(${Math.sin(time / 65) * 16}deg)`;
        return;
      }
      const cycle = time % 44000;
      const roaming = cycle > 6000 && cycle < 18000 && !focused;
      pose(
        roaming
          ? "walk"
          : cycle > 26000
            ? "sleep"
            : cycle < 3000
              ? "happy"
              : "sit",
      );
      if (!roaming) return 200;
      const span = Math.max(0, host.mount.clientWidth - pet.offsetWidth),
        step = delta * 0.018;
      x += direction * step;
      if (x >= span) {
        x = span;
        direction = -1;
      }
      if (x <= 0) {
        x = 0;
        direction = 1;
      }
      pet.style.transform = `translateX(${x.toFixed(2)}px)`;
      facing.setAttribute(
        "transform",
        direction === 1 ? "" : "translate(120 0) scale(-1 1)",
      );
      for (const leg of specs) {
        const phase = time / 600 + leg.p * Math.PI * 2;
        const fx = leg.x + Math.sin(phase) * 6,
          fy = 79 - Math.max(0, Math.cos(phase)) * 3;
        const kneeX = (leg.x + fx) / 2 + (leg.id.includes("hind") ? -3 : 3);
        for (const path of leg.node.querySelectorAll("path"))
          path.setAttribute(
            "d",
            `M${leg.x} ${leg.y} L${kneeX.toFixed(2)} 69 L${fx.toFixed(2)} ${fy.toFixed(2)}`,
          );
        const paw = leg.node.querySelector("ellipse")!;
        paw.setAttribute("cx", String(fx));
        paw.setAttribute("cy", String(fy));
      }
    });
  return () => pet.remove();
}
