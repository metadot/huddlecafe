import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { NextRequest, NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { readCapped } from "@/lib/http";
import { chatImageDimensions, sniffChatImage } from "@/lib/chat-images";
import { canControlRoom, roomAuthority } from "@/lib/room-extensions/server";
import { WALLPAPER_CARD, WALLPAPER_MAX_BYTES, WALLPAPER_MAX_SIDE, uploadWallpaper } from "@/lib/wallpapers";
import { discardWallpaper, swapWallpaper, sweepWallpapers, wallpaperCardPath, wallpaperDirectory, wallpaperPath, wallpaperVersion } from "@/lib/wallpaper-files";

type Context = { params: Promise<{ officeId: string }> };

const fail = (status: number, error: string) => NextResponse.json({ error }, { status });
/** Room for the multipart boundaries around the file. */
const ENVELOPE_BYTES = 64 * 1024;
const TOO_BIG = "Pictures can be up to 8 MB.";
const UNREADABLE = "The upload could not be read.";

/** The mood the browser measured, "<hue> <chroma>"; anything else is no mood. */
function sentMood(value: FormDataEntryValue | null) {
  const match = typeof value === "string" ? /^(\d{1,3}) (0(?:\.\d{1,4})?)$/.exec(value) : null;
  return match ? { hue: Number(match[1]), chroma: Number(match[2]) } : null;
}

/** Why this person may not decorate this room, or null when they may. */
function refusal(store: Parameters<typeof roomAuthority>[0], userId: string, officeId: string) {
  const authority = roomAuthority(store, userId, officeId);
  if (!authority) return fail(404, "This room is no longer available.");
  return canControlRoom(authority, userId) ? null : fail(403, "Only the person whose room it is, or whoever runs the workspace, can change its wallpaper.");
}

/**
 * Hang your own picture in a room. A route handler rather than a server action,
 * like the other uploads, because it carries a file. The bytes decide the type
 * (never SVG), and the room names a new version each time.
 */
export async function POST(request: NextRequest, { params }: Context) {
  const user = await getCurrentUser();
  if (!user) return fail(401, "Your session expired. Sign in again.");
  const { officeId } = await params;
  // Before the body is read, so nobody else can make the server take one in.
  const early = refusal(db, user.id, officeId);
  if (early) return early;

  const raw = await readCapped(request, WALLPAPER_MAX_BYTES + WALLPAPER_CARD.maxBytes + ENVELOPE_BYTES).catch(() => undefined);
  if (raw === null) return fail(413, TOO_BIG);
  if (!raw) return fail(400, UNREADABLE);
  let form: FormData;
  try {
    form = await new Response(raw, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return fail(400, UNREADABLE);
  }
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) return fail(400, UNREADABLE);
  if (file.size > WALLPAPER_MAX_BYTES) return fail(413, TOO_BIG);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const mime = sniffChatImage(bytes);
  if (!mime) return fail(415, "Use a PNG, JPEG, GIF or WebP picture.");
  const size = chatImageDimensions(bytes, mime);
  if (!size || size.width > WALLPAPER_MAX_SIDE || size.height > WALLPAPER_MAX_SIDE) {
    return fail(415, "That picture is too large. Try a smaller one.");
  }

  // The small copy for the floor. Optional: without one the picture itself is shown there.
  const small = form.get("card");
  const card = small instanceof File && small.size > 0 && small.size <= WALLPAPER_CARD.maxBytes ? new Uint8Array(await small.arrayBuffer()) : null;
  const cardMime = card && sniffChatImage(card);
  const cardSize = card && cardMime ? chatImageDimensions(card, cardMime) : null;
  if (small !== null && (!cardSize || cardSize.width > WALLPAPER_CARD.maxSide || cardSize.height > WALLPAPER_CARD.maxSide)) return fail(415, UNREADABLE);

  const version = nanoid(10);
  const target = wallpaperPath(officeId, version);
  const cardTarget = wallpaperCardPath(officeId, version);
  if (!target || !cardTarget) return fail(400, UNREADABLE);
  const wallpaper = uploadWallpaper(version, sentMood(form.get("mood")));
  const abandon = () => Promise.all([`${target}.part`, target, `${cardTarget}.part`, cardTarget].map((file) => unlink(file).catch(() => {})));
  let outcome: { denied: NextResponse } | { replaced: string | null };
  try {
    await mkdir(wallpaperDirectory(), { recursive: true });
    // Written aside and renamed, so a reader never sees half a picture.
    await writeFile(`${target}.part`, bytes);
    await rename(`${target}.part`, target);
    if (card) {
      await writeFile(`${cardTarget}.part`, card);
      await rename(`${cardTarget}.part`, cardTarget);
    }
    // Asked again with the write: they may have lost the room meanwhile.
    outcome = db.transaction((tx) => {
      const denied = refusal(tx, user.id, officeId);
      return denied ? { denied } : { replaced: swapWallpaper(tx, officeId, wallpaper) };
    });
  } catch (error) {
    await abandon();
    console.error("Failed to store a wallpaper:", error);
    return fail(503, "The picture could not be saved. Please try again.");
  }
  if ("denied" in outcome) {
    await abandon();
    return outcome.denied;
  }
  await discardWallpaper(officeId, outcome.replaced);
  await sweepWallpapers(db);
  return NextResponse.json({ wallpaper }, { status: 201 });
}

/**
 * The room's own picture, to the people who can see the room: members of its
 * workspace. Anyone else gets the 404 an unknown room gets. Only the file the
 * room names now is ever served.
 */
export async function GET(request: NextRequest, { params }: Context) {
  const viewer = await getCurrentUser();
  if (!viewer) return new NextResponse(null, { status: 401 });
  const { officeId } = await params;

  const wantsCard = new URL(request.url).searchParams.get("size") === "card";

  // Twice at most: a picture replaced while it was being read is looked up again.
  for (let attempt = 0; attempt < 2; attempt++) {
    const version = wallpaperVersion(roomAuthority(db, viewer.id, officeId)?.office.wallpaper);
    const file = version ? wallpaperPath(officeId, version) : null;
    if (!version || !file) break;
    // Revalidated on every use and answered only after the check above, so
    // leaving the workspace loses the cached copy too; unchanged costs a 304.
    const caching = { ETag: `"${version}${wantsCard ? "-card" : ""}"`, "Cache-Control": "private, no-cache" };
    if (request.headers.get("if-none-match") === caching.ETag) return new NextResponse(null, { status: 304, headers: caching });
    const cardFile = wantsCard ? wallpaperCardPath(officeId, version) : null;
    const bytes = (cardFile && await readFile(cardFile).catch(() => null)) || await readFile(file).catch(() => null);
    if (!bytes) continue;
    const body = new Uint8Array(bytes);
    const mime = sniffChatImage(body);
    if (!mime) break;
    return new NextResponse(body, {
      headers: {
        "Content-Type": mime,
        "Content-Length": String(body.length),
        ...caching,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
        "Content-Disposition": "inline",
      },
    });
  }
  return new NextResponse(null, { status: 404 });
}
