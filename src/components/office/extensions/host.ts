import type { SceneScheduler } from "@/lib/room-extensions/scheduler";
export type ExtensionHost = {
  mount: HTMLElement;
  instanceId: string;
  reducedMotion: boolean;
  schedule: (callback: (now: number, delta: number) => number | void) => void;
  listen: (
    target: HTMLElement,
    event: string,
    callback: (event: Event) => void,
  ) => void;
  announce: (message: string) => void;
};
export type ExtensionModule = { activate: (host: ExtensionHost) => () => void };
/** All async and event callbacks enter through the host so a failure disposes just this mount. */
export function activateExtension(
  module: ExtensionModule,
  mount: HTMLElement,
  instanceId: string,
  reducedMotion: boolean,
  scheduler: SceneScheduler,
  onError: () => void,
  announce: (message: string) => void,
) {
  const cleanup: (() => void)[] = [];
  let ended = false,
    dispose: (() => void) | undefined;
  function stop() {
    if (ended) return;
    ended = true;
    try {
      dispose?.();
    } catch {
      /* trusted cleanup can fail */
    } finally {
      for (const remove of cleanup.splice(0)) {
        try {
          remove();
        } catch {}
      }
      mount.replaceChildren();
    }
  }
  function failed() {
    stop();
    onError();
  }
  const host: ExtensionHost = {
    mount,
    instanceId,
    reducedMotion,
    announce,
    schedule(callback) {
      cleanup.push(scheduler.add(callback, failed));
    },
    listen(target, event, callback) {
      const guarded = (event: Event) => {
        if (ended) return;
        try {
          callback(event);
        } catch {
          failed();
        }
      };
      target.addEventListener(event, guarded);
      cleanup.push(() => target.removeEventListener(event, guarded));
    },
  };
  try {
    dispose = module.activate(host);
    if (ended) dispose?.();
  } catch {
    failed();
  }
  return stop;
}
