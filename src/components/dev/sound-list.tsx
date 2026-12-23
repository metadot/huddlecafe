"use client";

import { Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { previewChatSound } from "@/lib/audio/chat-sounds";
import { playSound } from "@/lib/audio/sounds";
import type { ListedSound, SoundPlayback } from "@/lib/dev/sounds";

function play(playback: SoundPlayback) {
  if (playback.kind === "call") playSound(playback.sound);
  else void previewChatSound(playback.sound, { self: playback.self });
}

const FLAG = "shrink-0 border-l-2 border-ask pl-1.5 text-xs text-ask";

/**
 * The rows of /dev/sounds, read across: play, what the cue is for with its
 * flags, then a line for each place it is used. Narrow screens stack the two.
 */
export function SoundList({ sounds }: { sounds: ListedSound[] }) {
  return (
    <ul className="divide-y divide-line border-y border-line">
      {sounds.map((sound) => (
        <li key={sound.id} data-sound={sound.id} className="flex items-center gap-3 py-1.5">
          <Button type="button" variant="outline" size="icon" className="shrink-0"
            aria-label={`Play ${sound.id}`} onClick={() => play(sound.playback)}>
            <Play aria-hidden />
          </Button>
          <div className="min-w-0 flex-1 lg:flex lg:items-center lg:gap-4">
            <div className="min-w-0 lg:w-64 lg:shrink-0">
              <p className="truncate text-sm font-medium text-ink">{sound.label}</p>
              <div className="flex items-baseline gap-2">
                <span className="annot shrink-0 text-ink-3">{sound.id}</span>
                {sound.reused && <span className={FLAG}>Used {sound.uses.length}×</span>}
                {sound.sameNotesAs.length > 0 && <span className={FLAG}>Same notes as {sound.sameNotesAs.join(", ")}</span>}
                {sound.uses.length === 0 && <span className="text-xs text-ink-2">Not used anywhere</span>}
              </div>
            </div>
            <ul className="min-w-0 flex-1">
              {sound.uses.map((use, index) => (
                <li key={index} title={use.code} className="break-words font-mono text-micro leading-5 text-ink-3 lg:truncate">
                  <span className="mr-3 text-ink-2">src/{use.file}:{use.line}</span>
                  <code>{use.code}</code>
                </li>
              ))}
            </ul>
          </div>
        </li>
      ))}
    </ul>
  );
}
