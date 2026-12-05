"use client";
import { useEffect } from "react";
import { openCatalog } from "./catalog-visibility";
import { Button } from "@/components/ui/button";
import { manifestFor, MAX_SELECTIONS } from "@/lib/room-extensions/catalog";
import type {
  RoomExtensionsSnapshot,
  Selection,
  SavedSelection,
} from "@/lib/room-extensions/types";
import { ExtensionScene } from "./scene";
import { ExtensionStopwatch } from "./stopwatch";
export function ExtensionCatalog({
  snapshot,
  selections,
  onChange,
  disabled,
  roomName,
  safe = false,
}: {
  snapshot: RoomExtensionsSnapshot;
  selections: Selection[];
  onChange: (items: Selection[]) => void;
  disabled: boolean;
  roomName: string;
  safe?: boolean;
}) {
  useEffect(openCatalog, []);
  const supported = (entry: Selection) =>
    snapshot.catalog.some(
      (m) =>
        m.id === entry.extensionId && m.configVersion === entry.configVersion,
    );
  const preview: SavedSelection[] = selections.map((entry) => ({
    ...entry,
    displayName:
      manifestFor(entry.extensionId)?.title ?? "Unavailable extension",
    revision: 0,
    instanceRevision: 0,
    available: supported(entry),
  }));
  return (
    <div className="extension-catalog" data-extension-catalog>
      <div className="extension-catalog-list">
        <p className="text-sm text-ink-2">
          Choose up to {MAX_SELECTIONS} extensions. Everyone sees your choices.
        </p>
        {snapshot.catalog.length === 0 && (
          <p role="status">No extensions are available right now.</p>
        )}
        {snapshot.catalog
          .filter(
            (entry) =>
              !selections.some(
                (x) => x.extensionId === entry.id && !supported(x),
              ),
          )
          .map((entry) => {
            const selected = selections.some((x) => x.extensionId === entry.id);
            return (
              <div className="extension-catalog-row" key={entry.id}>
                {/* design-allow: licensed and original illustration colors are artwork, not UI chrome. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  className="extension-preview-image"
                  src={entry.preview}
                  alt=""
                />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-3">
                    <strong className="text-base text-ink">
                      {entry.title}
                    </strong>
                    <span className="annot text-ink-3">{entry.category}</span>
                  </div>
                  <p className="text-sm text-ink-2">{entry.description}</p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`${selected ? "Remove" : "Add"} ${entry.title}`}
                  disabled={
                    disabled ||
                    (!selected && selections.length >= MAX_SELECTIONS)
                  }
                  onClick={() =>
                    onChange(
                      selected
                        ? selections.filter((x) => x.extensionId !== entry.id)
                        : [
                            ...selections,
                            {
                              extensionId: entry.id,
                              configVersion: entry.configVersion,
                              config: {},
                            },
                          ],
                    )
                  }
                >
                  {selected ? "Remove" : "+ Add"}
                </Button>
              </div>
            );
          })}
        {selections
          .filter((x) => !supported(x))
          .map((entry) => (
            <div className="extension-catalog-row" key={entry.extensionId}>
              <span />
              <p>
                {snapshot.selections.find(
                  (x) => x.extensionId === entry.extensionId,
                )?.displayName ?? "This extension"}{" "}
                is no longer available.
              </p>
              <Button
                type="button"
                variant="outline"
                aria-label={`Remove ${snapshot.selections.find((x) => x.extensionId === entry.extensionId)?.displayName ?? "unavailable extension"}`}
                disabled={disabled}
                onClick={() =>
                  onChange(
                    selections.filter(
                      (x) => x.extensionId !== entry.extensionId,
                    ),
                  )
                }
              >
                Remove
              </Button>
            </div>
          ))}
      </div>
      <aside className="extension-preview">
        <div className="flex justify-between">
          <span className="annot text-ink-3">PREVIEW</span>
          <span className="annot text-ask">NOT SAVED</span>
        </div>
        <p className="text-center font-semibold text-ink">{roomName}</p>
        <>
          {safe ? (
            <p className="text-sm text-ink-2">
              Previews are off in recovery mode. You can still remove extensions
              and save.
            </p>
          ) : (
            <>
              <ExtensionScene selections={preview} preview />
              {preview.some(
                (x) => x.extensionId === "stopwatch" && x.available,
              ) && <ExtensionStopwatch preview />}
            </>
          )}
        </>
        <p className="font-semibold" role="status">
          {selections.length}{" "}
          {selections.length === 1 ? "extension" : "extensions"} selected
        </p>
        <p className="text-sm text-ink-2">
          Try a pat. This preview is just for you. Save your changes to update
          the room.
        </p>
      </aside>
    </div>
  );
}
