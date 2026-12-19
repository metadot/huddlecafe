"use client";

import { Power } from "lucide-react";
import { activeCurve, curves, EQ_FREQUENCIES, EQ_LIMIT, isNamedPreset, type Equalizer } from "@/lib/room-radio/player-settings";

const signed = (value: number) => value > 0 ? `+${value}` : String(value).replace("-", "−");
const frequencyLabel = (hz: number) => hz >= 1000 ? `${hz / 1000} kHz` : `${hz} Hz`;

export function RadioEqualizer({ id, eq, volume, available, onChange }: {
  id: string; eq: Equalizer; volume: number | null; available: boolean; onChange: (eq: Equalizer) => void;
}) {
  const curve = activeCurve(eq, volume);
  function selectPreset(name: string) {
    if (isNamedPreset(name)) onChange({ ...eq, enabled: true, preset: name });
    else if (name === "Custom" && eq.custom) onChange({ enabled: true, preset: "Custom", custom: eq.custom });
  }

  function editCurve(custom: typeof curve) {
    onChange({ enabled: eq.enabled, preset: "Custom", custom });
  }

  function setBand(index: number, value: number) {
    editCurve({ ...curve, bands: curve.bands.map((gain, i) => i === index ? value : gain) });
  }

  return <section id={id} aria-label="Your equalizer" className="radio-eq">
    <div className="radio-eq-head">
      <h3 className="annot annot-caps radio-section-title">Your equalizer</h3>
      <div className="radio-eq-actions">
        <label className="radio-preset">
          <span className="annot">Preset</span>
          <select aria-label="Equalizer preset" disabled={!available} value={eq.preset}
            onChange={e => selectPreset(e.currentTarget.value)}>
            {Object.keys(curves).map(name => <option key={name}>{name}</option>)}
            {eq.custom && <option>Custom</option>}
          </select>
        </label>
        <button type="button" className="radio-key" disabled={!available}
          aria-label="Bypass equalizer" aria-pressed={!eq.enabled}
          onClick={() => onChange({ ...eq, enabled: !eq.enabled })}>
          <Power aria-hidden /> Bypass
        </button>
      </div>
    </div>
    {available ? <fieldset aria-label="Equalizer gains" disabled={!eq.enabled} className="radio-eq-bank">
      <label className="radio-preamp">
        <span className="annot annot-caps">Preamp</span>
        <input type="range" min={-EQ_LIMIT} max={EQ_LIMIT} step={1} value={curve.preamp}
          aria-label="Equalizer preamp" aria-valuetext={`${curve.preamp} decibels`}
          onChange={e => editCurve({ ...curve, preamp: e.currentTarget.valueAsNumber })} />
        <span className="annot radio-gain">{signed(curve.preamp)} dB</span>
      </label>
      <div className="radio-bands">
        {EQ_FREQUENCIES.map((hz, i) => <label className="radio-band" key={hz}>
          <span className="annot radio-gain" aria-hidden>{signed(curve.bands[i])}</span>
          <input type="range" min={-EQ_LIMIT} max={EQ_LIMIT} step={1} value={curve.bands[i]}
            aria-label={frequencyLabel(hz)} aria-orientation="vertical" aria-valuetext={`${curve.bands[i]} decibels`}
            title={`${frequencyLabel(hz)} · ${signed(curve.bands[i])} dB`} onChange={e => setBand(i, e.currentTarget.valueAsNumber)} />
          <span className="annot radio-frequency" aria-hidden>{frequencyLabel(hz)}</span>
        </label>)}
      </div>
    </fieldset> : <p className="radio-notice">This browser can play the station with its original sound. Equalizer controls are unavailable.</p>}
  </section>;
}
