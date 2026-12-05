"use client";

import { useEffect } from "react";
import { ProbeCancelled, runAll } from "@/lib/connection-test/probe";
import type { ProbeKind, RunResult } from "@/lib/connection-test/plan";

/** Messages between /admin#calls and this frame. */
export type ToFrame = { type: "start"; url: string; probes: Record<ProbeKind, string> } | { type: "cancel" };
export type FromFrame =
  | { type: "ready" }
  | { type: "progress"; result: RunResult }
  | { type: "done"; result: RunResult }
  | { type: "stopped" }
  | { type: "error"; message: string };

/** Runs the probes when its same-origin parent asks, and reports each step back. */
export function ProbeFrame() {
  useEffect(() => {
    if (window.parent === window) return;
    const post = (message: FromFrame) => window.parent.postMessage(message, window.location.origin);
    let controller: AbortController | null = null;
    const onMessage = (event: MessageEvent<ToFrame>) => {
      // Only this page's own opener on the same origin can start or stop a run.
      if (event.origin !== window.location.origin || event.source !== window.parent) return;
      const message = event.data;
      if (message?.type === "cancel") { controller?.abort(); return; }
      if (message?.type !== "start" || controller) return;
      const run = new AbortController();
      controller = run;
      runAll({ url: message.url, probes: message.probes, signal: run.signal, onProgress: (result) => post({ type: "progress", result }) })
        .then((result) => post({ type: "done", result }))
        .catch((error: unknown) => post(error instanceof ProbeCancelled ? { type: "stopped" } : { type: "error", message: error instanceof Error ? error.message : String(error) }));
    };
    window.addEventListener("message", onMessage);
    post({ type: "ready" });
    return () => { window.removeEventListener("message", onMessage); controller?.abort(); };
  }, []);
  return <p className="sr-only">Connection test probe.</p>;
}
