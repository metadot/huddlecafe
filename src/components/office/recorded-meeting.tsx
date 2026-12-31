"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useSyncExternalStore, useTransition } from "react";
import type { MeetingRecap, SavedSegment } from "@/lib/meeting-recordings/payload";

const localDate = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});
const subscribeNever = () => () => {};

export function RecordingTime({ at }: { at: number }) {
  // Only the browser knows the viewer's time zone. Never flash the server's clock.
  const mounted = useSyncExternalStore(subscribeNever, () => true, () => false);
  return <time dateTime={new Date(at).toISOString()}>{mounted ? localDate.format(at) : "…"}</time>;
}

// Only mounted while an attendee is waiting on this page. Refresh the server
// data in place, so arriving transcript lines never reset the audio element.
export function RefreshPendingRecording() {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  useEffect(() => {
    if (refreshing) return;
    const timer = setTimeout(() => startTransition(() => router.refresh()), 3000);
    return () => clearTimeout(timer);
  }, [refreshing, router]);
  return null;
}

export function RecordedMeeting({ id, transcript, recap, processing }: {
  id: string; transcript: SavedSegment[] | null; recap: MeetingRecap | null; processing: boolean;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const byId = new Map(transcript?.map((line) => [line.id, line]));
  const seek = (line: SavedSegment) => {
    if (audio.current) audio.current.currentTime = line.startMs / 1000;
  };
  const anchors = (ids: string[]) => ids.map((anchor) => {
    const line = byId.get(anchor);
    return line && <Timestamp key={anchor} line={line} seek={seek} />;
  });

  return <div className="space-y-7">
    <audio ref={audio} controls preload="metadata" className="w-full" aria-label="Meeting audio"
      src={`/api/meeting-recordings/${encodeURIComponent(id)}/audio`} />
    {recap && <section aria-labelledby="recording-recap">
      <h2 id="recording-recap" className="mb-2 text-lg font-semibold text-ink">AI recap</h2>
      <p>{recap.overview}</p>
      {recap.decisions.length > 0 && <>
        <h3 className="mb-1 mt-4 font-medium text-ink">Decisions</h3>
        <ul className="list-disc space-y-2 pl-5">{recap.decisions.map((item, index) => (
          <li key={index}>{item.text} {anchors(item.evidence)}</li>
        ))}</ul>
      </>}
      {recap.action_items.length > 0 && <>
        <h3 className="mb-1 mt-4 font-medium text-ink">Action items</h3>
        <ul className="list-disc space-y-2 pl-5">{recap.action_items.map((item, index) => (
          <li key={index}>
            {item.text} {item.owner && <span className="text-ink-2"> · {item.owner}</span>}
            {item.due && <span className="text-ink-2"> · {item.due}</span>} {anchors(item.evidence)}
          </li>
        ))}</ul>
      </>}
    </section>}
    <section aria-labelledby="recording-transcript">
      <h2 id="recording-transcript" className="mb-2 text-lg font-semibold text-ink">Transcript</h2>
      {processing ? <p role="status">Preparing transcript…</p> : transcript === null ? <p>Transcript unavailable.</p> : transcript.length === 0 ? <p>No speech detected.</p> : (
        <ol className="divide-y divide-line">{transcript.map((line) => (
          <li key={line.id} className="flex items-start gap-3 py-3">
            <Timestamp line={line} seek={seek} />
            <div className="min-w-0 break-words"><p className="font-medium text-ink">{line.speaker}</p><p>{line.text}</p></div>
          </li>
        ))}</ol>
      )}
    </section>
  </div>;
}

function Timestamp({ line, seek }: { line: SavedSegment; seek: (line: SavedSegment) => void }) {
  const seconds = Math.floor(line.startMs / 1000);
  const text = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return <button type="button" onClick={() => seek(line)} aria-label={`Seek to ${text}`}
    className="inline-flex min-w-11 shrink-0 justify-center rounded-sm border border-line px-2 py-0.5 text-xs tabular-nums text-accent-text hover:bg-raised focus-visible:outline-2 focus-visible:outline-accent-text">
    {text}
  </button>;
}
