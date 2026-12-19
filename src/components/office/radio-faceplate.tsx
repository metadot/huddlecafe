"use client";

import { type CSSProperties, type PointerEvent } from "react";
import type { RadioSession } from "@/lib/room-radio/session";

// Seven-segment strokes, clockwise from the top. The centre stroke is g.
const digits = ["abcdef", "bc", "abdeg", "abcdg", "bcfg", "acdfg", "acdefg", "abc", "abcdefg", "abcdfg"];

export function PresetReadout({ number }: { number: number }) {
  return <span className="radio-readout" aria-hidden>
    <span className="radio-readout-label">Preset</span>
    <span className="radio-digits">
      {String(number).padStart(2, "0").split("").map((digit, i) =>
        <span className="radio-digit" key={i}>
          {Array.from("abcdefg", stroke => <i key={stroke} data-stroke={stroke}
            data-lit={digits[Number(digit)].includes(stroke) || undefined} />)}
        </span>)}
    </span>
  </span>;
}

export function VolumeDial({ volume, onChange }: { volume: number; onChange: RadioSession["volume"] }) {
  // The pointer follows the 270° engraved scale. Leave the spindle and the
  // unmarked gap below it alone. The native range handles keys and assistive input.
  function turn(event: PointerEvent<HTMLInputElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - bounds.left - bounds.width / 2;
    const y = event.clientY - bounds.top - bounds.height / 2;
    if (Math.hypot(x, y) < bounds.width * 0.14) return;
    const angle = Math.atan2(x, -y) * 180 / Math.PI;
    if (Math.abs(angle) > 145) return;
    onChange(Math.round(Math.max(0, Math.min(100, (angle + 135) / 2.7))));
  }
  return <label className="radio-volume-dial" title={`Volume ${volume}% · turn the dial or use the arrow keys`}>
    <span className="radio-dial-face" style={{ "--dial-angle": `${volume * 2.7 - 135}deg` } as CSSProperties}>
      <span className="radio-dial-index" aria-hidden />
      <input type="range" min="0" max="100" value={volume} aria-label="Your radio volume" aria-valuetext={`${volume}%`}
        onChange={event => onChange(event.currentTarget.valueAsNumber)}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          turn(event);
        }}
        onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) turn(event); }} />
    </span>
    <span className="radio-volume-value">Vol <b>{volume}%</b></span>
  </label>;
}
