import type { ExtensionHost } from "../host";

const SVG = "http://www.w3.org/2000/svg";
const PURR_MS = 3000;
const TURN_MS = 180;
const random = (min: number, max: number) => min + Math.random() * (max - min);
const smooth = (t: number) => t * t * (3 - 2 * t);

function group(parent: SVGElement) {
  const node = document.createElementNS(SVG, "g");
  parent.append(node);
  return node;
}

function layer(id: string, parent: SVGElement) {
  const part = document.createElementNS(SVG, "use");
  part.setAttribute("href", `/room-extensions/marmalade.svg#${id}`);
  parent.append(part);
  return part;
}

/** Draw the side view in 100 × 94 artwork units, with the floor at y = 88. */
function walkingCat(svg: SVGSVGElement) {
  const side = group(svg);
  side.classList.add("marmalade-walk");
  const tail = group(side);
  layer("plume", tail);
  const tip = layer("tip", tail);
  // The front paw lands a quarter cycle after the hind paw on the same
  // side. Three quarters of a stride later the hind paw fills its print.
  const stride = 44;
  const stance = 0.55;
  const point = (x: number, y: number) => `${x.toFixed(2)} ${y.toFixed(2)}`;

  function leg(hip: number, hind: boolean, far: boolean, offset: number) {
    const limb = group(side);
    const coat = document.createElementNS(SVG, "path");
    // design-allow: the far legs are in the shadow of the orange coat.
    coat.setAttribute("fill", far ? "#bf6c31" : "#f69a37");
    // design-allow: match the outline in the tabby artwork.
    coat.setAttribute("stroke", "#7e4327");
    coat.setAttribute("stroke-width", "1.2");
    coat.setAttribute("stroke-linecap", "round");
    limb.append(coat);
    const stripes = far ? null : layer(hind ? "haunch" : "foreleg", limb);
    const foot = layer("sock", limb);
    // design-allow: cream socks take on the same shade as the legs.
    foot.style.color = far ? "#f3c695" : "#fff3d9";

    return (phase: number, bob: number, turn: number) => {
      const t = (phase + offset) % 1;
      const swing = Math.max(0, (t - stance) / (1 - stance));
      // Move only while airborne in world space. Ease out of the previous
      // print and into the next with zero horizontal and vertical velocity.
      const advance = smooth(swing);
      const lift = Math.sin(Math.PI * swing) ** 2 * (1 - turn);
      const reach = stride * (stance / 2 - t + advance);
      const x = hip + reach;
      const y = 84 - (hind ? 6 : 7.5) * lift;
      const roll = (hind ? 18 : 31) * lift * (1.5 - swing);
      foot.setAttribute("transform", `translate(${x} ${y}) rotate(${roll})`);

      // Trace the whole leg to the two corners of the rotating white sock.
      const angle = (roll * Math.PI) / 180;
      const sin = Math.sin(angle);
      const cos = Math.cos(angle);
      const ankle = (dx: number) =>
        point(x + dx * cos + 2 * sin, y + dx * sin - 2 * cos);
      const top = 51 + bob;
      if (hind) {
        // The knee comes forward while the hock folds back under the haunch.
        const knee = hip + 3 + 0.46 * reach + 3 * lift;
        const hock = hip - 4 + 0.8 * reach - 2 * lift;
        const h = 73 - 5 * lift;
        coat.setAttribute(
          "d",
          `M${point(hip - 9, top)}` +
            `C${point(hip - 12, top + 9)} ${point(knee - 8, 61 - 3 * lift)} ${point(hock - 2, h - 3)}` +
            `Q${point(hock - 5, h)} ${ankle(-3)}` +
            `L${ankle(3)}Q${point(hock + 3, h + 1)} ${point(hock + 4, h - 1)}` +
            `C${point(knee, h - 5)} ${point(knee + 7, 65 - 4 * lift)} ${point(knee + 7, 58 - 3 * lift)}` +
            `Q${point(knee + 7, top - 3)} ${point(hip + 2, top - 3)}`,
        );
        stripes?.setAttribute(
          "transform",
          `translate(${hip} ${top + 2}) rotate(${-reach * 1.6})`,
        );
      } else {
        // The elbow trails the shoulder. The wrist leads the toes on lift.
        const elbow = hip - 2 + 0.35 * reach - 1.5 * lift;
        const wrist = x - 0.2 * reach + 5 * lift;
        const h = y - 9;
        coat.setAttribute(
          "d",
          `M${point(hip - 5, top)}` +
            `Q${point(elbow - 5, top + 6)} ${point(elbow - 4, 63 - 3 * lift)}` +
            `C${point(elbow - 3, 68 - 3 * lift)} ${point(wrist - 3, h - 3)} ${point(wrist - 3, h)}` +
            `Q${point(wrist - 3, h + 3)} ${ankle(-3)}` +
            `L${ankle(3)}Q${point(wrist + 3, h + 2)} ${point(wrist + 3, h)}` +
            `C${point(wrist + 3, h - 6)} ${point(elbow + 8, 65 - 3 * lift)} ${point(hip + 7, top)}`,
        );
        stripes?.setAttribute(
          "transform",
          `translate(${hip - 1 + reach * 0.16} ${top + 6 - lift * 3}) rotate(${-reach * 1.7})`,
        );
      }
    };
  }

  const farHind = leg(32, true, true, 0.5);
  const farFore = leg(32 + stride * 0.75, false, true, 0.25);
  const back = layer("back", side);
  const hind = leg(30, true, false, 0);
  const fore = leg(30 + stride * 0.75, false, false, 0.75);
  const head = layer("profile", side);
  return (distance: number, direction: number, remaining: number) => {
    const phase = distance / stride;
    const angle = phase * 2 * Math.PI;
    // Bring the head back over the chest and settle onto the haunches at
    // either end of a walk. Only one view of the face is ever on screen.
    const turn = 1 - smooth(Math.min(1, distance / 6, remaining / 6));
    // Transfer weight from the hips to the shoulders on alternate landings.
    const bob = 0.72 * Math.cos(2 * angle - 1);
    side.setAttribute(
      "transform",
      direction > 0 ? "" : "translate(100 0) scale(-1 1)",
    );
    back.setAttribute(
      "transform",
      `rotate(${-6 * turn} 63 51) rotate(${-3.4 * bob} 47 51)`,
    );
    head.setAttribute(
      "transform",
      `translate(${0.7 * Math.sin(2 * angle) - 12 * turn} ${-bob}) rotate(${1.5 * Math.sin(2 * angle - 1)} 70 46)`,
    );
    tail.setAttribute(
      "transform",
      `translate(0 ${bob + 4 * turn}) rotate(${6 * Math.sin(angle / 2) + 15 * turn} 25 50)`,
    );
    tip.setAttribute(
      "transform",
      `rotate(${14 * Math.sin(angle / 2 - 1.2)} 13 24)`,
    );
    farHind(phase, bob + 3.5 * turn, turn);
    farFore(phase, -bob, turn);
    hind(phase, bob + 3.5 * turn, turn);
    fore(phase, -bob, turn);
  };
}

/** Each instance moves its own layers from the same drawing used for the catalog. */
export function activate(host: ExtensionHost) {
  const pet = document.createElement("button");
  pet.type = "button";
  pet.className = "extra-marmalade";
  pet.setAttribute("aria-label", "Pet Marmalade");
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 100 94");
  svg.setAttribute("preserveAspectRatio", "xMidYMax meet");
  svg.setAttribute("aria-hidden", "true");

  layer("shadow", svg);
  const seated = group(svg);
  seated.classList.add("marmalade-rest");
  const tail = layer("tail", seated);
  const body = layer("body", seated);
  const loaf = layer("loaf", seated);
  const left = layer("paw", seated);
  const right = layer("paw", seated);
  const head = group(seated);
  head.setAttribute(
    "transform",
    "translate(44 31) scale(.91) translate(-44 -33)",
  );
  layer("head", head);
  const eyes = layer("eyes", head);
  const closed = layer("closed", head);
  const smile = layer("smile", head);
  const wrap = layer("wrap", seated);
  const heart = layer("heart", seated);

  let time = 0;
  let blinkAt = random(1800, 4200);
  let napAt = random(16000, 26000);
  let wakeAt = 0;
  let purrUntil = 0;
  let resting = 0;
  let walkAt = random(2800, 4000);
  let position = 0.04;
  let destination = position;
  let distance = 0;
  let turnUntil = 0;
  let facing = 1;

  // Lower the head and fold the tail over the paws as he settles into a loaf.
  function curl(amount: number) {
    tail.style.opacity = body.style.opacity = String(1 - amount);
    loaf.style.opacity = wrap.style.opacity = String(amount);
    wrap.setAttribute("transform", `translate(${(1 - amount) * 20} 0)`);
  }

  function pose(value: "sit" | "nap" | "purr" | "walk") {
    if (pet.dataset.pose === value) return;
    pet.dataset.pose = value;
    eyes.style.display = value === "sit" || value === "walk" ? "" : "none";
    closed.style.display = value === "nap" ? "" : "none";
    smile.style.display = heart.style.display = value === "purr" ? "" : "none";
  }

  // A lifted paw tucks toward the chest while the other stays on the floor.
  function paws(lift: number) {
    left.setAttribute("transform", `translate(0 ${-Math.max(0, lift)})`);
    right.setAttribute(
      "transform",
      `translate(88 ${Math.min(0, lift)}) scale(-1 1)`,
    );
  }
  pose("sit");
  curl(0);
  paws(0);
  pet.append(svg);
  host.mount.append(pet);

  host.listen(pet, "keydown", (event) => {
    if (
      event instanceof KeyboardEvent &&
      event.repeat &&
      ["Enter", " "].includes(event.key)
    )
      event.preventDefault();
  });
  host.listen(pet, "click", () => {
    purrUntil = time + PURR_MS;
    destination = position;
    walkAt = purrUntil + random(2000, 4000);
    wakeAt = 0;
    napAt = purrUntil + random(16000, 26000);
    pose("purr");
    host.announce("Marmalade purrs.");
  });

  if (host.reducedMotion) {
    host.listen(pet, "blur", () => pose("sit"));
  } else {
    const stride = walkingCat(svg);
    pet.style.setProperty("--travel", `${position * 100}%`);
    host.schedule((_now, delta) => {
      time += delta;
      if (time >= napAt && destination === position) {
        wakeAt = time + random(10000, 18000);
        napAt = wakeAt + random(16000, 26000);
        walkAt = wakeAt + random(3000, 5000);
      }
      if (time >= walkAt) {
        // Position is a fraction of the available lane, so a resize can't
        // leave him outside it. Convert distance back to artwork units for gait.
        const scale = Math.min(pet.clientWidth / 100, pet.clientHeight / 94);
        const span = (host.mount.clientWidth - pet.offsetWidth) / scale;
        if (span >= 20 && !pet.matches(":focus-visible")) {
          if (position === destination) {
            const edge = position < 0.5 ? 0.96 : 0.04;
            destination =
              position +
              Math.sign(edge - position) *
                Math.min(Math.abs(edge - position), random(165, 265) / span);
            distance = 0;
          }
          facing = Math.sign(destination - position);
          const remaining = Math.abs(destination - position) * span;
          const speed = Math.min(48, 18 + 3 * Math.min(distance, remaining));
          const step = Math.min(remaining, (speed * delta) / 1000);
          distance += step;
          position =
            step === remaining
              ? destination
              : position + (facing * step) / span;
          pet.style.setProperty("--travel", `${position * 100}%`);
          pose("walk");
          stride(distance, facing, remaining - step);
          if (position !== destination) return 0;
          turnUntil = time + TURN_MS;
        }
        destination = position;
        walkAt = time + random(4500, 8000);
      }
      const asleep = time < wakeAt;
      const purring = time < purrUntil;
      pose(asleep ? "nap" : purring ? "purr" : "sit");

      // A pat can interrupt a nap, even partway through settling down.
      const previous = resting;
      resting = asleep
        ? Math.min(1, resting + delta / 850)
        : Math.max(0, resting - delta / 500);
      const rest = smooth(resting);
      if (resting !== previous) curl(rest);

      const breath = Math.sin(time / 650);
      const elapsed = time - (purrUntil - PURR_MS);
      const knead = purring ? Math.sin((elapsed * Math.PI) / 375) : 0;
      const tilt = purring ? -5 + knead * 1.5 : Math.sin(time / 1800) * 4;
      // Look toward the next step before standing, then back at the room after sitting.
      const turn =
        time < turnUntil
          ? facing * smooth((turnUntil - time) / TURN_MS)
          : (position < 0.5 ? 1 : -1) *
            smooth(Math.max(0, 1 - (walkAt - time) / TURN_MS));
      const y = 31 + 33 * rest + breath + Math.abs(knead) + 4 * Math.abs(turn);
      head.setAttribute(
        "transform",
        `translate(${44 - 10 * rest + 10 * turn} ${y}) rotate(${tilt * (1 - rest) - 9 * rest + 5 * turn}) scale(${0.91 - 0.05 * rest}) translate(-44 -33)`,
      );
      if (rest > 0) {
        loaf.setAttribute(
          "transform",
          `translate(0 87) scale(1 ${1 + breath * 0.025}) translate(0 -87)`,
        );
        if (rest === 1) return 200;
      }

      if (time >= blinkAt) {
        const blink = Math.max(0, 1 - Math.abs(time - blinkAt - 140) / 140);
        eyes.setAttribute(
          "transform",
          `translate(0 33.5) scale(1 ${1 - blink * 0.95}) translate(0 -33.5)`,
        );
        if (time >= blinkAt + 280) blinkAt = time + random(2400, 6500);
      }
      tail.setAttribute(
        "transform",
        `rotate(${5 + 6 * Math.sin(time / 800)} 74 81)`,
      );
      if (purring || time - purrUntil < delta) paws(6 * knead);
      if (purring)
        heart.setAttribute("transform", `translate(0 ${-elapsed / 250})`);
      return 1000 / 30;
    });
  }
  return () => pet.remove();
}
