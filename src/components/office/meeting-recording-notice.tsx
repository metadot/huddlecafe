"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useConnectionState, useLocalParticipant, useRoomContext } from "@livekit/components-react";
import { ConnectionState, RoomEvent, type RemoteParticipant } from "livekit-client";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefCallback } from "react";
import { createPortal } from "react-dom";
import { Circle, CircleAlert, CircleCheck, CircleDot, CirclePlay, CircleStop, History, LoaderCircle, MicOff, Play, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import type { Recording as StoredRecording } from "@/lib/meeting-recordings/state";
import { workspacePath } from "@/lib/slug";
import { MEETING_RECORDING_TOPIC } from "@/lib/livekit";
import { useCall } from "./call-provider";
import { MeetingNameInput } from "./meeting-name-input";
import { focusBack, FOLDS, ToolbarButton } from "./toolbar-button";

type Recording = Pick<StoredRecording, "id" | "state"> & { playable: boolean };
type State = { canStart: boolean; recording: Recording | null };

const RecordingLauncher = createContext<RefCallback<HTMLSpanElement> | undefined>(undefined);

export function useRecordingLauncher() {
  return useContext(RecordingLauncher);
}

// The call outlives the room page. Keep one subscription and move its controls
// to the toolbar while the caller is looking at that room.
export function MeetingRecordingProvider({ workspaceId, children }: { workspaceId?: string; children: ReactNode }) {
  const { joined, floorOnScreen } = useCall();
  const { localParticipant, isMicrophoneEnabled } = useLocalParticipant();
  const connected = useConnectionState() === ConnectionState.Connected;
  const [host, setHost] = useState<HTMLSpanElement | null>(null);
  const active = joined && joined.workspaceId === workspaceId && connected && localParticipant.sid;
  const callKey = joined && `${joined.id}:${localParticipant.sid}`;
  return (
    <RecordingLauncher.Provider value={active && floorOnScreen ? setHost : undefined}>
      {active && (
        <RecordingControls
          key={callKey}
          officeId={joined.id}
          roomName={joined.name}
          workspaceSlug={joined.workspaceSlug}
          sid={localParticipant.sid}
          muted={!isMicrophoneEnabled}
          host={floorOnScreen && host?.dataset.recordingLauncher === joined.id ? host : null}
        />
      )}
      {children}
    </RecordingLauncher.Provider>
  );
}

function RecordingControls({ officeId, roomName, workspaceSlug, sid, muted, host }: {
  officeId: string; roomName: string; workspaceSlug: string; sid: string; muted: boolean; host: HTMLSpanElement | null;
}) {
  const [state, setState] = useState<State | null>(null);
  const [recheck, setRecheck] = useState(0);
  const [busy, setBusy] = useState(false);
  const [stopId, setStopId] = useState<string | null>(null);
  const [menu, setMenu] = useState<"setup" | "result" | null>(null);
  const lastLive = useRef<string | null>(null);
  const pathname = usePathname();
  const [error, setError] = useState("");
  const room = useRoomContext();
  const endpoint = `/api/offices/${encodeURIComponent(officeId)}/recording`;
  const listHref = workspacePath(workspaceSlug, "recordings");

  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      let delay = 2000;
      try {
        const result = await fetch(`${endpoint}?sid=${encodeURIComponent(sid)}`, { signal: abort.signal });
        if (!abort.signal.aborted && result.ok) {
          const next: State = await result.json();
          if (abort.signal.aborted) return;
          const item = next.recording;
          if (item?.state === "recording" || item?.state === "queued") {
            if (lastLive.current !== item.id) setMenu(null);
            lastLive.current = item.id;
          } else if (item && item.id === lastLive.current) {
            // Open once for callers who saw this recording, including a late joiner.
            // Repeated polls must not reopen a dismissed result.
            lastLive.current = null;
            setMenu("result");
          }
          // LiveKit wakes us on start and stop. Keep a slower fallback while idle.
          if (!item || item.state === "ready" || item.state === "failed" || item.state === "no_audio") delay = 10_000;
          else if (item.state === "stopping" || (item.state === "processing" && !item.playable)) delay = 500;
          setState(next);
        } else if (!abort.signal.aborted && result.status === 404) {
          setState(null);
        }
      } catch {
        // A brief fetch failure leaves the last recording notice visible.
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(read, delay);
      }
    };
    void read();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [endpoint, sid, recheck]);

  useEffect(() => {
    const refresh = (_data: Uint8Array, sender?: RemoteParticipant, _kind?: unknown, topic?: string) => {
      if (!sender && topic === MEETING_RECORDING_TOPIC) setRecheck((current) => current + 1);
    };
    room.on(RoomEvent.DataReceived, refresh);
    return () => { room.off(RoomEvent.DataReceived, refresh); };
  }, [room]);

  async function send(action: "start" | "stop", title?: string) {
    if (action === "stop" && state?.recording) {
      setStopId(state.recording.id);
      setMenu("result");
    }
    setBusy(true);
    setError("");
    try {
      const result = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, sid, title, id: state?.recording?.id }),
      });
      const payload = await result.json();
      if (!result.ok) throw new Error(payload.error);
      if (action === "start") setMenu(null);
    } catch (failure) {
      if (action === "stop") {
        setStopId(null);
        setMenu(null);
      }
      setError(failure instanceof Error ? failure.message : "Recording request failed.");
    } finally {
      setBusy(false);
      setRecheck((current) => current + 1);
    }
  }

  if (!state) return null;
  const { recording } = state;
  const capturing = recording?.state === "recording" || recording?.state === "queued";
  const stopping = recording?.state === "stopping" || (capturing && recording.id === stopId);
  const live = capturing && !stopping;
  const processing = recording?.state === "processing";
  const saving = processing && !recording.playable;
  const replay = recording?.playable ? `${listHref}?recording=${encodeURIComponent(recording.id)}` : null;
  const empty = recording?.state === "no_audio";
  const failed = recording?.state === "failed";
  const status = stopping ? "Stopping recording…"
    : recording?.state === "queued" ? "Starting audio recording…"
    : live ? "Audio recording"
    : saving ? "Saving recording…"
    : replay ? "Recording ready"
    : empty ? "No audio recorded"
    : failed ? "Recording couldn’t be saved" : null;
  const history = (
    <Link className="inline-flex min-h-9 items-center gap-2 font-medium text-accent-text hover:underline" href={listHref} onClick={() => setMenu(null)}>
      <History aria-hidden className="size-4" />Recording history
    </Link>
  );

  // Outside the room the call is still running, but there is no room toolbar.
  if (!host) {
    if (!status || (!live && !stopping && (pathname === listHref || menu !== "result"))) return null;
    return (
      <section aria-label="Meeting recording" className="sticky top-0 z-10 flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-surface px-4 py-2 text-sm text-ink-2">
        <p className="flex items-center gap-2 font-medium text-ink" role="status">
          {live && <Circle className="size-3 fill-current text-shut" aria-hidden />}
          {status}
        </p>
        {live ? <Button size="sm" variant="outline" onClick={() => void send("stop")} disabled={busy}>Stop recording</Button> : (
          <>
            {replay && <Link href={replay} className="font-medium underline" onClick={() => setMenu(null)}>Listen to recording</Link>}
            {history}
          </>
        )}
        {error && <p role="alert" className="text-shut">{error}</p>}
      </section>
    );
  }

  const canStart = state.canStart && !stopping && !processing && !live;
  const result = !!status && menu !== "setup";
  const label = stopping || saving ? status! : replay ? "Listen to recording"
    : empty || failed ? "Recording details" : canStart ? "Record meeting" : "Meeting recordings";
  return createPortal(
    <>
      <span role="status" className="sr-only">{status}</span>
      {live ? (
        <>
          <ToolbarButton
            label="Stop recording"
            className="flex-col gap-0.5 text-shut hover:text-shut"
            disabled={busy}
            onClick={() => void send("stop")}
          >
            <CircleStop aria-hidden />
            <span aria-hidden className="text-[10px] font-bold leading-none">REC</span>
          </ToolbarButton>
          {error && <p role="alert" className="absolute right-2 top-full rounded-row border border-line bg-surface px-3 py-2 text-sm text-shut shadow-pop">{error}</p>}
        </>
      ) : (
        <Popover open={menu !== null} onOpenChange={(open) => setMenu(open ? (status ? "result" : "setup") : null)}>
          <PopoverTrigger asChild>
            <ToolbarButton label={label} className={status ? undefined : FOLDS}>
              {stopping || saving ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden />
                : replay ? <CirclePlay className="text-accent-text" aria-hidden />
                : empty || failed ? <CircleAlert className="text-ask" aria-hidden /> : <CircleDot aria-hidden />}
            </ToolbarButton>
          </PopoverTrigger>
          <PopoverContent
            aria-label="Meeting recording" align="end" sideOffset={6} collisionPadding={8}
            className="flex max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-1rem)] flex-col gap-3 overflow-y-auto text-sm shadow-pop"
            onOpenAutoFocus={(event) => {
              // Another participant may have stopped the recording while you were typing.
              if (result && recording?.id !== stopId) event.preventDefault();
            }}
            onCloseAutoFocus={(event) => {
              const trigger = host.querySelector("button");
              if (trigger && !trigger.getClientRects().length) {
                event.preventDefault();
                focusBack(trigger)?.focus();
              }
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 font-semibold">
                {result && (stopping || saving) && <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden />}
                {result && replay && <CircleCheck className="size-4 text-open" aria-hidden />}
                {result ? status : canStart ? "Record meeting" : "Meeting recordings"}
              </h3>
              <Button variant="ghost" size="icon" className="-my-2 -mr-2" aria-label="Close recording menu" onClick={() => setMenu(null)}><X aria-hidden /></Button>
            </div>
            {result ? (
              <>
                {saving && <p className="text-ink-2">Recording stopped. You can leave the call and find the audio in your history.</p>}
                {empty && <p className="text-ink-2">The recorder received no microphone audio. Unmute a microphone and try again.</p>}
                {failed && <p className="text-ink-2">There’s no replay for this attempt. Check that a microphone is on and try again.</p>}
                {replay && (
                  <>
                    {processing && <p className="text-ink-2">You can listen while the transcript is being prepared.</p>}
                    <Button asChild>
                      <Link href={replay} onClick={() => setMenu(null)}><Play aria-hidden />Listen to recording</Link>
                    </Button>
                  </>
                )}
                {canStart && <Button variant="outline" onClick={() => setMenu("setup")}>Record another meeting</Button>}
              </>
            ) : canStart && (
              <form className="flex flex-col gap-3" onSubmit={(event) => {
                event.preventDefault();
                void send("start", String(new FormData(event.currentTarget).get("title")));
              }}>
                <MeetingNameInput defaultValue={roomName} />
                <p className="text-ink-2">This records everyone’s microphone audio. People in the call can replay it and read the transcript for seven days.</p>
                {muted && <p className="flex items-start gap-2 text-ask"><MicOff className="mt-0.5 size-4 shrink-0" aria-hidden />Your microphone is muted. Unmute to include your voice.</p>}
                <Button type="submit" disabled={busy}>Start audio recording</Button>
              </form>
            )}
            {error && <p role="alert" className="text-shut">{error}</p>}
            <div className="border-t border-line pt-2">{history}</div>
          </PopoverContent>
        </Popover>
      )}
    </>,
    host,
  );
}
