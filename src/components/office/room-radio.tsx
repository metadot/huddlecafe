"use client";

import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, HeadphoneOff, Headphones, Maximize2, Paintbrush, PanelTop, PictureInPicture2, Play, Radio, SkipBack, SkipForward, SlidersVertical, Square, Volume2, VolumeX, X } from "lucide-react";
import { changeRoomRadio } from "@/actions/room-radio";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useIsPhone } from "@/components/layout/nav-drawer";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { RADIO_NAME, stations, type Refusal, type Snapshot, type StationId } from "@/lib/room-radio/catalog";
import { playerSkins, radioMode, readRadioLayout, savePlayerSetting, type RadioLayout } from "@/lib/room-radio/player-settings";
import { radioAudible, type RadioSession } from "@/lib/room-radio/session";
import { cn } from "@/lib/utils";
import { RadioContext } from "./radio-runtime";
import { RadioBars } from "./radio-indicator";
import { RadioVuMeters } from "./radio-vu-meters";
import { RadioEqualizer } from "./radio-equalizer";
import { PresetReadout, VolumeDial } from "./radio-faceplate";
import { FloatingRadio } from "./floating-radio";
import { focusBack, FOLDS, ToolbarButton } from "./toolbar-button";

type Station = (typeof stations)[number];
type View = ReturnType<RadioSession["get"]>;
const streamDisclosure = "Each listener connects directly to the station. The broadcaster can see your IP address, even while muted.";

function status(view: View) {
  if (view.capture) return "Screen sharing";
  if (!view.enabled) return "Silent for you";
  if (view.interrupted) return "Audio paused";
  if (view.deafened) return "Deafened";
  if (view.muted || (!view.deviceVolume && view.volume === 0)) return "Muted for you";
  if (!view.ready) return "Checking radio…";
  if (!view.room?.stationId) return "Ready to listen";
  return view.playing ? "Listening" : "Connecting…";
}

function Cover({ station, className }: { station: Station; className: string }) {
  return <span aria-hidden className={cn("shrink-0 rounded-xs bg-[length:300%_200%]", className)}
    style={{ backgroundImage: "url(/radio-covers.webp)", backgroundPosition: station.cover }} />;
}

function AudioRecovery({ radio }: { radio: RadioSession }) {
  return <p role="status" className="flex items-center gap-2 px-3 text-sm text-ink-2">
    Playback interrupted.
    <Button type="button" size="sm" variant="link" className="min-h-11" onClick={radio.listen}>Resume listening</Button>
  </p>;
}

/** Keyed by station so an old song never appears on a different preset. */
function TrackTitle({ stationId }: { stationId: StationId }) {
  const [track, setTrack] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    let poll: ReturnType<typeof setTimeout>;
    async function refresh() {
      let title = null;
      try {
        const response = await fetch(`/api/radio/${stationId}/now-playing`, {
          cache: "no-store", signal: controller.signal,
        });
        if (response.ok) {
          const result = await response.json();
          if (typeof result.track === "string") title = result.track;
        }
      } catch { /* The station can still play without track information. */ }
      if (controller.signal.aborted) return;
      setTrack(title);
      poll = setTimeout(refresh, 20_000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(poll); };
  }, [stationId]);
  return <span data-radio-track className="radio-track" title={track ?? undefined}>
    {track ?? (track === undefined ? "Getting track…" : "Track info unavailable")}
  </span>;
}

function StationDisplay({ radio, view, station, busy, choose, compact }: {
  radio: RadioSession; view: View; station: Station; busy: boolean; compact: boolean;
  choose: (station: Station, base: Snapshot) => void;
}) {
  const baseline = useRef<Snapshot | null>(null);
  const detailId = useId();
  const room = view.room;
  const live = view.ready && room?.stationId;
  const canChoose = !!room?.canTune;
  const display = <>
    {!compact && (canChoose || live) && (view.skin === "minimal"
      ? <Cover station={station} className="radio-cover" />
      : <PresetReadout number={stations.indexOf(station) + 1} />)}
    <span className="radio-program">
      {(!compact || !live) && <span className="radio-signal annot annot-caps" data-live={!!live}>
        <span aria-hidden />{view.ready ? live ? "On air" : "Off" : "Checking…"}
      </span>}
      {live && <span id={detailId}><TrackTitle key={live} stationId={live} /></span>}
      <span className="radio-station" data-live={!!live}>
        {canChoose || live ? station.name : view.ready ? "Radio is off" : "Room station"}
        {canChoose && <ChevronDown aria-hidden className="size-4" />}
      </span>
      {!compact && !live && canChoose && <span id={detailId} className="radio-genre">{station.genre}</span>}
    </span>
    {view.skin !== "studio-vu" && <RadioBars wide radio={radioAudible(view) ? radio : undefined} />}
  </>;
  const screen = "radio-screen";
  if (!canChoose || !room) return <div className={screen}>{display}</div>;
  return <DropdownMenu onOpenChange={open => { if (open) baseline.current = room; }}>
    <DropdownMenuTrigger asChild>
      <button type="button" disabled={busy || !view.ready} aria-label={`Choose room station, ${station.name}`}
        aria-describedby={live || !compact ? detailId : undefined}
        className={screen}>
        {display}
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent data-room-radio align="start" aria-label="Room stations"
      className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-64 overflow-y-auto">
      <DropdownMenuRadioGroup value={station.id}>
        {stations.map((preset, i) => <DropdownMenuRadioItem key={preset.id} value={preset.id} textValue={preset.name}
          onSelect={() => choose(preset, baseline.current ?? room)} className="min-h-11 gap-2">
          <Cover station={preset} className="size-8" />
          <span><span className="block font-medium">{preset.name}</span>
            <span className="block text-xs text-ink-2">{preset.genre}</span></span>
          <span aria-hidden className="annot ml-auto text-ink-3">{String(i + 1).padStart(2, "0")}</span>
        </DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
      <p className="mt-1 border-t border-line px-2 py-2 text-xs text-ink-2">
        {streamDisclosure}
      </p>
    </DropdownMenuContent>
  </DropdownMenu>;
}

function LocalAudio({ radio, view, compact = false }: { radio: RadioSession; view: View; compact?: boolean }) {
  const muteLabel = view.muted ? "Unmute radio for me" : "Mute radio for me";
  const optOut = view.room?.stationId ? "Stop listening" : "Stay silent";
  const optIn = view.room?.stationId ? "Listen" : "Listen along";
  return <div role="group" aria-label="Your radio audio" className={compact ? undefined : "radio-listener"}>
    {!compact && <span className="annot annot-caps radio-control-label">{status(view)}</span>}
    {!compact && view.skin === "classic" && !view.deviceVolume && <VolumeDial volume={view.volume} onChange={radio.volume} />}
    <div className="radio-keys">
      {(!compact || view.enabled) && <button type="button" className="radio-key" aria-label={muteLabel} title={muteLabel}
        onClick={radio.mute}>{view.muted || view.deafened || view.volume === 0 ? <VolumeX /> : <Volume2 />}</button>}
      {!compact && (view.deviceVolume ? <span className="radio-device-volume">Device volume</span> : view.skin !== "classic" &&
        <input type="range" min="0" max="100" value={view.volume} aria-label="Your radio volume"
          aria-valuetext={`${view.volume}%`} title={`Your radio volume · ${view.volume}%`}
          onChange={e => radio.volume(e.currentTarget.valueAsNumber)}
          className="radio-volume" />)}
      <button type="button" className="radio-key"
        aria-label={view.enabled ? optOut : optIn} title={view.enabled ? "Keep this device disconnected from the station" : "Follow the room’s station on this device"}
        disabled={view.capture || (!view.enabled && !view.ready)}
        onClick={view.enabled ? () => radio.stop() : radio.listen}>
        {view.enabled
          ? <><HeadphoneOff aria-hidden /><span className="radio-listen-label">{optOut}</span></>
          : <><Headphones aria-hidden />{optIn}</>}
      </button>
    </div>
  </div>;
}

function Player({ radio, launcherHost }: { radio: RadioSession; launcherHost: HTMLSpanElement | null }) {
  const view = useSyncExternalStore(radio.subscribe, radio.get, radio.get);
  const [preset, setPreset] = useState<Station>(stations[0]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [eqOpen, setEqOpen] = useState(false);
  const [layout, setLayout] = useState(readRadioLayout);
  const windowKey = useRef<HTMLButtonElement>(null);
  const focusOnSwitch = useRef(false);
  useLayoutEffect(() => {
    if (focusOnSwitch.current) focusBack(windowKey.current)?.focus();
    focusOnSwitch.current = false;
  }, [layout.mode, layout.fullPosition]);
  function saveLayout(next: RadioLayout) {
    setLayout(next);
    savePlayerSetting("layout", next);
  }
  function switchMode(mode: RadioLayout["mode"]) {
    focusOnSwitch.current = true;
    saveLayout({ ...layout, mode });
  }
  const eqId = useId();
  const disclosureId = useId();
  const phone = useIsPhone();
  const room = view.room;
  const live = stations.find(s => s.id === room?.stationId);
  const mode = radioMode(layout, !!live);
  const station = live ?? preset;
  const selectedSkin = playerSkins.find(skin => skin.id === view.skin) ?? playerSkins[0];
  const artwork = "artwork" in selectedSkin ? selectedSkin.artwork : undefined;
  const controlsDisabled = !view.ready || busy;
  const changed = "The room changed. Check the station and try again.";

  async function tune(base: Snapshot, target: Station | null) {
    if (controlsDisabled || !base.canTune) return;
    setBusy(true);
    setMessage("");
    let result: Snapshot | Refusal | undefined;
    try {
      result = await changeRoomRadio(radio.caller, {
        generation: base.generation, expectedRevision: base.revision,
        ...(target ? { type: "tune", stationId: target.id } : { type: "off" }),
      });
      if (result.success) {
        setPreset(target ?? station);
        if (result.warning) setMessage("Saved. Other callers may take a moment to catch up.");
      } else if (result.retryAfterMs) {
        setMessage(`Try again in ${Math.ceil(result.retryAfterMs / 1000)} seconds.`);
      } else if (result.code === "RADIO_CONFLICT" || result.code === "RADIO_GENERATION_CHANGED") {
        setMessage(changed);
      } else {
        setMessage("Couldn’t tune this room. Check your call and try again.");
      }
    } catch {
      setMessage("Couldn’t confirm the change. Check the station before trying again.");
    }
    try {
      await radio.refreshAfterChange(result);
    } catch {
      setMessage("Couldn’t refresh the station. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  function choose(next: Station, base: Snapshot) {
    if (controlsDisabled || !room?.canTune) return;
    if (base.generation !== room.generation || base.revision !== room.revision) {
      setMessage(changed);
      return;
    }
    setMessage("");
    if (!live) setPreset(next);
    else if (next !== live) void tune(base, next);
  }
  function step(offset: number) {
    const index = (stations.indexOf(station) + offset + stations.length) % stations.length;
    if (room) choose(stations[index], room);
  }

  // It stays while the player is open: were it gone, the toolbar's other buttons would move under the mouse.
  const closed = mode === "closed";
  const launcher = launcherHost && createPortal(
    <ToolbarButton ref={closed ? windowKey : undefined} label={RADIO_NAME} data-room-radio aria-expanded={!closed} className={FOLDS}
      onClick={() => switchMode(closed ? "full" : "closed")}>
      <Radio aria-hidden />
    </ToolbarButton>, launcherHost
  );
  if (closed) return launcher;

  const compact = mode === "mini";
  const floating = !compact && layout.fullPosition;
  const sizeLabel = compact ? "Expand radio" : "Switch to mini player";
  const windowControls = <>
    {floating && <button type="button" className="radio-key radio-window-key" aria-label="Put radio back in the room"
      title="Put the radio back above the room" onClick={() => {
        focusOnSwitch.current = true;
        saveLayout({ ...layout, mode, fullPosition: null });
      }}><PanelTop aria-hidden /></button>}
    <button ref={windowKey} type="button" className="radio-key radio-window-key" aria-label={sizeLabel}
      title={sizeLabel} onClick={() => switchMode(compact ? "full" : "mini")}>
      {compact ? <Maximize2 aria-hidden /> : <PictureInPicture2 aria-hidden />}
    </button>
    <button type="button" className="radio-key radio-window-key" aria-label="Close radio"
      title="Close the player and keep listening" onClick={() => switchMode("closed")}><X aria-hidden /></button>
  </>;
  const display = <StationDisplay radio={radio} view={view} station={station} busy={busy} choose={choose} compact={compact} />;
  const vuMeters = view.skin === "studio-vu" && <RadioVuMeters radio={radioAudible(view) ? radio : undefined} />;
  const playLabel = live ? "Stop radio for everyone" : "Play radio for everyone";
  const transport = room?.canTune && <button type="button" className="radio-key radio-transport" aria-label={playLabel} title={playLabel}
    disabled={controlsDisabled} onClick={() => tune(room, live ? null : station)}>
    {live ? <Square fill="currentColor" /> : <Play fill="currentColor" />}<span>{live ? "Stop" : "Play"}</span>
  </button>;
  const notice = <>
    {view.interrupted && <AudioRecovery radio={radio} />}
    {(message || view.notice) && <p role="status" className="border-t border-line px-3 py-2 text-sm text-ink-2">
      {[message, view.notice].filter(Boolean).join(" ")}
    </p>}
  </>;
  if (compact) return <>{launcher}<FloatingRadio key="mini" mini skin={view.skin} artwork={!!artwork} position={layout.position}
    onMove={position => saveLayout({ ...layout, mode, position })} title={<span>{RADIO_NAME}</span>} controls={<>{vuMeters}{windowControls}</>}>
    <div className="radio-mini-body">
      {display}
      {transport}
      <LocalAudio radio={radio} view={view} compact />
    </div>
    {notice}
  </FloatingRadio></>;

  const eqButton = <button type="button" className="radio-key" aria-label="Equalizer"
    {...(!phone && { "aria-expanded": eqOpen, "aria-controls": eqOpen ? eqId : undefined, onClick: () => setEqOpen(!eqOpen) })}>
    <SlidersVertical aria-hidden /> EQ
  </button>;
  const equalizer = <RadioEqualizer id={eqId} eq={view.equalizer} volume={view.deviceVolume ? null : view.volume / 100}
    available={view.equalizerAvailable} onChange={radio.setEqualizer} />;
  return <>{launcher}<FloatingRadio key="full" mini={false} skin={view.skin} artwork={!!artwork} position={layout.fullPosition}
    onMove={fullPosition => saveLayout({ ...layout, mode, fullPosition })} describedBy={disclosureId}
    title={<>
      <h2 className="annot annot-caps"><Radio aria-hidden /> {RADIO_NAME}</h2>
      <span className="radio-grille" aria-hidden />
    </>}
    controls={<>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className="radio-key radio-skin-key" aria-label={`Player skin, ${selectedSkin.name}`} title="Change player skin">
            <Paintbrush aria-hidden /><span>Skin</span><ChevronDown aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-room-radio align="end" aria-label="Player skins"
          className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-64 overflow-y-auto">
          <DropdownMenuRadioGroup value={view.skin}>
            {playerSkins.map(skin => <DropdownMenuRadioItem key={skin.id} value={skin.id} textValue={skin.name}
              aria-label={skin.name} onSelect={() => radio.setSkin(skin.id)} className="min-h-11 gap-3">
              <span aria-hidden className="radio-skin-swatch" data-swatch={skin.id}
                style={"artwork" in skin ? { backgroundImage: `url("${skin.artwork}")` } : undefined}>
                {!("artwork" in skin) && <><i /><i /></>}
              </span>
              <span><span className="block font-medium">{skin.name}</span>
                <span className="block text-xs text-ink-2">{skin.finish}</span></span>
            </DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {phone ? <Dialog open={eqOpen} onOpenChange={setEqOpen}>
        <DialogTrigger asChild>{eqButton}</DialogTrigger>
        <DialogContent data-room-radio data-radio-skin={view.skin} data-radio-art={artwork ? true : undefined}
          aria-describedby={undefined} className="radio-deck radio-eq-dialog @container/radio">
          <DialogTitle className="sr-only">Your equalizer</DialogTitle>
          {equalizer}
        </DialogContent>
      </Dialog> : eqButton}
      {windowControls}
    </>}>
    <div className="radio-main" data-tunable={room?.canTune || undefined}>
      {artwork && <div aria-hidden className="radio-cover-art" style={{ backgroundImage: `url("${artwork}")` }}>
        <span>{selectedSkin.name}</span>
      </div>}
      {display}
      {vuMeters}
      {room?.canTune && <div role="group" aria-label="Room playback" className="radio-room-transport">
        <span className="annot annot-caps radio-control-label">For the room</span>
        <div className="radio-keys">
          <button type="button" className="radio-key radio-step" aria-label="Previous station" title="Previous station"
            disabled={controlsDisabled} onClick={() => step(-1)}><SkipBack /></button>
          {transport}
          <button type="button" className="radio-key radio-step" aria-label="Next station" title="Next station"
            disabled={controlsDisabled} onClick={() => step(1)}><SkipForward /></button>
        </div>
      </div>}
      {room?.canTune && view.skin !== "minimal" && <div role="group" aria-label="Station presets" className="radio-memory">
        <span className="annot annot-caps radio-control-label">Station presets</span>
        <div className="radio-keys">
          {stations.map((option, i) => <button type="button" key={option.id} className="radio-key radio-memory-key"
            aria-label={`Preset ${i + 1}, ${option.name}`} aria-pressed={option === station} title={option.name}
            disabled={controlsDisabled} onClick={() => choose(option, room)}>{i + 1}</button>)}
        </div>
      </div>}
      <LocalAudio radio={radio} view={view} />
    </div>
    {eqOpen && !phone && equalizer}
    <p id={disclosureId} className={room && !room.canTune ? "px-3 pb-2 text-xs text-ink-2" : "sr-only"}>
      {room && !room.canTune && <>Only {room.tenant ?? "the tenant"} can tune this room. </>}{streamDisclosure}
    </p>
    {notice}
  </FloatingRadio></>;
}

export function RoomRadio({ officeId, launcherHost }: { officeId: string; launcherHost: HTMLSpanElement | null }) {
  const radio = useContext(RadioContext);
  return radio?.caller.officeId === officeId ? <Player key={radio.caller.participantSid} radio={radio} launcherHost={launcherHost} /> : null;
}

function MiniPlayer({ radio }: { radio: RadioSession }) {
  const view = useSyncExternalStore(radio.subscribe, radio.get, radio.get);
  const station = stations.find(s => s.id === view.room?.stationId);
  if (!station) return null;
  return <div className="border-t border-line p-2 text-center">
    <p className="text-xs text-ink-2">{station.name} · {status(view)}</p>
    {view.interrupted && <AudioRecovery radio={radio} />}
    <Button size="lg" variant="ghost" disabled={view.capture || (!view.enabled && !view.ready)}
      onClick={view.enabled ? () => radio.stop() : radio.listen}>{view.enabled ? "Stop listening" : "Listen"}</Button>
  </div>;
}

export function MiniRadio() {
  const radio = useContext(RadioContext);
  return radio ? <MiniPlayer radio={radio} /> : null;
}
