import { WALLPAPER_SHRINK_SIDE } from "@/lib/wallpapers";

/**
 * A picked picture, shrunk to what a wall needs, so a phone photo of 12 MB is
 * not what every visitor downloads. It also drops what a camera writes into a
 * file, such as where the photo was taken. Throws when the browser cannot read it.
 */
export async function shrinkWallpaper(file: File): Promise<Blob> {
  const picture = await createImageBitmap(file);
  try {
    const scale = Math.min(1, WALLPAPER_SHRINK_SIDE / Math.max(picture.width, picture.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(picture.width * scale));
    canvas.height = Math.max(1, Math.round(picture.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No canvas");
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    const encode = (type: string, quality: number) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
    // A browser that cannot write WebP answers with a PNG, which is far larger
    // than a photo needs to be: JPEG then.
    const webp = await encode("image/webp", 0.86);
    const blob = webp?.type === "image/webp" ? webp : await encode("image/jpeg", 0.88);
    if (!blob) throw new Error("No image");
    return blob;
  } finally {
    picture.close();
  }
}
