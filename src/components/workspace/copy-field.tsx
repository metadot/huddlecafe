"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** A copy failure leaves the ordinary selectable value and focus where they were. */
export function CopyField({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  const id = useId();
  type CopyReason = "copied" | "clipboard-denied" | "clipboard-unavailable";
  const [outcome, setOutcome] = useState<{ reason: CopyReason; value: string } | null>(null);
  const feedback = outcome?.value === value ? outcome.reason : null;
  async function handleCopy() {
    if (!navigator.clipboard?.writeText) { setOutcome({ reason: "clipboard-unavailable", value }); return; }
    try { await navigator.clipboard.writeText(value); setOutcome({ reason: "copied", value }); }
    catch { setOutcome({ reason: "clipboard-denied", value }); }
  }
  return <div className="min-w-0 space-y-1.5 text-base">
    <label htmlFor={id} className="font-medium text-ink-2">{label}</label>
    <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
      <Input id={id} value={value} readOnly onFocus={(event) => event.currentTarget.select()}
        aria-describedby={`${id}-feedback`} className={`h-11 min-w-0 flex-1 border-line bg-raised text-base text-ink ${mono ? "font-mono" : ""}`} />
      <Button type="button" onClick={handleCopy} variant="outline" aria-label={`Copy ${label.toLowerCase()}`} className="min-h-11 shrink-0">{feedback === "copied" ? "Copied" : "Copy"}</Button>
    </div>
    <p id={`${id}-feedback`} role="status" className="text-base text-ink-2">{feedback === "copied" ? "Copied" : feedback ? "Couldn’t copy. Select the link and copy it manually." : null}</p>
  </div>;
}
