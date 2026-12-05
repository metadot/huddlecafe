/** Raising this requires a forward migration extending durable deleted-room retention. */
export const CALL_TOKEN_TTL_SECONDS = 3600;
export const CALL_TOKEN_SKEW_SECONDS = 300;
export const DELETED_ROOM_RETENTION_SECONDS = CALL_TOKEN_TTL_SECONDS + CALL_TOKEN_SKEW_SECONDS;
