import type { ExtensionHost } from "../host";
export function activate(host: ExtensionHost) {
  const mouse = document.createElement("img");
  mouse.src = "/room-extensions/mouse.svg";
  mouse.alt = "A field mouse";
  mouse.className = "extra-mouse";
  host.mount.append(mouse);
  let time = 0,
    x = 0,
    dir = 1;
  if (!host.reducedMotion)
    host.schedule((_now, delta) => {
      time += delta;
      if (time % 16000 > 5000) return 200;
      const span = Math.max(0, host.mount.clientWidth - 72);
      x += dir * delta * 0.035;
      if (x >= span) {
        x = span;
        dir = -1;
      }
      if (x <= 0) {
        x = 0;
        dir = 1;
      }
      mouse.style.transform = `translateX(${x.toFixed(1)}px) scaleX(${dir})`;
    });
  return () => mouse.remove();
}
