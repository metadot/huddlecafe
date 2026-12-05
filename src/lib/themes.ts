/**
 * The themes an admin can choose for a workspace.
 *
 * GENERATED FILE, do not edit. Regenerate with `make themes`.
 *
 * A theme is 16 custom properties and nothing else; the contract and the reasoning
 * behind it are in DESIGN.md. To add one, put its published palette in
 * scripts/theme-palettes.mjs, import the CSS in src/app/globals.css, and run
 * `make themes`. The checker refuses a theme whose colours cannot carry text at WCAG AA.
 */
export type ThemeMode = "dark" | "light";

export interface Theme {
  id: string;
  label: string;
  mode: ThemeMode;
}

export const THEMES: readonly Theme[] = [
  { id: "tokyo-night", label: "Tokyo Night", mode: "dark" },
  { id: "catppuccin-mocha", label: "Catppuccin Mocha", mode: "dark" },
  { id: "gruvbox-dark", label: "Gruvbox Dark", mode: "dark" },
  { id: "nord", label: "Nord", mode: "dark" },
  { id: "everforest-dark", label: "Everforest Dark", mode: "dark" },
  { id: "rose-pine", label: "Rosé Pine", mode: "dark" },
  { id: "tokyo-day", label: "Tokyo Day", mode: "light" },
  { id: "catppuccin-latte", label: "Catppuccin Latte", mode: "light" },
  { id: "gruvbox-light", label: "Gruvbox Light", mode: "light" },
  { id: "nord-snow", label: "Nord Snow Storm", mode: "light" },
  { id: "everforest-light", label: "Everforest Light", mode: "light" },
  { id: "rose-pine-dawn", label: "Rosé Pine Dawn", mode: "light" },
] as const;

export const DEFAULT_THEME = "tokyo-night";

export function isThemeId(value: unknown): value is string {
  return typeof value === "string" && THEMES.some((t) => t.id === value);
}

/** Falls back to the default rather than throwing: a stale id must not break a page. */
export function resolveTheme(value: unknown): string {
  return isThemeId(value) ? value : DEFAULT_THEME;
}
