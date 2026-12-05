// The catalog occludes live decorations; its own preview stays active.
const tokens = new Set<symbol>();
const listeners = new Set<() => void>();
export const catalogIsOpen = () => tokens.size > 0;
export function subscribeCatalog(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function openCatalog() {
  const token = Symbol();
  tokens.add(token);
  for (const listener of listeners) listener();
  return () => {
    tokens.delete(token);
    for (const listener of listeners) listener();
  };
}
