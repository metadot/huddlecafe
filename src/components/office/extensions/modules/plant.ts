import type { ExtensionHost } from "../host";
export function activate(host: ExtensionHost) {
  const plant = document.createElement("img");
  plant.src = "/room-extensions/plant.svg";
  plant.alt = "Potted plant";
  plant.className = "extra-plant";
  host.mount.append(plant);
  return () => plant.remove();
}
