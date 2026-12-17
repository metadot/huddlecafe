"use client";

import { useContext, useSyncExternalStore } from "react";
import type { RadioSession } from "@/lib/room-radio/session";
import { RadioContext } from "./radio-runtime";

/** Room state only. Showing the bars never opens a stream or samples a mic. */
export function RadioBars({ decorative = false }: { decorative?: boolean }) {
  return (
    <span
      data-radio-bars
      className="inline-flex h-4 shrink-0 items-end gap-0.5 text-open [&>span]:w-0.5 [&>span]:bg-current"
      {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": "Room radio is on", title: "Room radio is on" })}
    >
      <span className="h-2.5" />
      <span className="h-4" />
      <span className="h-3" />
      <span className="h-3.5" />
      <span className="h-2" />
    </span>
  );
}

// Inside a call, Tune and Off reach the dial before the next directory refresh.
function JoinedIndicator({ radio }: { radio: RadioSession }) {
  const view = useSyncExternalStore(radio.subscribe, radio.get, radio.get);
  return view.room?.stationId ? <RadioBars /> : null;
}

export function OfficeRadioIndicator({ officeId, radioOn }: { officeId: string; radioOn?: boolean }) {
  const radio = useContext(RadioContext);
  if (radio?.caller.officeId === officeId) return <JoinedIndicator radio={radio} />;
  return radioOn ? <RadioBars /> : null;
}
