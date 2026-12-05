"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { workspacePath } from "@/lib/slug";
import { updateOffice, deleteOffice } from "@/actions/offices";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Loader2 } from "lucide-react";
import { OCCUPANCY_VISIBILITY_LABELS } from "@/lib/doors";
import { officeTitle, placeWordOf } from "@/lib/place-words";
import { PlaceWordPicker } from "./place-word-picker";
import { useExtensionStore, useRoomExtensions } from "./extensions/provider";
import { ExtensionCatalog } from "./extensions/catalog";
import { useDesktopRoomExtras } from "./extensions/use-desktop";
import { mutationDeadline } from "@/lib/room-extensions/feed";
import { draftIsPresent } from "@/lib/room-extensions/draft";
import type {
  RoomField,
  RoomPatch,
  Selection,
  RoomExtensionsSnapshot,
} from "@/lib/room-extensions/types";

interface OfficeSettingsDialogProps {
  office: {
    id: string;
    workspaceId: string;
    occupancyVisibility?: "people" | "count" | "presence";
    occupancyVisibilityRevision?: number;
    nameRevision: number;
    descriptionRevision: number;
    placeWordRevision: number;
    name: string;
    description: string | null;
    /** Set for someone's own office, null for a shared room. */
    ownerId?: string | null;
    ownerName?: string | null;
    /** The sign on a person's door; null means Office. */
    placeWord?: string | null;
  };
  workspaceSlug: string;
  canDelete: boolean;
  children?: React.ReactNode;
  /** Keep a menu trigger outside its dismissing content while the dialog stays mounted. */
  renderTrigger?: (open: () => void, isOpen: boolean) => React.ReactNode;
  onCloseAutoFocus?: (event: Event) => void;
}

export function OfficeSettingsDialog({
  office,
  workspaceSlug,
  canDelete,
  children,
  renderTrigger,
  onCloseAutoFocus,
}: OfficeSettingsDialogProps) {
  const [open, setOpen] = useState(false);
  // Every field is null until it is used, and is sent only then. Seeded from
  // the room instead, an untouched field stops matching the moment somebody
  // else's save refreshes the prop, and this dialog writes back whatever it
  // opened with. That is one bug, not three, so all three fields take the same
  // shape: the sign, the description and a shared room's name.
  const [name, setName] = useState<string | null>(null);
  const [description, setDescription] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The sign is a draft like the rest of the form, not a control that writes
  // behind it: Radix throws a dialog's content away when it closes, so a
  // request started in here has nobody left to tell when it fails.
  //
  // Null until the picker is actually used, and it has to stay that way. Seeded
  // with the sign instead, an admin who only edited the description could
  // revert the tenant's: the tenant changes their sign in their own tab, any
  // revalidation refreshes this prop, the untouched draft no longer matches it,
  // and Save sends the word that was on the door when the dialog opened.
  const [visibility, setVisibility] = useState<RoomPatch["occupancyVisibility"] | null>(null);
  const [sign, setSign] = useState<string | null>(null);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const router = useRouter();
  const safe = useSearchParams().get("room-extras") === "off";
  const desktopExtras = useDesktopRoomExtras();
  const catalogHeading = useRef<HTMLHeadingElement>(null);
  const catalogButton = useRef<HTMLButtonElement>(null);
  const wasCatalogOpen = useRef(false);
  const store = useExtensionStore();
  const extensionState = useRoomExtensions(office.id, open);
  const snapshot = extensionState.data;
  const ordinaryReady =
    !!snapshot ||
    [
      office.nameRevision,
      office.descriptionRevision,
      office.placeWordRevision,
    ].every(Number.isSafeInteger);
  const draftKey = `${store.actorId}:${office.workspaceId ?? workspaceSlug}:${office.id}`;
  const [baselines, setBaselines] = useState<
    NonNullable<RoomPatch["baselines"]>
  >({});
  const [extensions, setExtensions] = useState<RoomPatch["extensions"]>();
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [current, setCurrent] = useState<RoomExtensionsSnapshot>();
  const [uncertain, setUncertain] = useState(false);
  const [reviewChoices, setReviewChoices] = useState<
    Partial<Record<RoomField | "extensions", boolean>>
  >({});
  useEffect(() => {
    if (catalogOpen) catalogHeading.current?.focus();
    else if (wasCatalogOpen.current)
      (catalogButton.current ?? catalogHeading.current)?.focus();
    wasCatalogOpen.current = catalogOpen;
  }, [catalogOpen]);
  if (catalogOpen && (!snapshot || !desktopExtras)) setCatalogOpen(false);
  function capture(field: RoomField, next: string, stored: string) {
    if (next === stored) {
      setBaselines((old) => {
        const copy = { ...old };
        delete copy[field];
        return copy;
      });
      return;
    }
    setBaselines((old) =>
      old[field]
        ? old
        : {
            ...old,
            [field]: {
              value: snapshot
                ? snapshot.fields[field]
                : field === "occupancyVisibility"
                  ? (office.occupancyVisibility ?? "people")
                  : field === "placeWord"
                  ? (office.placeWord ?? null)
                  : office[field],
              revision:
                snapshot?.revisions[field] ?? (field === "occupancyVisibility" ? office.occupancyVisibilityRevision ?? 0 : office[`${field}Revision`]),
            },
          },
    );
  }
  function chooseExtensions(items: Selection[]) {
    if (!snapshot) return;
    const selections = items.map(({ extensionId, configVersion, config }) => ({
      extensionId,
      configVersion,
      config,
    }));
    const saved = snapshot.selections.map(
      ({ extensionId, configVersion, config }) => ({
        extensionId,
        configVersion,
        config,
      }),
    );
    setExtensions((old) =>
      JSON.stringify(saved) === JSON.stringify(selections)
        ? undefined
        : {
            expectedExtensionsRevision:
              old?.expectedExtensionsRevision ?? snapshot.extensionsRevision,
            selections,
          },
    );
  }
  function restoreDraft() {
    const saved = store.drafts.get(draftKey);
    if (!saved) return false;
    setName(saved.patch.name ?? null);
    setDescription(saved.patch.description ?? null);
    setSign(saved.patch.placeWord ?? null);
    setVisibility(saved.patch.occupancyVisibility ?? null);
    setBaselines(saved.patch.baselines ?? {});
    setExtensions(saved.patch.extensions);
    setCurrent(saved.current);
    setUncertain(saved.recovery === "unknown" || saved.recovery === "pending");
    setError(
      "Your unfinished changes are still here. Check the current room before saving.",
    );
    return true;
  }
  function reviewCurrent(data: RoomExtensionsSnapshot) {
    setReviewChoices({});
    const draft = store.drafts.get(draftKey);
    if (draft && draftIsPresent(draft.patch, data)) {
      store.drafts.delete(draftKey);
      setName(null);
      setDescription(null);
      setSign(null);
      setVisibility(null);
      setExtensions(undefined);
      setBaselines({});
      setCurrent(undefined);
      setUncertain(false);
      setError(
        "Your changes are present in the current room. No need to save again.",
      );
      return;
    }
    setCurrent(data);
    setError(
      "Review the current room and your draft. Reapply your changes to save again.",
    );
  }
  async function checkCurrent() {
    const checked = await extensionState.feed.refresh();
    if (checked.status === "denied") {
      store.drafts.delete(draftKey);
      setError("This room is no longer available.");
      return;
    }
    if (checked.status === "fresh" && checked.data) {
      reviewCurrent(checked.data);
    } else
      setError(
        "The outcome is still uncertain. Your changes are kept in this tab. Check again when connected.",
      );
  }
  function reapply() {
    // Hidden choices cannot be approved or rebased without their comparison.
    if (!current || (!desktopExtras && extensions)) return;
    if (reviewChoices.name === false) setName(null);
    if (reviewChoices.description === false) setDescription(null);
    if (reviewChoices.placeWord === false) setSign(null);
    if (reviewChoices.occupancyVisibility === false) setVisibility(null);
    if (reviewChoices.extensions === false) setExtensions(undefined);
    setBaselines(
      Object.fromEntries(
        Object.keys(baselines)
          .filter((key) => reviewChoices[key as RoomField] !== false)
          .map((key) => {
            const field = key as RoomField;
            return [
              field,
              {
                value: current.fields[field],
                revision: current.revisions[field],
              },
            ];
          }),
      ),
    );
    if (extensions && reviewChoices.extensions !== false)
      setExtensions({
        ...extensions,
        expectedExtensionsRevision: current.extensionsRevision,
      });
    setReviewChoices({});
    setUncertain(false);
    setCurrent(undefined);
    setError(null);
  }

  // Re-seed the form from the latest office data each time it opens. Work in
  // flight holds the dialog open, because its result has nowhere else to land.
  function handleOpenChange(next: boolean) {
    if (!next && (isLoading || isDeleting)) return;
    if (next) {
      setReviewChoices({});
      setCatalogOpen(false);
      setCurrent(undefined);
      if (restoreDraft()) {
        setOpen(true);
        return;
      }
      setBaselines({});
      setExtensions(undefined);
      setUncertain(false);
      setName(null);
      setDescription(null);
      setSign(null);
      setVisibility(null);
      setError(null);
      setIsConfirmingDelete(false);
      setDeleteError(null);
    }
    if (!next && !uncertain) store.drafts.delete(draftKey);
    setOpen(next);
  }

  // A person's office is named after them wherever it appears, so only shared
  // rooms have a name to edit. What they get instead is the sign on the door:
  // the word their name is read with.
  const isPersonal = Boolean(office.ownerId);
  const displayName = officeTitle(office);
  const storedName = snapshot?.fields.name ?? office.name;
  const storedDescription = snapshot
    ? (snapshot.fields.description ?? "")
    : (office.description ?? "");
  const storedSign = placeWordOf(
    snapshot ? snapshot.fields.placeWord : office.placeWord,
  );
  // What each field shows: the draft once it exists, the room until then.
  const storedVisibility = snapshot?.fields.occupancyVisibility ?? office.occupancyVisibility ?? "people";
  const visibilityChanged = visibility !== null && visibility !== storedVisibility;
  const nameValue = name ?? storedName;
  const descriptionValue = description ?? storedDescription;
  const trimmedName = nameValue.trim();
  const nameValid =
    isPersonal || (trimmedName.length >= 4 && trimmedName.length <= 29);
  const nameChanged =
    !isPersonal && name !== null && trimmedName !== storedName;
  const descriptionChanged =
    description !== null && description.trim() !== storedDescription;
  const signChanged = isPersonal && sign !== null && sign !== storedSign;
  const hasChanges =
    nameChanged || descriptionChanged || signChanged || visibilityChanged || !!extensions;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isLoading || !hasChanges || uncertain || current) return;
    // Preserve a desktop draft across resizing, but never submit choices the
    // current view cannot show. Cancel remains available to discard the draft.
    if (extensions && !desktopExtras) return;
    if (extensions && snapshot?.availability === "disabled") {
      setError(
        "Extensions are unavailable. Explicitly discard extension changes to save other fields.",
      );
      return;
    }
    const patch: RoomPatch = {
      ...(visibilityChanged && visibility ? { occupancyVisibility: visibility } : {}),
      ...(nameChanged && name !== null ? { name } : {}),
      ...(descriptionChanged && description !== null ? { description } : {}),
      ...(signChanged && sign !== null ? { placeWord: sign } : {}),
      baselines: Object.fromEntries(
        Object.entries(baselines).filter(([field]) =>
          field === "occupancyVisibility"
            ? visibilityChanged
            : field === "name"
            ? nameChanged
            : field === "description"
              ? descriptionChanged
              : signChanged,
        ),
      ),
      ...(extensions ? { extensions } : {}),
    };
    const generation = store.nextGeneration();
    store.drafts.set(draftKey, { patch, recovery: "pending", generation });
    setIsLoading(true);
    setError(null);
    try {
      const saved = await mutationDeadline(updateOffice(office.id, patch));
      if (store.drafts.get(draftKey)?.generation !== generation) return;
      if (saved.success) {
        store.drafts.delete(draftKey);
        if (saved.data)
          extensionState.feed.adopt(saved.data, extensionState.authority);
        setOpen(false);
        try {
          router.refresh();
        } catch {
          /* the write is committed */
        }
      } else {
        store.drafts.set(draftKey, {
          patch,
          recovery: saved.code === "conflict" ? "conflict" : "editing",
          generation,
          current: saved.current,
        });
        if (saved.current) {
          setReviewChoices({});
          setCurrent(saved.current);
        }
        if (
          saved.code === "forbidden" ||
          saved.code === "not_found" ||
          saved.code === "unauthenticated"
        )
          store.drafts.delete(draftKey);
        setError(
          saved.error ||
            "We couldn’t save the room. Your changes are still here.",
        );
      }
    } catch {
      if (store.drafts.get(draftKey)?.generation !== generation) return;
      store.drafts.set(draftKey, { patch, recovery: "unknown", generation });
      setUncertain(true);
      setError("Checking whether your changes saved…");
      const checked = await extensionState.feed.reconcile();
      if (store.drafts.get(draftKey)?.generation !== generation) return;
      if (checked.status === "denied") {
        store.drafts.delete(draftKey);
        setError("This room is no longer available.");
      } else if (checked.status === "fresh" && checked.data) {
        reviewCurrent(checked.data);
      } else {
        setCurrent(
          checked.status === "fresh" ? (checked.data ?? undefined) : undefined,
        );
        setError(
          "The save outcome is uncertain. Your changes are kept in this tab. Review the current room before saving again.",
        );
      }
    } finally {
      setIsLoading(false);
    }
  }

  async function handleDelete() {
    if (isDeleting) return;

    setIsDeleting(true);
    setDeleteError(null);

    try {
      const result = await deleteOffice(office.id);

      if (result.success) {
        setOpen(false);
        router.push(workspacePath(workspaceSlug));
        router.refresh();
      } else {
        setDeleteError(result.error || "Failed to delete office");
      }
    } catch {
      // Same unknown outcome as the save: the delete may have gone through.
      setDeleteError(
        "Couldn't reach the server, so the room may or may not be gone. Close and reopen to see.",
      );
      router.refresh();
    } finally {
      setIsDeleting(false);
    }
  }

  if (isConfirmingDelete) {
    return (
      <Dialog open={open} onOpenChange={handleOpenChange}>
        {renderTrigger ? renderTrigger(() => handleOpenChange(true), open) : children ? <DialogTrigger asChild>{children}</DialogTrigger> : null}
        <DialogContent
          onCloseAutoFocus={onCloseAutoFocus}
          className="bg-surface border-line"
          onEscapeKeyDown={(e) => {
            e.stopPropagation();
            if (isLoading || isDeleting) e.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle className="text-ink">Delete Office</DialogTitle>
            <DialogDescription className="text-ink-2">
              This action cannot be undone. This will permanently delete{" "}
              <span className="font-semibold text-ink">{displayName}</span>,
              erase its saved office chat, and end any call still running in it.
              {office.ownerId ? (
                <>
                  {" "}
                  {office.ownerName ?? "Its tenant"} becomes a visitor: still a
                  member, without a room of their own until you create one for
                  them.
                </>
              ) : null}
            </DialogDescription>
          </DialogHeader>
          {deleteError && (
            <p
              role="alert"
              className="border-l-2 border-shut pl-3 text-sm text-shut"
            >
              {deleteError}
            </p>
          )}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setIsConfirmingDelete(false);
                setDeleteError(null);
              }}
              disabled={isDeleting}
              className="text-ink-2 hover:text-ink hover:bg-raised"
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={handleDelete}
              disabled={isDeleting}
              className=" disabled:opacity-50"
            >
              {isDeleting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Deleting…
                </>
              ) : (
                "Delete Office"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {renderTrigger ? renderTrigger(() => handleOpenChange(true), open) : children ? <DialogTrigger asChild>{children}</DialogTrigger> : null}
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        className={`bg-surface border-line room-settings-dialog ${catalogOpen ? "room-settings-catalog" : ""}`}
        onEscapeKeyDown={(e) => {
          e.stopPropagation();
          if (isLoading || isDeleting) e.preventDefault();
          else if (catalogOpen) {
            e.preventDefault();
            setCatalogOpen(false);
          }
        }}
      >
        <DialogHeader>
          <DialogTitle ref={catalogHeading} tabIndex={-1} className="text-ink">
            {catalogOpen ? "Choose extensions" : "Office Settings"}
          </DialogTitle>
          <DialogDescription className="text-ink-2">
            {isPersonal
              ? "A person's room goes by their name. Choose the word it is read with, and describe how to use the room."
              : "Rename this room and describe how your team should use it."}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          {catalogOpen && snapshot ? (
            <>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setCatalogOpen(false)}
              >
                ← Back to room settings
              </Button>
              <ExtensionCatalog
                snapshot={snapshot}
                selections={extensions?.selections ?? snapshot.selections}
                onChange={chooseExtensions}
                disabled={isLoading || uncertain}
                roomName={displayName}
                safe={safe}
              />
            </>
          ) : (
            <>
              {isPersonal ? (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-ink-2">
                    Sign on the door
                  </p>
                  <PlaceWordPicker
                    ownerName={office.ownerName ?? office.name}
                    placeWord={sign ?? storedSign}
                    size="md"
                    // Back to the word on the door is the same as never having
                    // touched it: otherwise picking X and then X-back would still
                    // send the stale word over a sign the tenant changed meanwhile.
                    onChange={(word) => {
                      capture("placeWord", word, storedSign);
                      setSign(word === storedSign ? null : word);
                    }}
                    disabled={isLoading || !ordinaryReady}
                  />
                  <p className="text-xs text-ink-3">
                    The sign changes only here, when this form is saved.
                  </p>
                </div>
              ) : null}
              <div className="space-y-2" hidden={isPersonal}>
                <label
                  htmlFor="office-name"
                  className="text-sm font-medium text-ink-2"
                >
                  Room Name
                </label>
                <Input
                  id="office-name"
                  name="name"
                  value={nameValue}
                  onChange={(e) => {
                    capture("name", e.target.value, storedName);
                    setName(
                      e.target.value === storedName
                        ? null
                        : e.target.value,
                    );
                  }}
                  placeholder="e.g., Lobby, Design Room, Dev Cave..."
                  required={!isPersonal}
                  minLength={4}
                  maxLength={29}
                  disabled={isLoading || isPersonal || !ordinaryReady}
                  className="bg-raised border-line text-ink placeholder:text-ink-2"
                />
                <p className="text-xs text-ink-3">4–29 characters.</p>
              </div>
              <div className="space-y-2">
                <label
                  htmlFor="office-description"
                  className="text-sm font-medium text-ink-2"
                >
                  Description
                </label>
                <Textarea
                  id="office-description"
                  name="description"
                  value={descriptionValue}
                  onChange={(e) => {
                    capture("description", e.target.value, storedDescription);
                    setDescription(
                      e.target.value === storedDescription
                        ? null
                        : e.target.value,
                    );
                  }}
                  placeholder="Add info on how to use this room — what it's for, when to hop in, and any etiquette to follow."
                  maxLength={500}
                  rows={4}
                  disabled={isLoading || !ordinaryReady}
                  className="bg-raised border-line text-ink placeholder:text-ink-2 resize-none"
                />
              </div>
              <div className="space-y-2">
                <label htmlFor={`room-visibility-${office.id}`} className="text-sm font-medium text-ink-2">
                  Room visibility
                </label>
                <select
                  id={`room-visibility-${office.id}`}
                  name="occupancyVisibility"
                  value={visibility ?? storedVisibility}
                  disabled={isLoading || !ordinaryReady}
                  onChange={(e) => {
                    const value = e.target.value as NonNullable<RoomPatch["occupancyVisibility"]>;
                    capture("occupancyVisibility", value, storedVisibility);
                    setVisibility(value === storedVisibility ? null : value);
                  }}
                  className="h-10 w-full rounded-row border border-line bg-raised px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent-text"
                >
                  <option value="people">Show who is in</option>
                  <option value="count">Show number of people</option>
                  <option value="presence">Presence only</option>
                </select>
                <p className="text-xs text-ink-3">
                  What workspace members see before entering. Presence only shows the room owner’s Online/Away status, without room occupancy.
                  People let in can see who is inside. Your door still controls entry.
                </p>
              </div>
              {!desktopExtras && (
                <section className="border-t border-line pt-4">
                  <h3 className="font-semibold text-ink">Extensions</h3>
                  <p className="mt-1 text-sm text-ink-2">
                    To customize this room, use a desktop computer and widen your window.
                    Saved extensions are kept.
                  </p>
                </section>
              )}
              {desktopExtras && (
                <section className="border-t border-line pt-4">
                  <h3 className="font-semibold text-ink">Extensions</h3>
                  <p className="mb-3 text-sm text-ink-2">
                    {(extensions?.selections ?? snapshot?.selections)?.length
                      ? `${(extensions?.selections ?? snapshot?.selections)?.length} selected`
                      : "Make this room yours with a pet, a plant or a useful little tool."}
                  </p>
                  {extensionState.status === "loading" ? (
                    <p role="status">Loading room extras…</p>
                  ) : extensionState.status === "incompatible" ? (
                    <>
                      <p role="status">
                        Reload to update the extension catalog.
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => window.location.reload()}
                      >
                        Reload
                      </Button>
                    </>
                  ) : extensionState.status !== "fresh" ? (
                    <>
                      <p role="status">The catalog couldn’t load.</p>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void extensionState.feed.reconcile()}
                      >
                        Check again
                      </Button>
                    </>
                  ) : snapshot?.availability === "disabled" ? (
                    <p role="status">
                      Room extensions are temporarily unavailable. Saved choices
                      are kept.
                    </p>
                  ) : (
                    <Button
                      ref={catalogButton}
                      type="button"
                      variant="outline"
                      disabled={isLoading || !ordinaryReady}
                      onClick={() => setCatalogOpen(true)}
                    >
                      Choose extensions
                    </Button>
                  )}
                  {extensions && snapshot?.availability === "disabled" && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setExtensions(undefined)}
                    >
                      Discard extension changes
                    </Button>
                  )}
                </section>
              )}
            </>
          )}
          {error && (
            <p
              role="alert"
              className="border-l-2 border-shut pl-3 text-sm text-shut"
            >
              {error}
            </p>
          )}
          {current && (
            <section
              className="border border-line p-3 space-y-3"
              aria-label="Review current room"
            >
              <h3 className="font-semibold">Current room and your changes</h3>
              {(["name", "description", "placeWord", "occupancyVisibility"] as const)
                .filter((field) => baselines[field])
                .map((field) => (
                  <div key={field}>
                    <p className="text-sm font-semibold">
                      {field === "occupancyVisibility"
                        ? "Room visibility"
                        : field === "placeWord"
                        ? "Sign"
                        : field === "description"
                          ? "Description"
                          : "Name"}
                    </p>
                    <p className="text-sm">
                      Saved: {field === "occupancyVisibility" ? OCCUPANCY_VISIBILITY_LABELS[current.fields.occupancyVisibility] : current.fields[field] ?? "Not set"}
                    </p>
                    <p className="text-sm">
                      Your draft:{" "}
                      {field === "occupancyVisibility"
                        ? visibility ? OCCUPANCY_VISIBILITY_LABELS[visibility] : "Not set"
                        : field === "name"
                        ? name
                        : field === "description"
                          ? description
                          : sign}
                    </p>
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={reviewChoices[field] !== false}
                        onChange={(e) =>
                          setReviewChoices((old) => ({
                            ...old,
                            [field]: e.target.checked,
                          }))
                        }
                      />{" "}
                      Use my {field === "placeWord" ? "sign" : field === "occupancyVisibility" ? "room visibility" : field}; uncheck
                      to keep saved
                    </label>
                  </div>
                ))}
              {desktopExtras && extensions && (
                <div className="text-sm">
                  <p>
                    Saved extensions:{" "}
                    {current.selections.map((x) => x.displayName).join(", ") ||
                      "None"}
                  </p>
                  <p>
                    Your draft:{" "}
                    {extensions.selections
                      .map(
                        (x) =>
                          snapshot?.catalog.find((m) => m.id === x.extensionId)
                            ?.title ?? x.extensionId,
                      )
                      .join(", ") || "None"}
                  </p>
                  <label className="flex min-h-11 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={reviewChoices.extensions !== false}
                      onChange={(e) =>
                        setReviewChoices((old) => ({
                          ...old,
                          extensions: e.target.checked,
                        }))
                      }
                    />{" "}
                    Use my extension choices; uncheck to keep saved
                  </label>
                </div>
              )}
              <Button
                type="button"
                variant="outline"
                disabled={!desktopExtras && !!extensions}
                onClick={reapply}
              >
                Reapply my changes
              </Button>
            </section>
          )}
          {uncertain && !isLoading && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void checkCurrent()}
            >
              Check again
            </Button>
          )}
          {canDelete && !catalogOpen && (
            <div className="flex items-center justify-between rounded-lg border border-shut bg-raised p-3">
              <div>
                <p className="text-sm font-medium text-ink">Delete Office</p>
                <p className="text-xs text-ink-2">
                  Permanently delete this room and its saved office chat.
                </p>
              </div>
              <Button
                type="button"
                variant="destructive"
                onClick={() => setIsConfirmingDelete(true)}
                disabled={isLoading}
                className="ml-4 shrink-0"
              >
                Delete Office
              </Button>
            </div>
          )}
          {!desktopExtras && extensions && (
            <div className="text-sm text-ink-2">
              <p role="status">
                Widen this window or use a desktop to finish these changes.
              </p>
              <Button
                type="button"
                variant="outline"
                disabled={isLoading || (uncertain && !current)}
                onClick={() => setExtensions(undefined)}
              >
                Discard extension changes
              </Button>
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                store.drafts.delete(draftKey);
                setUncertain(false);
                setOpen(false);
              }}
              disabled={isLoading}
              className="text-ink-2 hover:text-ink hover:bg-raised-hover"
            >
              {uncertain ? "Discard draft" : "Cancel"}
            </Button>
            <Button
              type="submit"
              disabled={
                !hasChanges ||
                !nameValid ||
                isLoading ||
                uncertain ||
                !!current ||
                !ordinaryReady ||
                (!desktopExtras && !!extensions)
              }
              className=""
            >
              {isLoading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Saving…
                </>
              ) : (
                "Save Changes"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
