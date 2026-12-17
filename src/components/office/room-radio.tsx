"use client";

import { useContext, useRef, useState, useSyncExternalStore } from "react";
import { Headphones, Play, Radio, Volume2, VolumeX } from "lucide-react";
import { changeRoomRadio } from "@/actions/room-radio";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { stations, type Snapshot, type StationId } from "@/lib/room-radio/catalog";
import type { RadioSession } from "@/lib/room-radio/session";
import { cn } from "@/lib/utils";
import { RadioContext } from "./radio-runtime";
import { RadioBars } from "./radio-indicator";

type Station = (typeof stations)[number];
type View = ReturnType<RadioSession["get"]>;

function status(view: View) {
  if (!view.ready) return "Checking room radio…";
  if (!view.following) return "Silent for you";
  if (view.deafened || view.muted) return "Muted for you";
  return view.playing ? "Listening" : "Connecting…";
}

function Presets({ selected, disabled, choose }: {
  selected?: Station;
  disabled: boolean;
  choose: (station: Station) => void;
}) {
  return (
    <div role="group" aria-label="Stations" className="grid sm:grid-cols-5 sm:gap-3">
      {stations.map(station => (
        <button key={station.id} type="button" aria-pressed={selected === station}
          aria-label={`${station.name}, ${station.genre}`} disabled={disabled}
          onClick={() => choose(station)}
          className="group flex min-h-11 items-center gap-3 rounded-sm border border-transparent p-1 text-left enabled:hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text aria-pressed:border-accent-text sm:flex-col sm:items-stretch sm:gap-2 sm:p-1.5">
          <span aria-hidden className="aspect-square w-9 shrink-0 rounded-xs bg-[length:300%_200%] sm:w-full"
            style={{ backgroundImage: "url(/radio-covers.webp)", backgroundPosition: station.cover }} />
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-2 pr-1 sm:block sm:pb-1 sm:pl-0.5 sm:pr-0">
            <span className="block font-semibold group-aria-pressed:text-accent-text">{station.name}</span>
            <span className="block text-sm text-ink-2">{station.genre}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

function Playback({ radio, view }: { radio: RadioSession; view: View }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button size="lg" variant="ghost" className="px-2" onClick={radio.mute}>
        {view.muted ? <VolumeX /> : <Volume2 />}{view.muted ? "Unmute" : "Mute"}
      </Button>
      {view.deviceVolume ? <p className="text-sm">Use device volume.</p> :
        <label className="flex min-w-28 flex-1 items-center gap-2">
          <input type="range" min="0" max="100" value={view.volume} onChange={(e) => radio.volume(e.currentTarget.valueAsNumber)}
            aria-label="Radio volume" className="h-11 min-w-0 flex-1 accent-accent-text" />
          <span className="annot w-10 text-right">{view.volume}%</span>
        </label>}
      <Button size="lg" variant="outline" className="grow px-3 sm:grow-0" onClick={() => radio.stop()}>Stop listening</Button>
      {view.deafened && <p className="w-full text-sm text-ink-2">Deafen silences voice and radio.</p>}
    </div>
  );
}

function RadioPanel({ radio, view }: { radio: RadioSession; view: View }) {
  const [draft, setDraft] = useState<{ station: Station; base: Snapshot }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const room = view.room;
  const live = stations.find(s => s.id === room?.stationId);
  const conflict = draft && (draft.base.revision !== room?.revision || draft.base.generation !== room?.generation);
  const selected = draft?.station ?? live ?? (room?.canTune ? stations[0] : undefined);
  const changing = room?.canTune && selected && selected !== live;
  const canStart = !view.following && !view.capture;
  function choose(station: Station) {
    if (!room || busy) return;
    setDraft(station === live ? undefined : { station, base: room });
    setMessage("");
  }
  async function tune(base: Snapshot, stationId: StationId | null, listen = false) {
    if (busy || !view.ready) return;
    setBusy(true);
    let confirmed: Snapshot | undefined;
    setMessage("");
    try {
      const result = await changeRoomRadio(radio.caller, {
        generation: base.generation, expectedRevision: base.revision,
        ...(stationId ? { type: "tune", stationId } : { type: "off" }),
      });
      if (result.success) {
        confirmed = result;
        setDraft(undefined);
        if (result.warning) setMessage("Saved. Other callers may take a moment to catch up.");
      } else if (result.retryAfterMs) {
        setMessage(`Try again in ${Math.ceil(result.retryAfterMs / 1000)} seconds.`);
      } else if (result.code === "RADIO_CONFLICT" || result.code === "RADIO_GENERATION_CHANGED") {
        setMessage("The room changed. Check what’s on air before tuning.");
      } else {
        setMessage("Couldn’t tune this room. Check your call and try again.");
      }
    } catch {
      setMessage("Couldn’t confirm the change. Check what’s on air before trying again.");
    } finally {
      await radio.refreshAfterChange();
      // Wait for an authoritative read. Closing, switching calls or a newer
      // station change must never turn a delayed click into a new connection.
      const latest = radio.get();
      if (listen && confirmed && panel.current && latest.ready && !latest.following &&
          latest.room?.generation === confirmed.generation && latest.room.revision === confirmed.revision &&
          latest.room.stationId === stationId) radio.listen();
      setBusy(false);
    }
  }
  return (
    <DialogContent ref={panel} data-room-radio
      className="max-h-[96dvh] w-[calc(100%-1rem)] max-w-[780px] grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto border-line bg-surface p-3 text-ink sm:gap-5 sm:p-6 [&>button]:right-0.5 [&>button]:top-0.5 [&>button]:grid [&>button]:size-11 [&>button]:place-items-center">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pr-8">
        <DialogTitle>Room radio</DialogTitle>
        <span className={cn("annot inline-flex items-center gap-2", live ? "text-open" : "text-ink-2")}>
          {live && <RadioBars decorative />}
          {live ? `On air · ${live.name}` : room ? "Off" : "Checking…"}
        </span>
        {live && <span className="annot text-ink-2">{status(view)}</span>}
      </div>
      <Presets selected={selected} disabled={!room?.canTune || busy || !view.ready} choose={choose} />
      <div className="space-y-3 border-t border-line pt-3">
        {conflict && <div className="flex flex-wrap items-center justify-between gap-x-2">
          <p className="text-sm">{live ? `${live.name} is now on air.` : "Radio is now off."} Select a station again to change it.</p>
          <Button variant="outline" size="lg" className="px-3" onClick={() => setDraft(undefined)}>Keep current choice</Button>
        </div>}
        {changing && selected && !conflict && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p className="w-full font-medium sm:w-auto sm:grow">Tune the room to {selected.name}</p>
            {canStart && <Button size="lg" className="grow px-4 sm:grow-0" disabled={busy || !view.ready}
              onClick={() => tune(draft?.base ?? room, selected.id, true)}>
              <Play fill="currentColor" /> Tune &amp; listen
            </Button>}
            <Button size="lg" variant={canStart ? "outline" : "default"} className="grow px-3 sm:grow-0"
              disabled={busy || !view.ready} onClick={() => tune(draft?.base ?? room, selected.id)}>
              {busy ? "Tuning…" : canStart ? "Tune only" : "Tune for everyone"}
            </Button>
          </div>
        )}
        {room && !room.canTune && <p className="text-sm text-ink-2">Only {room.tenant ?? "the tenant"} can tune this room.</p>}
        {view.following ? <Playback radio={radio} view={view} /> :
          view.capture ? <p>Stop sharing to listen.</p> :
          live && !changing && <Button size="lg" className="w-full" disabled={busy || !view.ready} onClick={radio.listen}>
            <Play fill="currentColor" /> Listen to {live.name}
          </Button>}
        <div className="flex flex-wrap items-center gap-x-4">
          <DialogDescription className="min-w-48 flex-1 text-sm text-ink-2">
            {view.following ? "You follow the room’s station. Muting keeps you connected." :
              "Listening follows the room’s station. Each broadcaster can see your IP address, even while muted."}
          </DialogDescription>
          {live && room?.canTune && <Button size="lg" className="ml-auto px-2" variant="ghost"
            disabled={busy || !view.ready} onClick={() => tune(room, null)}>Turn off for everyone</Button>}
        </div>
        {message && <p role="alert" className="text-sm text-ink-2">{message}</p>}
        {view.notice && <p role="alert" className="text-sm text-ink-2">{view.notice}</p>}
      </div>
      <div className="sr-only" role="status">{live?.name ?? "Off"} · {status(view)}</div>
    </DialogContent>
  );
}

function Dial({ radio }: { radio: RadioSession }) {
  const view = useSyncExternalStore(radio.subscribe, radio.get, radio.get);
  const live = stations.find(s => s.id === view.room?.stationId);
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="lg" className="gap-2 px-3" aria-label={`Radio · ${live?.name ?? "Off"} · ${status(view)}`}>
          {live ? <RadioBars decorative /> : <Radio aria-hidden />} Radio
          {live && <span className="hidden text-ink-2 lg:inline">{live.name}</span>}
          {view.following && (view.deafened || view.muted ? <VolumeX aria-hidden /> : <Headphones aria-hidden />)}
        </Button>
      </DialogTrigger>
      {open && <RadioPanel radio={radio} view={view} />}
    </Dialog>
  );
}

export function RadioDial({ officeId }: { officeId: string }) {
  const radio = useContext(RadioContext);
  return radio?.caller.officeId === officeId ? <Dial key={radio.caller.participantSid} radio={radio} /> : null;
}

function Stop({ radio }: { radio: RadioSession }) {
  const view = useSyncExternalStore(radio.subscribe, radio.get, radio.get);
  if (!view.following) return null;
  return <div className="border-t border-line p-2 text-center">
    <p className="text-xs text-ink-2">{stations.find(s => s.id === view.room?.stationId)?.name} · {status(view)}</p>
    <Button size="lg" variant="ghost" onClick={(event) => {
      const back = event.currentTarget.closest("[data-mini-call]")?.querySelector("a");
      radio.stop();
      back?.focus();
    }}>Stop listening</Button>
  </div>;
}

export function MiniRadio() {
  const radio = useContext(RadioContext);
  return radio ? <Stop radio={radio} /> : null;
}
