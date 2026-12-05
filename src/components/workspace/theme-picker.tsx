"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Loader2 } from "lucide-react";
import { THEMES, resolveTheme, type Theme } from "@/lib/themes";
import { updateMyTheme, updateWorkspaceTheme } from "@/actions/workspaces";
import { cn } from "@/lib/utils";

/** Saving key for the "use the workspace default" choice, which has no theme id. */
const DEFAULT_KEY = "__workspace_default";

/**
 * A swatch shows the theme's own tokens, not a row of dots: the ground it puts behind
 * everything, the two surfaces that sit on it, the hairline that separates them, and
 * the accent carrying text the way a button does. That is the part a reader is actually
 * choosing between, and it is the part a flat palette strip hides.
 *
 * The swatch sets data-theme on itself, so it is painted by the same CSS the app uses
 * rather than by colours copied into this file and left to drift.
 */
function Swatch({ theme }: { theme: Theme }) {
  return (
    <span
      data-theme={theme.id}
      aria-hidden
      className="block w-full overflow-hidden rounded-sm border border-line bg-canvas"
    >
      <span className="flex items-stretch gap-px bg-line p-px">
        <span className="flex h-9 w-7 shrink-0 items-center justify-center bg-surface">
          <span className="h-3.5 w-3.5 rounded-xs bg-accent" />
        </span>
        <span className="flex h-9 flex-1 items-center gap-1.5 bg-canvas px-2">
          <span className="h-1.5 flex-1 rounded-xs bg-ink opacity-80" />
          <span className="h-1.5 w-5 rounded-xs bg-ink-3" />
          <span className="h-1.5 w-2.5 rounded-xs bg-open" />
          <span className="h-1.5 w-2.5 rounded-xs bg-ask" />
          <span className="h-1.5 w-2.5 rounded-xs bg-shut" />
        </span>
      </span>
    </span>
  );
}

export function ThemePicker({
  workspaceId,
  current,
  workspaceTheme,
}: {
  workspaceId: string;
  /** The stored choice: a theme id, or null when following the workspace default. */
  current: string | null;
  /**
   * The workspace's theme. When given, this is the personal picker: choices
   * save to the member's own row, and a "Use workspace default" choice
   * (stored as null) is offered, painted with this theme.
   */
  workspaceTheme?: string;
}) {
  const userMode = workspaceTheme !== undefined;
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  // What the buttons show. Updated straight away so the choice feels immediate, then
  // reconciled with the server's answer; a failure puts it back.
  const [shown, setShown] = useState<string | null>(current);

  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /*
   * A fresh value from the server wins, the same way DoorControl handles it.
   * router.refresh() re-renders this component in place rather than remounting it, so
   * without this a second admin's change never reaches the first admin's picker and they
   * can "revert" something they never did. While a save is in flight the optimistic
   * choice is left alone; the next value the server sends settles it.
   */
  const [lastServer, setLastServer] = useState(current);
  if (current !== lastServer) {
    setLastServer(current);
    if (!saving) setShown(current);
  }

  /**
   * Put the buttons back after a save that did not take.
   *
   * `previous` is this tab's own last settled choice, not a stale prop: `shown` is only
   * moved by a click or by the adjustment above, so after a save that succeeded it
   * already holds the saved theme. Two earlier attempts here reached for the server
   * value instead and were both wrong, once because the async continuation closes over
   * the render that started it and the value was always stale there, and once because
   * the extra state that tracked it could never be cleared when the refreshed prop came
   * back equal to what this tab already had, leaving the picker spinning until reload.
   *
   * Only rolls back if the attempted choice is still the one on screen: a newer value
   * may have arrived mid-flight, and it outranks a save that failed.
   */
  function rollback(attempted: string | null, previous: string | null) {
    setShown((currentlyShown) => (currentlyShown === attempted ? previous : currentlyShown));
  }

  function choose(id: string | null) {
    if (id === shown || saving) return;
    const previous = shown;
    setShown(id);
    setSaving(id ?? DEFAULT_KEY);
    setError(null);
    startTransition(async () => {
      try {
        const result = userMode
          ? await updateMyTheme(workspaceId, id)
          : await updateWorkspaceTheme(workspaceId, id as string);
        if (!result.success) {
          rollback(id, previous);
          setError(result.error ?? "Could not save that theme");
          return;
        }
        // The palette lives on <html>, which the server renders.
        router.refresh();
      } catch {
        // The action can reject rather than return, so this has to be caught: without
        // it `saving` stayed set and its own guard blocked every later choice, leaving
        // the picker showing a theme that was never stored and no way to pick another.
        rollback(id, previous);
        setError("Could not reach the server. The theme is unchanged.");
      } finally {
        setSaving(null);
      }
    });
  }

  const dark = THEMES.filter((t) => t.mode === "dark");
  const light = THEMES.filter((t) => t.mode === "light");
  const defaultTheme = userMode
    ? (THEMES.find((t) => t.id === resolveTheme(workspaceTheme)) ?? THEMES[0])
    : null;

  return (
    <div>
      <p className="text-sm text-ink-2">
        {userMode
          ? "Only you see the theme you pick here. Everyone else keeps their own choice, or the workspace default."
          : "This is the default for everyone in this workspace. Anyone can pick their own theme in their own settings → Appearance; theirs wins for them."}
      </p>
      {userMode && defaultTheme ? (
        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <button
            type="button"
            onClick={() => choose(null)}
            disabled={pending}
            aria-pressed={shown === null}
            className={cn(
              "group flex flex-col gap-2 rounded-sm border p-2 text-left transition-[transform,border-color,background-color] duration-150 active:scale-[0.98]",
              "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text",
              "disabled:cursor-wait",
              shown === null
                ? "border-accent-text bg-raised"
                : "border-line hover:border-ink-3 hover:bg-raised"
            )}
          >
            <Swatch theme={defaultTheme} />
            <span className="flex items-center gap-1.5">
              {saving === DEFAULT_KEY ? (
                <Loader2 aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin text-ink-3" />
              ) : shown === null ? (
                <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-accent-text" />
              ) : (
                <span aria-hidden className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className={cn("min-w-0 text-sm", shown === null ? "text-ink" : "text-ink-2")}>
                Use workspace default ({defaultTheme.label})
              </span>
            </span>
          </button>
        </div>
      ) : null}
      {error && (
        <p role="alert" className="mt-3 border-l-2 border-shut pl-3 text-sm text-shut">
          {error}
        </p>
      )}
      {[
        { label: "Dark", items: dark },
        { label: "Light", items: light },
      ].map((group) => (
        <fieldset key={group.label} className="mt-6">
          <legend className="annot annot-caps text-ink-3">{group.label}</legend>
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {group.items.map((theme) => {
              const selected = theme.id === shown;
              return (
                <button
                  key={theme.id}
                  type="button"
                  onClick={() => choose(theme.id)}
                  disabled={pending}
                  aria-pressed={selected}
                  className={cn(
                    "group flex flex-col gap-2 rounded-sm border p-2 text-left transition-[transform,border-color,background-color] duration-150 active:scale-[0.98]",
                    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text",
                    "disabled:cursor-wait",
                    selected
                      ? "border-accent-text bg-raised"
                      : "border-line hover:border-ink-3 hover:bg-raised"
                  )}
                >
                  <Swatch theme={theme} />
                  <span className="flex items-center gap-1.5">
                    {saving === theme.id ? (
                      <Loader2 aria-hidden className="h-3.5 w-3.5 shrink-0 animate-spin text-ink-3" />
                    ) : selected ? (
                      <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-accent-text" />
                    ) : (
                      <span aria-hidden className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span className={cn("truncate text-sm", selected ? "text-ink" : "text-ink-2")}>
                      {theme.label}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>
      ))}
    </div>
  );
}
