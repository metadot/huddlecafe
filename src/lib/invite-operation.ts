/** The timestamp is part of the immutable request identity, not a refreshable companion field. */
export const INVITE_OPERATION_WINDOW_MS = (24 * 60 + 5) * 60_000;
export function newInviteOperation(now = Date.now()): string {
  return `v1.${now}.${crypto.randomUUID()}`;
}

export function inviteOperationTime(id: string, now: number, separateTimestamp?: number): number | null {
  const match = /^v1\.(0|[1-9]\d{0,15})\.([\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12})$/.exec(id);
  if (!match) return null;
  const issued = Number(match[1]);
  if (!Number.isSafeInteger(issued) || (separateTimestamp !== undefined && separateTimestamp !== issued)
    || issued <= now - INVITE_OPERATION_WINDOW_MS || issued > now + 5 * 60_000) return null;
  return issued;
}
