/**
 * Whether focus is where it is because of the keyboard. `:focus-visible` cannot
 * say: a menu closed with the mouse gives its button the focus back, and the
 * browser counts that as visible focus.
 */
let keyboard = false;
if (typeof window !== "undefined") {
  window.addEventListener("keydown", () => { keyboard = true; }, true);
  window.addEventListener("pointerdown", () => { keyboard = false; }, true);
}

export const focusedByKeyboard = () => keyboard;
