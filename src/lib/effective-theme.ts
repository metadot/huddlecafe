import { isThemeId, resolveTheme } from "./themes";

/**
 * The palette a person actually sees in a workspace.
 *
 * Their own choice (`workspace_members.theme`) wins when it still names a
 * live theme. No choice — or one retired since — follows the workspace's
 * theme, which is the default an owner or admin sets for everyone, and that
 * in turn falls back to the app default. A retired user choice must not pin
 * the person to the app default while the workspace has a perfectly good
 * theme of its own, so validity is checked here rather than handing the raw
 * pair to `resolveTheme`.
 */
export function effectiveTheme(
  userTheme: string | null | undefined,
  workspaceTheme: string | null | undefined
): string {
  return isThemeId(userTheme) ? userTheme : resolveTheme(workspaceTheme);
}
