import type { Metadata } from "next";
import path from "node:path";
import { DevPage } from "@/components/dev/dev-page";
import { SoundList } from "@/components/dev/sound-list";
import { findSoundUses, listSounds } from "@/lib/dev/sounds";

export const metadata: Metadata = { title: "UI sounds" };

/**
 * Development only: every cue the app plays, with a play button, where it is
 * used, and a flag on one used twice or sharing its notes with another. The
 * `.dev.tsx` name is what keeps it out of a build (pageExtensions in
 * next.config.ts): a check in here would still ship `src/` and TypeScript.
 */
export default function DevSoundsPage() {
  const sounds = listSounds(findSoundUses(path.join(process.cwd(), "src")));
  const reused = sounds.filter((sound) => sound.reused).length;
  const alike = sounds.filter((sound) => sound.sameNotesAs.length > 0).length;
  const groups = [
    { title: "Calls", sounds: sounds.filter((sound) => sound.playback.kind === "call") },
    { title: "Chat and knocks", sounds: sounds.filter((sound) => sound.playback.kind === "chat") },
  ];

  return (
    <DevPage wide title="UI sounds" back={{ href: "/dev", label: "Back to dev tools" }}>
      <p className="text-sm text-ink-2">
        {sounds.length} sounds, {reused} used more than once, {alike} sharing notes with another.
        They play here even when chat sounds are muted.
      </p>
      {groups.map((group) => (
        <section key={group.title}>
          <h2 className="mb-3 text-base font-semibold tracking-tight text-ink">{group.title}</h2>
          <SoundList sounds={group.sounds} />
        </section>
      ))}
    </DevPage>
  );
}
