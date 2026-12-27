"use client";

import { useContext, useEffect, useRef, useSyncExternalStore, type CSSProperties } from "react";
import { radioAudible, type RadioSession } from "@/lib/room-radio/session";
import { RADIO_NAME } from "@/lib/room-radio/catalog";
import { SPECTRUM_BANDS } from "@/lib/room-radio/audio-graph";
import { RadioContext } from "./radio-runtime";

const signHeights = [55, 100, 70, 85, 45, 65];

/** Both radio displays sample only while visible and motion is enabled. */
export function watchRadioMeter(draw: () => void, rest: () => void) {
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let timer: number | undefined;
  function stop() {
    window.clearInterval(timer);
    rest();
  }
  function sync() {
    stop();
    if (motion.matches || document.hidden) return;
    draw();
    timer = window.setInterval(draw, 50);
  }
  sync();
  motion.addEventListener("change", sync);
  document.addEventListener("visibilitychange", sync);
  return () => {
    motion.removeEventListener("change", sync);
    document.removeEventListener("visibilitychange", sync);
    stop();
  };
}

/** Only a caller with audible radio supplies a signal. Outside the call the
 * small bars are the directory's static on-air sign. */
export function RadioBars({ radio, wide = false }: { radio?: RadioSession; wide?: boolean }) {
  const plot = useRef<HTMLSpanElement>(null);
  const count = wide ? SPECTRUM_BANDS : signHeights.length;

  useEffect(() => {
    if (!radio || !plot.current) return;
    const columns = Array.from(plot.current.children) as HTMLElement[];
    const draw = () => {
      const levels = radio.readSpectrum();
      for (let i = 0; i < columns.length; i++) {
        let peak = 0;
        if (levels) {
          const start = Math.floor(i * levels.length / count);
          const end = Math.floor((i + 1) * levels.length / count);
          for (let band = start; band < end; band++) {
            peak = Math.max(peak, levels[band]);
          }
        }
        columns[i].style.height = Math.round(100 * peak / 255) + "%";
      }
    };
    return watchRadioMeter(draw, () => {
      for (const column of columns) column.style.removeProperty("height");
    });
  }, [radio, count]);

  return <span ref={plot} data-radio-bars className={wide ? "radio-spectrum" : "radio-on-air"}
    style={wide ? { "--spectrum-bands": count } as CSSProperties : undefined}
    {...(wide ? { "aria-hidden": true } : { role: "img", "aria-label": `${RADIO_NAME} is on`, title: `${RADIO_NAME} is on` })}>
    {Array.from({ length: count }, (_, i) => <span key={i}
      style={wide ? undefined : { "--sign-height": signHeights[i] + "%" } as CSSProperties} />)}
  </span>;
}

function JoinedIndicator({ radio }: { radio: RadioSession }) {
  const view = useSyncExternalStore(radio.subscribe, radio.get, radio.get);
  return view.ready && view.room?.stationId ? <RadioBars radio={radioAudible(view) ? radio : undefined} /> : null;
}

export function OfficeRadioIndicator({ officeId, radioOn }: { officeId: string; radioOn?: boolean }) {
  const radio = useContext(RadioContext);
  if (radio?.caller.officeId === officeId) return <JoinedIndicator radio={radio} />;
  return radioOn ? <RadioBars /> : null;
}
