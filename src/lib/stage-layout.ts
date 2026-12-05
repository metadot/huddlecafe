/**
 * How the office stage is laid out.
 *
 * A screen share takes the stage on its own: it fills what is left of the
 * view and the people go in a strip along the bottom (`spotlight`). Clicking
 * the shared screen dismisses that one share session back to the equal grid
 * every tile shares, screen included (`grid`) — dismissals are a set, so one
 * dismissed share neither suppresses another share nor is resurrected when a
 * second is dismissed; sharing again is a new session and takes the stage
 * again. Clicking any tile features it instead:
 * a person in the side-strip view (`featured`), a screen in the spotlight.
 */

export interface StageTrack {
  key: string;
  isScreenShare: boolean;
  /** One sharing session; a re-share gets a new one. Falls back to `key`. */
  shareSessionKey?: string;
}

export type StageLayout =
  | { mode: "grid" }
  | { mode: "spotlight"; featuredKey: string; stripKeys: string[] }
  | { mode: "featured"; featuredKey: string; stripKeys: string[] };

export function resolveStageLayout(
  tracks: readonly StageTrack[],
  opts: { selectedKey?: string | null; dismissedShareSessionKeys?: ReadonlySet<string>; focusScreenShare?: boolean } = {}
): StageLayout {
  const stripExcept = (featuredKey: string) => tracks.filter((t) => t.key !== featuredKey).map((t) => t.key);

  const selected = opts.selectedKey ? tracks.find((t) => t.key === opts.selectedKey) : undefined;
  if (opts.focusScreenShare) {
    const share = selected?.isScreenShare ? selected : tracks.find((track) => track.isScreenShare);
    if (share) return { mode: "spotlight", featuredKey: share.key, stripKeys: stripExcept(share.key) };
  }
  if (selected) {
    return selected.isScreenShare
      ? { mode: "spotlight", featuredKey: selected.key, stripKeys: stripExcept(selected.key) }
      : { mode: "featured", featuredKey: selected.key, stripKeys: stripExcept(selected.key) };
  }

  const dismissed = opts.dismissedShareSessionKeys ?? new Set<string>();
  const share = tracks.find((t) => t.isScreenShare && !dismissed.has(t.shareSessionKey ?? t.key));
  if (share) {
    return { mode: "spotlight", featuredKey: share.key, stripKeys: stripExcept(share.key) };
  }

  return { mode: "grid" };
}
