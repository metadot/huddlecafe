"use client";

import { Input } from "@/components/ui/input";
import { MEETING_TITLE_MAX } from "@/lib/meeting-recordings/title";

// Keep the ref stable so recording status polls don't reselect a name in progress.
function selectName(input: HTMLInputElement | null) {
  input?.focus();
  input?.select();
}

export function MeetingNameInput({ defaultValue }: { defaultValue: string }) {
  return (
    <label className="flex flex-col gap-1.5 text-sm font-medium text-ink">
      Meeting name
      <Input ref={selectName} name="title" defaultValue={defaultValue} autoComplete="off"
        required pattern=".*\S.*" maxLength={MEETING_TITLE_MAX} className="font-normal" />
    </label>
  );
}
