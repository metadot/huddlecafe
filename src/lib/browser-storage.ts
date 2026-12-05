/**
 * Browser storage keys from before the rename began `dropin.` or `dropin:`.
 * A key that just changed name would reset everyone's saved settings, so each
 * read under a new `huddlecafe.` or `huddlecafe:` name falls back to the old
 * name once and moves the value across.
 */

const PREFIX = "huddlecafe";
const LEGACY_PREFIX = "dropin";

/** The name `key` had before the rename, or null for a key that never had one. */
export function legacyStorageKey(key: string): string | null {
  const rest = key.slice(PREFIX.length);
  return key.startsWith(PREFIX) && (rest.startsWith(".") || rest.startsWith(":")) ? LEGACY_PREFIX + rest : null;
}

/**
 * `storage.getItem(key)`, reading the old name when the new one is empty: the
 * old value is returned, written under the new name and removed. Once moved,
 * a read is a single `getItem` again.
 *
 * A refused read throws, exactly as `getItem` does, because callers already
 * decide what a refusal means. A refused move does not: the old value is still
 * the answer, and it stays under the old name for the next read to retry.
 */
export function readStorageItem(storage: Pick<Storage, "getItem" | "setItem" | "removeItem">, key: string): string | null {
  const value = storage.getItem(key);
  if (value !== null) return value;
  const legacy = legacyStorageKey(key);
  if (legacy === null) return null;
  const old = storage.getItem(legacy);
  if (old === null) return null;
  try {
    storage.setItem(key, old);
    storage.removeItem(legacy);
  } catch {
    // Full or read-only storage: keep the old name so nothing is lost.
  }
  return old;
}

/**
 * `storage.removeItem(key)` for a renamed key: the old name goes too, or the
 * next read would find it there and bring the removed value back.
 */
export function removeStorageItem(storage: Pick<Storage, "removeItem">, key: string): void {
  storage.removeItem(key);
  const legacy = legacyStorageKey(key);
  if (legacy !== null) storage.removeItem(legacy);
}
