import { readFile } from "node:fs/promises";
import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { sharesWorkspace } from "@/lib/access";
import { getCurrentUser } from "@/lib/auth";
import { sniffChatImage } from "@/lib/chat-images";
import { avatarPath, avatarVersion } from "@/lib/avatars";

type Context = { params: Promise<{ userId: string }> };

/**
 * Someone's profile picture, to them and to anyone who shares a workspace
 * with them, the same people who see their name and presence. Anyone else
 * gets the 404 an unknown id gets. The account says which stored picture
 * that is; a file it does not point at is never served.
 */
export async function GET(request: NextRequest, { params }: Context) {
  const viewer = await getCurrentUser();
  if (!viewer) return new NextResponse(null, { status: 401 });
  const { userId } = await params;

  if (userId !== viewer.id && !sharesWorkspace(db, viewer.id, userId)) {
    return new NextResponse(null, { status: 404 });
  }

  // The picture the account names now, as a file to read.
  const current = () => {
    const account = db.select({ avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, userId)).get();
    const version = avatarVersion(userId, account?.avatarUrl);
    const file = version ? avatarPath(userId, version) : null;
    return version && file ? { version, file } : null;
  };
  let picture = current();
  if (!picture) return new NextResponse(null, { status: 404 });
  // Revalidated on every use (no-cache) and answered only after the access
  // check above, as chat images are, so losing access or a removed picture
  // loses the cached copy too; an unchanged picture costs a 304.
  if (request.headers.get("if-none-match") === `"${picture.version}"`) {
    return new NextResponse(null, { status: 304, headers: { ETag: `"${picture.version}"`, "Cache-Control": "private, no-cache" } });
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(picture.file);
  } catch {
    // Replaced (or removed) while it was being read: look once more, so a
    // colleague gets the new face rather than a 404 and initials.
    const again = current();
    if (!again || again.version === picture.version) return new NextResponse(null, { status: 404 });
    picture = again;
    try {
      bytes = await readFile(picture.file);
    } catch {
      return new NextResponse(null, { status: 404 });
    }
  }
  const caching = { ETag: `"${picture.version}"`, "Cache-Control": "private, no-cache" };
  const body = new Uint8Array(bytes);
  const mime = sniffChatImage(body);
  if (!mime) return new NextResponse(null, { status: 404 });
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
