/** A field somebody can be part way through. */
const TYPING = "input, textarea, select, [contenteditable=\"true\"]";
/** Anything standing over the chat, whose focus is its own to give back. */
const LAYER = "[role=\"dialog\"], [role=\"alertdialog\"], [role=\"menu\"]";

/**
 * Put focus in a chat's message box when the chat opens.
 *
 * History can take a moment, and the box takes no typing until it is in, so by
 * then you may have moved on: a field you have started typing in, or a dialog
 * on top, keeps its focus. `openedFrom` is where you were as the chat opened.
 * If that was a field (the search that found this person), its work is done.
 */
export function focusComposer(
  field: HTMLElement,
  openedFrom: Element | null,
  page: Pick<Document, "activeElement"> = document,
): void {
  const active = page.activeElement;
  if (active === field) return;
  if (active?.closest(LAYER)) return;
  if (active && active !== openedFrom && active.matches(TYPING)) return;
  field.focus({ preventScroll: true });
}
