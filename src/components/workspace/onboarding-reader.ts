import type { OnboardingView } from "@/lib/onboarding";

type Environment = {
  now(): number;
  visible(): boolean;
  every(callback: () => void): () => void;
  listen(callback: () => void): () => void;
  read(scope: OnboardingView, signal: AbortSignal): Promise<OnboardingView>;
};
export class OnboardingAccessLost extends Error {}

/** One scoped read, including when no notice currently qualifies. Last unsubscribe releases it. */
export function createOnboardingReader(initial: OnboardingView, env: Environment) {
  let value = initial, generation = 0, lastStarted = -Infinity;
  const listeners = new Set<() => void>();
  const confirmed = new Set<string>();
  let pending: { controller: AbortController; promise: Promise<OnboardingView>; timeout: ReturnType<typeof setTimeout> } | null = null;
  let detach: (() => void) | null = null;
  let trailing: ReturnType<typeof setTimeout> | null = null;
  const abort = () => { generation++; if (pending) clearTimeout(pending.timeout); pending?.controller.abort(); pending = null; lastStarted = -Infinity; if (trailing) clearTimeout(trailing); trailing = null; };
  const refresh = (): Promise<OnboardingView> => {
    if (!env.visible() || !listeners.size) return Promise.resolve(value);
    if (pending) return pending.promise;
    if (env.now() - lastStarted < 5000) {
      if (!trailing) { trailing = setTimeout(() => { trailing = null; void refresh(); }, 5000 - (env.now() - lastStarted)); trailing.unref?.(); }
      return Promise.resolve(value);
    }
    if (trailing) clearTimeout(trailing); trailing = null;
    const readGeneration = ++generation;
    lastStarted = env.now();
    const controller = new AbortController();
    const promise = env.read(initial, controller.signal).then((next) => {
      if (controller.signal.aborted || readGeneration !== generation || next.readerId !== initial.readerId || next.workspaceId !== initial.workspaceId) return value;
      if ((next.observedAt ?? -Infinity) < (value.observedAt ?? -Infinity)) return value;
      value = { ...next, notices: next.notices.filter((notice) => !confirmed.has(notice.key)) }; for (const notify of listeners) notify(); return value;
    }).catch((error) => {
      if (error instanceof OnboardingAccessLost && !controller.signal.aborted && readGeneration === generation) {
        value = { ...value, notices: [], workspace: null }; for (const notify of listeners) notify();
      }
      return value;
    }).finally(() => { clearTimeout(timeout); if (readGeneration === generation) pending = null; });
    const timeout = setTimeout(() => {
      if (readGeneration !== generation || pending?.controller !== controller) return;
      abort(); void refresh();
    }, 10000);
    timeout.unref?.();
    pending = { controller, promise, timeout }; return promise;
  };
  return { snapshot: () => value, refresh,
    adoptServer(next: OnboardingView) {
      if (next.readerId !== initial.readerId || next.workspaceId !== initial.workspaceId || next.observedAt <= (value.observedAt ?? -Infinity)) return;
      generation++; if (pending) clearTimeout(pending.timeout); pending?.controller.abort(); pending = null;
      value = { ...next, notices: next.notices.filter((notice) => !confirmed.has(notice.key)) };
      for (const notify of listeners) notify();
    },
    confirmDismissal(key: string) {
      // Called only after the authenticated mutation confirms its commit.
      // Invalidate a pre-commit read, but retain its poll time to keep the read bound.
      confirmed.add(key); generation++; if (pending) clearTimeout(pending.timeout); pending?.controller.abort(); pending = null;
      value = { ...value, notices: value.notices.filter((notice) => notice.key !== key) };
      for (const notify of listeners) notify();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        const changed = () => { if (!env.visible()) abort(); else void refresh(); };
        const stopTimer = env.every(() => void refresh()), stopEvents = env.listen(changed);
        detach = () => { stopTimer(); stopEvents(); abort(); };
        void refresh();
      }
      return () => { listeners.delete(listener); if (!listeners.size) { detach?.(); detach = null; } };
    },
  };
}
