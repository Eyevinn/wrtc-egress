/**
 * The shared channel store cannot be reached (not connected, reconnecting,
 * timed out or the connection failed while a command was in flight). HTTP
 * handlers map this to 503 Service Unavailable.
 */
export class StoreUnavailableError extends Error {
  readonly code = "ESTOREUNAVAILABLE";

  constructor(message = "Channel store unavailable") {
    super(message);
    this.name = "StoreUnavailableError";
  }
}

export function isStoreUnavailable(e: unknown): boolean {
  return (
    e instanceof StoreUnavailableError ||
    (typeof e === "object" &&
      e !== null &&
      (e as { code?: unknown }).code === "ESTOREUNAVAILABLE")
  );
}

/** HTTP status for an error thrown while handling a request. */
export function httpStatusForError(e: unknown): number {
  return isStoreUnavailable(e) ? 503 : 500;
}
