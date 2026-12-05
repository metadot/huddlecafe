/**
 * The browser half of chat images: which pasted or dropped files to take, and
 * getting them to the server. See src/lib/chat-images.ts for the rules the
 * server enforces again on its own.
 */

export const CHAT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const CHAT_IMAGE_ACCEPT = CHAT_IMAGE_TYPES.join(",");
const MAX_BYTES = 10 * 1024 * 1024;
export const CHAT_IMAGES_PER_MESSAGE = 4;

/** Where an image's bytes are served, to the people who can read its message. */
export function chatImageUrl(id: string): string {
  return `/api/chat/images/${encodeURIComponent(id)}`;
}

/** Why a file cannot be attached, or null when it can. */
export function chatImageProblem(file: File): string | null {
  if (!CHAT_IMAGE_TYPES.includes(file.type)) return `${file.name || "That file"} isn't a PNG, JPEG, GIF or WebP image.`;
  if (file.size > MAX_BYTES) return `${file.name || "That image"} is larger than 10 MB.`;
  return null;
}

/**
 * The images on a clipboard. Copying from Word, Excel or a web page puts a
 * picture of the text there too; when there is real text, the paste is text.
 */
export function pastedImages(data: DataTransfer): File[] {
  if (data.getData("text/plain")) return [];
  return [...data.files].filter((file) => file.type.startsWith("image/"));
}

/** The server reads the size from the file itself; nothing else is sent. */
export async function uploadChatImage(file: File, signal?: AbortSignal): Promise<{ id: string }> {
  const body = new FormData();
  body.set("file", file);
  const response = await fetch("/api/chat/images", { method: "POST", body, signal });
  const result = await response.json().catch(() => ({})) as { id?: string; error?: string };
  if (!response.ok || !result.id) throw new Error(result.error || "The image could not be uploaded. Please try again.");
  return { id: result.id };
}

/** Best effort: an unsent upload left behind is swept by the server in a day. */
export function discardChatImage(id: string): void {
  void fetch(`/api/chat/images/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
}
