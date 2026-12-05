/** Restore focus lost with an extension, without stealing a new focus. */
export function restoreRoomFocus() {
  queueMicrotask(() => {
    if (document.activeElement === document.body) {
      (
        document.querySelector<HTMLElement>("[data-extras-visibility]") ??
        document.querySelector<HTMLElement>("[data-office-header] h2")
      )?.focus();
    }
  });
}
