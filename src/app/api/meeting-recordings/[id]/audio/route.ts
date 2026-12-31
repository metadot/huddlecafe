import { eq, sql } from "drizzle-orm";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { meetingRecordingAudio } from "@/lib/db/schema";
import { canPlayRecording } from "@/lib/meeting-recordings/state";

type Context = { params: Promise<{ id: string }> };

function rangeOf(header: string, length: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]));
  const end = Math.min(length - 1, match[1] && match[2] ? Number(match[2]) : length - 1);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end ? { start, end } : null;
}

async function serve(request: Request, { params }: Context, head = false) {
  const user = await getCurrentUser();
  const { id } = await params;
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (!user || !canPlayRecording(id, user.id)) return new Response(null, { status: 404, headers });
  const data = db.select({ total: sql<number>`length(${meetingRecordingAudio.audio})` }).from(meetingRecordingAudio)
    .where(eq(meetingRecordingAudio.recordingId, id)).get();
  if (!data) return new Response(null, { status: 404, headers });

  const { total } = data;
  headers.set("Content-Type", "audio/mp4");
  headers.set("Accept-Ranges", "bytes");
  headers.set("X-Content-Type-Options", "nosniff");
  const requested = request.headers.get("range");
  if (requested && !head) {
    const range = rangeOf(requested, total);
    if (!range) {
      headers.set("Content-Range", `bytes */${total}`);
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = range;
    headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
    headers.set("Content-Length", String(end - start + 1));
    const part = db.select({ audio: sql<Buffer>`substr(${meetingRecordingAudio.audio}, ${start + 1}, ${end - start + 1})` })
      .from(meetingRecordingAudio).where(eq(meetingRecordingAudio.recordingId, id)).get();
    return part ? new Response(new Uint8Array(part.audio), { status: 206, headers }) : new Response(null, { status: 404 });
  }
  headers.set("Content-Length", String(total));
  if (head) return new Response(null, { headers });
  const complete = db.select({ audio: meetingRecordingAudio.audio }).from(meetingRecordingAudio)
    .where(eq(meetingRecordingAudio.recordingId, id)).get();
  return complete ? new Response(new Uint8Array(complete.audio), { headers }) : new Response(null, { status: 404 });
}

export function GET(request: Request, context: Context) {
  return serve(request, context);
}

export function HEAD(request: Request, context: Context) {
  return serve(request, context, true);
}
