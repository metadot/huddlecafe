export type MediaDevice = "microphone" | "camera" | "screen";
export type MediaFailureReason = "permission-blocked" | "not-found" | "busy" | "cancelled" | "other";

function reasonFromName(name: string): MediaFailureReason {
  return name === "NotAllowedError" ? "permission-blocked" : name === "NotFoundError" ? "not-found" : name === "NotReadableError" ? "busy" : name === "AbortError" ? "cancelled" : "other";
}
export function mediaFailureReason(error: unknown): MediaFailureReason { return reasonFromName(errorDetails(error).name); }

/** Reads name and message from an Error or a DOMException-like object. */
function errorDetails(error: unknown): { name: string; message: string } {
  if (typeof error !== "object" || error === null) {
    return { name: "", message: "" };
  }
  const { name, message } = error as { name?: unknown; message?: unknown };
  return {
    name: typeof name === "string" ? name : "",
    message: typeof message === "string" ? message : "",
  };
}

/**
 * Turns a failed media toggle into a message for the voice panel. Returns null
 * when the user simply closed the screen picker.
 */
export function describeMediaError(device: "screen", error: unknown): string | null;
export function describeMediaError(device: "microphone" | "camera", error: unknown): string;
export function describeMediaError(device: MediaDevice, error: unknown): string | null;
export function describeMediaError(device: MediaDevice, error: unknown): string | null {
  const { name, message } = errorDetails(error);
  const reason = reasonFromName(name);
  if (device === "screen" && reason === "cancelled") {
    return null;
  }
  if (device === "screen" && reason === "permission-blocked") {
    // Browsers report a closed picker as NotAllowedError too. Only an OS or
    // policy block says so in the message.
    return /system|policy/i.test(message)
      ? "Screen sharing is blocked. Allow it for your browser in system settings."
      : null;
  }
  if (reason === "permission-blocked") {
    return `Your browser blocked the ${device}. Allow access in the site settings.`;
  }
  if (reason === "not-found") {
    return `No ${device} was found.`;
  }
  if (reason === "busy") {
    return `Your ${device} is in use by another app.`;
  }
  return device === "screen"
    ? "Couldn't share your screen."
    : `Couldn't turn the ${device} on or off.`;
}
