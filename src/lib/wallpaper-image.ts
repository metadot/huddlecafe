import { moodOf, type Mood } from "@/lib/mood";
import { WALLPAPER_CARD, WALLPAPER_SHRINK_SIDE } from "@/lib/wallpapers";

/** A picture ready to hang: itself, a small copy for its card on the floor, and its mood. */
export type PreparedWallpaper = { blob: Blob; card: Blob; mood: Mood };

/**
 * A picked picture, shrunk to what a wall needs, so a phone photo of 12 MB is
 * not what every visitor downloads. It also drops what a camera writes into a
 * file, such as where the photo was taken. Throws when the browser cannot read it.
 */
export async function shrinkWallpaper(file: File): Promise<PreparedWallpaper> {
  const picture = await createImageBitmap(file);
  try {
    const scale = Math.min(1, WALLPAPER_SHRINK_SIDE / Math.max(picture.width, picture.height));
    const { canvas } = drawn(picture, Math.max(1, Math.round(picture.width * scale)), Math.max(1, Math.round(picture.height * scale)));
    // The card shows the middle of the picture, as the wall does.
    const small = drawn(picture, WALLPAPER_CARD.width, WALLPAPER_CARD.height);
    const speck = drawn(picture, 64, 40);
    return {
      blob: await encode(canvas),
      card: await encode(small.canvas),
      mood: moodOf(speck.context.getImageData(0, 0, 64, 40).data),
    };
  } finally {
    picture.close();
  }
}

/** The picture filling a canvas of this size, cropped evenly to fit. */
function drawn(picture: ImageBitmap, width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("No canvas");
  const scale = Math.max(width / picture.width, height / picture.height);
  const [w, h] = [picture.width * scale, picture.height * scale];
  context.drawImage(picture, (width - w) / 2, (height - h) / 2, w, h);
  return { canvas, context };
}

/**
 * WebP where the browser can write it. One that cannot answers with a PNG,
 * which is far larger than a photo needs to be: JPEG then.
 */
async function encode(canvas: HTMLCanvasElement): Promise<Blob> {
  const as = (type: string, quality: number) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  const webp = await as("image/webp", 0.86);
  const blob = webp?.type === "image/webp" ? webp : await as("image/jpeg", 0.88);
  if (!blob) throw new Error("No image");
  return blob;
}
