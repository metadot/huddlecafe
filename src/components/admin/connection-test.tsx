"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { useCall } from "@/components/office/call-provider";
import { cn } from "@/lib/utils";
import { DEADLINES, rows, summary, type ProbeKind, type RunResult, type Tone } from "@/lib/connection-test/plan";
import type { FromFrame, ToFrame } from "@/components/admin/connection-probe-frame";

const RULE: Record<Tone, string> = { pass: "border-open", warn: "border-ask", fail: "border-shut", neutral: "border-ink-3" };
const WORD: Record<Tone, string> = { pass: "text-open", warn: "text-ask", fail: "text-shut", neutral: "text-ink-3" };
const LAST_RUN = "huddlecafe.connection-test.last";

type Phase = { kind: "idle" } | { kind: "running"; result: RunResult | null } | { kind: "done"; result: RunResult; at: number } | { kind: "error"; message: string };
type Saved = { result: RunResult; at: number };

// The last result, kept in this browser: read without a hydration mismatch, and re-read when a run saves one.
const SAVED_EVENT = "huddlecafe:connection-test-saved";
function subscribeSaved(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(SAVED_EVENT, onChange);
  return () => { window.removeEventListener("storage", onChange); window.removeEventListener(SAVED_EVENT, onChange); };
}
function readSaved(): string | null {
  try { return window.localStorage.getItem(LAST_RUN); } catch { return null; }
}
const STATUSES = new Set(["pass", "fail", "not-run", "inconclusive", "cancelled"]);
/** A kept result, checked step by step (found in review: a damaged one must not break the page on every load). */
export function parseSaved(text: string | null): Saved | null {
  try {
    const saved = JSON.parse(text ?? "null") as Saved | null;
    // Found in review: the optional fields too, since the rows print them.
    const optional = (value: unknown, type: string) => value === undefined || typeof value === type;
    const step = (value: unknown) => {
      if (typeof value !== "object" || value === null) return false;
      const { status, ms, reason, port, relay, delivered, httpStatus } = value as Record<string, unknown>;
      return STATUSES.has(status as string) && optional(ms, "number") && optional(reason, "string") && optional(relay, "boolean") && optional(delivered, "boolean")
        && optional(httpStatus, "number") && (port === null || optional(port, "number"));
    };
    if (!saved || typeof saved.at !== "number" || typeof saved.result?.url !== "string") return null;
    return step(saved.result.signal) && step(saved.result.udp) && step(saved.result.tcp) ? saved : null;
  } catch { return null; }
}

const empty = (url: string): RunResult => ({ url, signal: { status: "not-run" }, udp: { status: "not-run" }, tcp: { status: "not-run" } });

/**
 * Steps still unfinished when the run ends early become `status`; finished ones keep their result, and after a
 * failed signal join the media rows stay "not run" (they were never going to run).
 */
export function settle(result: RunResult, status: "inconclusive" | "cancelled"): RunResult {
  if (result.signal.status === "fail") return result;
  const unfinished = <T extends { status: string }>(step: T): T => (step.status === "not-run" ? { ...step, status } : step);
  return { ...result, signal: unfinished(result.signal), udp: unfinished(result.udp), tcp: unfinished(result.tcp) };
}

/** Found in review: a result kept from an earlier visit says so, never "just now". */
export function outcomeNote(note: string, saved: boolean): string {
  return saved ? "Tested from this browser at the time above; the network may have changed since. Colleagues on other networks may differ." : note;
}

function Result({ result, live, saved = false }: { result: RunResult; live: boolean; saved?: boolean }) {
  const found = live ? null : summary(result);
  const outcome = found ? { ...found, note: outcomeNote(found.note, saved) } : null;
  return (
    <div className="mt-4 space-y-2">
      <ul className="space-y-2">
        {rows(result).map((row) => (
          <li key={row.key} className={cn("border-l-2 pl-3 text-sm text-ink-2", RULE[row.tone])}>
            <span className={cn("annot mr-2 font-semibold", WORD[row.tone])}>{row.word}</span>
            {row.sentence}
          </li>
        ))}
      </ul>
      {outcome ? <Outcome outcome={outcome} /> : null}
    </div>
  );
}

function Outcome({ outcome }: { outcome: ReturnType<typeof summary> }) {
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const copyRule = async () => {
    try {
      await navigator.clipboard.writeText(outcome.rule ?? "");
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  };
  return (
    <div className={cn("mt-4 space-y-3 border-l-2 pl-3", RULE[outcome.tone])}>
      <p className="text-sm text-ink">{outcome.sentence}</p>
      {outcome.rule ? (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <code className="annot max-w-full overflow-x-auto whitespace-nowrap rounded-sm border border-line px-2 py-1 text-ink">{outcome.rule}</code>
            <Button type="button" variant="outline" className="h-11" onClick={copyRule}>Copy</Button>
          </div>
          {copy === "copied" ? <p className="text-sm text-open">Copied.</p> : null}
          {copy === "failed" ? <p className="text-sm text-shut">Could not copy. Select the rule above and copy it by hand.</p> : null}
        </div>
      ) : null}
      <p className="text-sm text-ink-3">{outcome.note}</p>
    </div>
  );
}

/**
 * "Calls from your network": one button that checks this browser can reach the call service (the signal
 * connection, media over UDP and over TCP), in a hidden same-origin iframe that runs the probes
 * (src/app/connection-test), under one 45 s timer. Refused while this tab is in a call.
 */
export function ConnectionTest() {
  const call = useCall();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const savedText = useSyncExternalStore(subscribeSaved, readSaved, () => null);
  const last = useMemo(() => parseSaved(savedText), [savedText]);
  const [announcement, setAnnouncement] = useState("");
  const runButton = useRef<HTMLButtonElement | null>(null);
  const cancelButton = useRef<HTMLButtonElement | null>(null);
  const stopRun = useRef<((status: "inconclusive" | "cancelled") => void) | null>(null);
  const inCall = Boolean(call.joined || call.connected || call.connecting);

  const root = useRef<HTMLDivElement | null>(null);
  // Marks the section live once it can act (a browser test waits for this before pressing the button);
  // navigating away ends a run: the frame goes with this component.
  useEffect(() => {
    root.current?.setAttribute("data-ready", "");
    return () => stopRun.current?.("cancelled");
  }, []);

  useEffect(() => {
    if (phase.kind === "running") cancelButton.current?.focus();
  }, [phase.kind]);

  const finish = (next: Phase) => {
    setPhase(next);
    if (next.kind === "done") {
      // Found in review: a cancelled run is never kept as the last result; it would hide the last real one.
      const cancelled = [next.result.signal, next.result.udp, next.result.tcp].some((step) => step.status === "cancelled");
      if (!cancelled) {
        try {
          window.localStorage.setItem(LAST_RUN, JSON.stringify({ result: next.result, at: next.at } satisfies Saved));
          window.dispatchEvent(new Event(SAVED_EVENT));
        } catch { /* storage off: no last run is kept */ }
      }
      setAnnouncement(cancelled ? "Connection test cancelled." : `Connection test finished. ${summary(next.result).sentence}`);
    } else if (next.kind === "error") {
      setAnnouncement(next.message);
    }
    requestAnimationFrame(() => runButton.current?.focus());
  };

  /**
   * One run. Found in review: every piece of it (its frame, its listener, its timer) belongs to this run alone, and
   * every way it can end checks it has not ended already, so a late answer from a cancelled run never touches the
   * next one.
   */
  const start = async () => {
    if (phase.kind === "running" || inCall) return;
    setPhase({ kind: "running", result: null });
    setAnnouncement("Connection test started.");
    let latest: RunResult | null = null;
    // Whether the probes reported any step (found in review: until then there is no result to show or keep).
    let progressed = false;
    let over = false;
    let frame: HTMLIFrameElement | null = null;
    let removeTimer: ReturnType<typeof setTimeout> | null = null;
    // The listener stays until the frame goes, so the frame's "stopped" (it has left its rooms) still arrives.
    const removeFrame = () => {
      if (removeTimer) clearTimeout(removeTimer);
      window.removeEventListener("message", onMessage);
      frame?.remove();
    };
    const end = () => {
      over = true;
      clearTimeout(timer);
      if (stopRun.current === stop) stopRun.current = null;
      // The frame leaves its rooms (it says "stopped" when it has); a frame that never answers goes anyway.
      removeTimer = setTimeout(removeFrame, 3 * DEADLINES.cleanup);
    };
    const stop = (status: "inconclusive" | "cancelled") => {
      if (over) return;
      frame?.contentWindow?.postMessage({ type: "cancel" } satisfies ToFrame, window.location.origin);
      end();
      if (!latest || !progressed) {
        finish(status === "cancelled" ? { kind: "idle" } : { kind: "error", message: "The connection test timed out before it started. Run it again." });
        if (status === "cancelled") setAnnouncement("Connection test cancelled.");
        return;
      }
      finish({ kind: "done", result: settle(latest, status), at: Date.now() });
    };
    stopRun.current = stop;
    const timer = setTimeout(() => stop("inconclusive"), DEADLINES.run);
    function onMessage(event: MessageEvent<FromFrame>) {
      if (!frame || event.origin !== window.location.origin || event.source !== frame.contentWindow) return;
      const message = event.data;
      // Found in review: anything else in the frame may post too; only this protocol's messages count.
      if (!message || typeof message !== "object" || typeof (message as { type?: unknown }).type !== "string") return;
      // After the run ended, only the frame's word that it has left its rooms still matters.
      if (message.type === "stopped" || over) {
        if (message.type === "stopped") removeFrame();
        return;
      }
      if (message.type === "ready") {
        frame.contentWindow?.postMessage({ type: "start", url: issued.url, probes: issued.probes } satisfies ToFrame, window.location.origin);
      } else if (message.type === "progress") {
        progressed = true;
        latest = message.result;
        setPhase({ kind: "running", result: message.result });
      } else if (message.type === "done") {
        latest = message.result;
        end();
        removeFrame();
        finish({ kind: "done", result: message.result, at: Date.now() });
      } else if (message.type === "error") {
        end();
        removeFrame();
        // Found in review: what the probes already found stands; only the steps still unfinished are unknown.
        finish(latest && progressed ? { kind: "done", result: settle(latest, "inconclusive"), at: Date.now() } : { kind: "error", message: `The test stopped: ${message.message}` });
      }
    }

    let issued: { url: string; probes: Record<ProbeKind, string> };
    try {
      const response = await fetch("/api/livekit/connection-test", { method: "POST", cache: "no-store", signal: AbortSignal.timeout(DEADLINES.token) });
      const body = await response.json().catch(() => null);
      if (over) return;
      if (!response.ok || typeof body?.url !== "string" || typeof body?.probes?.udp !== "string" || typeof body?.probes?.tcp !== "string") {
        end();
        finish({ kind: "error", message: response.status === 429 ? "The test ran too often. Wait a minute, then run it again."
          : `The test could not start${body?.detail ? `: ${body.detail}` : "."}${body?.request_id ? ` (request ${body.request_id})` : ""}` });
        return;
      }
      issued = body;
    } catch {
      if (over) return;
      end();
      finish({ kind: "error", message: "The test could not start: the server did not answer. Run it again." });
      return;
    }
    latest = empty(issued.url);
    setPhase({ kind: "running", result: latest });

    frame = document.createElement("iframe");
    frame.src = "/connection-test";
    frame.title = "Connection test";
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.style.cssText = "position:absolute;width:1px;height:1px;border:0;opacity:0;pointer-events:none";
    window.addEventListener("message", onMessage);
    document.body.appendChild(frame);
  };

  const cancel = () => stopRun.current?.("cancelled");
  const shown = phase.kind === "running" ? phase.result : phase.kind === "done" ? phase.result : null;

  return (
    <div ref={root} data-connection-test className="max-w-2xl">
      <p aria-live="polite" role="status" className="sr-only">{announcement}</p>
      <div className="flex flex-wrap items-center gap-3">
        {phase.kind === "running" ? (
          <Button ref={cancelButton} type="button" variant="outline" className="h-11" onClick={cancel}>Cancel test</Button>
        ) : (
          <Button ref={runButton} type="button" className="h-11" onClick={start} disabled={inCall} aria-describedby={inCall ? "connection-test-in-call" : undefined}>
            Test my connection
          </Button>
        )}
        {inCall && phase.kind !== "running" ? <p id="connection-test-in-call" className="text-sm text-ink-2">Leave your call to run the test.</p> : null}
        {phase.kind === "running" ? <p className="text-sm text-ink-2">Testing… this takes up to 45 seconds.</p> : null}
      </div>
      {phase.kind === "error" ? <p className="mt-4 border-l-2 border-shut pl-3 text-sm text-shut">{phase.message}</p> : null}
      {shown ? <Result result={shown} live={phase.kind === "running"} /> : null}
      {!shown && last && phase.kind !== "running" ? (
        <div className="mt-4">
          <p className="text-sm text-ink-3">Last run {new Date(last.at).toLocaleString()}, possibly from another network:</p>
          <Result result={last.result} live={false} saved />
        </div>
      ) : null}
    </div>
  );
}
