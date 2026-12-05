"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { saveWorkspaceCreation } from "@/actions/instance-admin";
import { Button } from "@/components/ui/button";
import type { WorkspaceCreation } from "@/lib/instance-settings";
import { cn } from "@/lib/utils";

type Phase = "idle" | "saving" | "saved" | "failed";

const CHOICES: { value: WorkspaceCreation; label: string; description: string }[] = [
  { value: "everyone", label: "Everyone", description: "Any account may create workspaces, up to MAX_WORKSPACES_PER_ACCOUNT." },
  { value: "admins", label: "Instance admins only", description: "Everyone else joins a workspace by invite." },
];

/** Who may create workspaces on this install. */
export function WorkspaceCreationForm({ initial }: { initial: WorkspaceCreation }) {
  const [choice, setChoice] = useState<WorkspaceCreation>(initial);
  // The stored choice this form last saw; the server refuses a save over someone else's change.
  const [loaded, setLoaded] = useState<WorkspaceCreation>(initial);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const saving = phase === "saving";

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setPhase("saving");
    setError(null);
    let result: Awaited<ReturnType<typeof saveWorkspaceCreation>>;
    try {
      result = await saveWorkspaceCreation(choice, loaded);
    } catch {
      result = { success: false, error: "Couldn't reach the server. Check your connection and try again." };
    }
    if (result.success) {
      setLoaded(choice);
      setPhase("saved");
    } else {
      setError(result.error ?? "Couldn't save. Try again.");
      setPhase("failed");
    }
  }

  return (
    <form onSubmit={save}>
      <fieldset disabled={saving} className="min-w-0 space-y-4">
        <fieldset className="min-w-0">
          <legend className="text-sm font-medium text-ink">Who may create workspaces</legend>
          <div className="mt-2 divide-y divide-line border-y border-line">
            {CHOICES.map((option) => (
              <label
                key={option.value}
                htmlFor={`workspace-creation-${option.value}`}
                className="flex min-h-11 cursor-pointer items-start gap-3 py-2.5 transition-colors hover:bg-raised"
              >
                <input
                  id={`workspace-creation-${option.value}`}
                  type="radio"
                  name="workspaceCreation"
                  value={option.value}
                  checked={choice === option.value}
                  onChange={() => {
                    setChoice(option.value);
                    if (phase === "saved") setPhase("idle");
                  }}
                  className="mt-1 h-4 w-4 shrink-0 accent-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
                />
                <span className="min-w-0">
                  <span className="block text-sm text-ink">{option.label}</span>
                  <span className="block text-xs text-ink-2">{option.description}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" className="h-11 md:h-9">
            {saving ? <Loader2 aria-hidden className="animate-spin" /> : null}
            {saving ? "Saving…" : "Save workspace creation"}
          </Button>
          <p
            role="status"
            className={cn("text-sm", error ? "border-l-2 border-shut pl-2 text-shut" : phase === "saved" ? "text-open" : "text-ink-2")}
          >
            {saving ? "Saving…" : error ?? (phase === "saved" ? "Saved" : "")}
          </p>
        </div>
      </fieldset>
    </form>
  );
}
