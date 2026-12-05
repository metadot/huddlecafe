import type { ExtensionHost } from "../host";
export function activate(host: ExtensionHost) {
  const ants = document.createElement("img");
  ants.src = "/room-extensions/ants.svg";
  ants.alt = "Marching ants";
  ants.className = "extra-ants";
  host.mount.append(ants);
  let x = 0;
  if (!host.reducedMotion)
    host.schedule((_now, delta) => {
      const span = Math.max(1, host.mount.clientWidth - 146);
      x = (x + delta * 0.009) % span;
      ants.style.transform = `translateX(${x.toFixed(1)}px)`;
    });
  return () => ants.remove();
}
