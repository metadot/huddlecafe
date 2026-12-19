"use client";

import { useEffect, useRef } from "react";
import type { RadioSession } from "@/lib/room-radio/session";
import { VU_MAX_DB } from "@/lib/room-radio/vu-meter";
import { watchRadioMeter } from "./radio-indicator";

const width = 200, height = 88, pivotY = 111, arcRadius = 81;
const pivotBottom = `${100 * (1 - pivotY / height)}%`;
const needleStyle = {
  bottom: pivotBottom,
  height: `${100 * (arcRadius + 9) / height}%`,
};
const angle = (deflection: number) => -45 + 90 * deflection;
const radians = (degrees: number) => degrees * Math.PI / 180;
const scaleAngle = (db: number) => radians(angle(10 ** ((db - VU_MAX_DB) / 20)));
const ink = "#33291f", red = "#a33122";
const ticks = [-20, -16, -13, -10, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, VU_MAX_DB];
const numbered = new Set([-20, -10, -5, -3, 0, VU_MAX_DB]);

// The printed scale and moving needle share the same pivot and voltage scale.
function drawScale(canvas: HTMLCanvasElement | null) {
  const pen = canvas?.getContext("2d");
  if (!pen || !canvas) return;
  pen.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  pen.clearRect(0, 0, width, height);
  pen.translate(width / 2, pivotY);
  const arc = (start: number, end: number, radius: number, weight: number, color: string) => {
    pen.beginPath();
    pen.arc(0, 0, radius, start - Math.PI / 2, end - Math.PI / 2);
    pen.strokeStyle = color;
    pen.lineWidth = weight;
    pen.stroke();
  };
  arc(radians(-45), scaleAngle(0), arcRadius, 1.3, ink);
  arc(scaleAngle(0), scaleAngle(VU_MAX_DB), arcRadius - 1, 3.5, red);
  pen.textAlign = "center";
  pen.font = "bold 10px Arial, sans-serif";
  for (const db of ticks) {
    pen.save();
    pen.rotate(scaleAngle(db));
    const labeled = numbered.has(db);
    pen.fillStyle = db > 0 ? red : ink;
    pen.fillRect(-0.65, -arcRadius - (labeled ? 7 : 4), 1.3, labeled ? 7 : 4);
    if (labeled) pen.fillText(db > 0 ? "+" + db : String(db).replace("-", "−"), 0, -arcRadius - 10);
    pen.restore();
  }
}

export function RadioVuMeters({ radio }: { radio?: RadioSession }) {
  const bank = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!radio || !bank.current) return;
    const needles = bank.current.querySelectorAll<HTMLElement>(".radio-vu-needle");
    return watchRadioMeter(() => {
      const levels = radio.readVuLevels();
      needles.forEach((needle, index) => {
        needle.style.setProperty("--vu-angle", angle(levels?.[index] ?? 0).toFixed(2) + "deg");
      });
    }, () => {
      needles.forEach(needle => needle.style.removeProperty("--vu-angle"));
      radio.releaseVuMeter();
    });
  }, [radio]);

  return <div ref={bank} role="img" aria-label="Stereo VU meters" className="radio-vu-bank">
    {["Left", "Right"].map(channel => <div key={channel} className="radio-vu-housing" aria-hidden>
      <div className="radio-vu-face" style={{ aspectRatio: `${width} / ${height}` }}>
        <canvas ref={drawScale} width={width * 3} height={height * 3} />
        <span className="radio-vu-unit">VU</span>
        <span className="radio-vu-channel">{channel}</span>
        <i className="radio-vu-needle" style={needleStyle} />
        <i className="radio-vu-hub" style={{ bottom: pivotBottom }} />
      </div>
    </div>)}
  </div>;
}
