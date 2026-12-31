import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft, Play } from "lucide-react";
import { RecordedMeeting, RecordingTime, RefreshPendingRecording } from "@/components/office/recorded-meeting";
import { RecordingActions } from "@/components/office/recording-actions";
import { getCurrentUser } from "@/lib/auth";
import { meetingRecordingConfig } from "@/lib/meeting-recordings/config";
import type { MeetingRecap, SavedSegment } from "@/lib/meeting-recordings/payload";
import { visibleMeetingRecordings, visibleRecording } from "@/lib/meeting-recordings/state";
import { workspacePath } from "@/lib/slug";
import { resolveWorkspaceForPage } from "@/lib/workspace-pages";

export default async function RecordingsPage({ params, searchParams }: {
  params: Promise<{ workspaceSlug: string }>; searchParams: Promise<{ recording?: string | string[] }>;
}) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const { workspaceSlug } = await params;
  const { recording } = await searchParams;
  const id = typeof recording === "string" ? recording : undefined;
  const resolved = await resolveWorkspaceForPage(workspaceSlug);
  if (!resolved.success || !resolved.data) redirect("/");
  const workspace = resolved.data;
  const href = workspacePath(workspace.slug, "recordings");
  if (!workspace.canonical) redirect(id ? `${href}?recording=${encodeURIComponent(id)}` : href);
  const selected = id ? visibleRecording(id, user.id, workspace.id) : null;
  if (id && !selected) redirect(href);
  const recordings = selected ? [] : visibleMeetingRecordings(workspace.id, user.id);
  if (!selected && !recordings.length && meetingRecordingConfig()?.workspaceId !== workspace.id) redirect(workspacePath(workspace.slug));
  const pending = selected?.state === "processing" || recordings.some((item) => item.state === "stopping" || item.state === "processing");

  return <div className="min-w-0 flex-1 overflow-auto">
    <div className="mx-auto max-w-3xl space-y-6 px-5 pb-8 pt-16 text-ink-2 sm:px-8 md:pt-8">
      {selected ? <>
        <Link href={href} className="inline-flex items-center gap-2 text-sm text-accent-text hover:underline">
          <ArrowLeft className="size-4" aria-hidden />Recording history
        </Link>
        <header>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="text-2xl font-semibold text-ink [overflow-wrap:anywhere]">{selected.title}</h1>
            {selected.canManage && <RecordingActions workspaceId={workspace.id} id={selected.id} title={selected.title} />}
          </div>
          <p className="mt-1 text-sm">
            <RecordingTime at={selected.createdAt} /> · Available until <RecordingTime at={selected.expiresAt} />
          </p>
        </header>
        <RecordedMeeting key={selected.id} id={selected.id} processing={selected.state === "processing"}
          transcript={selected.transcript ? JSON.parse(selected.transcript) as SavedSegment[] : null}
          recap={selected.recap ? JSON.parse(selected.recap) as MeetingRecap : null} />
      </> : <>
        <header className="space-y-1">
          <h1 className="text-2xl font-semibold text-ink">Meeting recordings</h1>
          <p className="text-sm">Recordings from meetings you attended are available for seven days.</p>
        </header>
        {recordings.length === 0 ? <p>No recent recordings.</p> : (
          <ul className="divide-y divide-line border-y border-line">
            {recordings.map(({ id, title, createdAt, state, durationMs, canManage }) => {
              const playable = state === "ready" || (state === "processing" && durationMs !== null);
              const note = state === "no_audio" ? "No audio recorded"
                : state === "failed" ? "Recording couldn’t be saved"
                : state === "stopping" ? "Stopping recording…"
                : state === "processing" ? (playable ? "Preparing transcript…" : "Saving recording…") : null;
              const description = <span className="flex min-w-0 flex-col gap-1">
                <span className="font-medium text-ink [overflow-wrap:anywhere]">{title}</span>
                <span className="text-sm"><RecordingTime at={createdAt} /></span>
                {note && <span className="text-sm">{note}</span>}
              </span>;
              return <li key={id} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:gap-3">
                {playable ? (
                  <Link className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-sm px-3 py-2 hover:bg-raised"
                    href={`${href}?recording=${encodeURIComponent(id)}`}>
                    {description}
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-accent-text">
                      <Play aria-hidden className="size-4" />Listen
                    </span>
                  </Link>
                ) : <div className="min-w-0 flex-1 px-3 py-2">{description}</div>}
                {canManage && <RecordingActions workspaceId={workspace.id} id={id} title={title} />}
              </li>;
            })}
          </ul>
        )}
      </>}
      {pending && <RefreshPendingRecording />}
    </div>
  </div>;
}
