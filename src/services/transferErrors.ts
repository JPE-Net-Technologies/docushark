/**
 * Why a document transfer failed, as a stable code (DSK-33).
 *
 * The transfer service used to pass a failure on as its message text, and the
 * document browser guessed the cause from words in it ("401", "token", "timed
 * out", "version conflict"). A reworded relay message slipped through to the
 * user as raw text. The cause is now read where the failure is caught: from
 * the relay's HTTP status and error code when the relay refused, from the kind
 * of error otherwise. Never from the message's words.
 */

export type TransferErrorCode =
  /** The session's token was refused (401): sign in again. */
  | 'unauthorized'
  /** The token is fine but this document isn't the caller's to move (403). */
  | 'forbidden'
  /** The relay has no such document (404). */
  | 'not_found'
  /** The document was deleted on the relay (410, JP-375). */
  | 'deleted'
  /** The relay copy changed since it was read (409, `VERSION_CONFLICT`). */
  | 'version_conflict'
  /** The document is over the relay's size limit (413, `DOC_TOO_LARGE`). */
  | 'too_large'
  /** The workspace has no storage left for it (507). */
  | 'storage_full'
  /** Some of the document's files couldn't be uploaded with it. */
  | 'files_failed'
  /** The relay failed on its side (5xx). */
  | 'server'
  /** The relay couldn't be reached. */
  | 'network'
  /** The relay didn't answer in time. */
  | 'timeout'
  /** Anything else: show the failure's own message. */
  | 'unknown';

/**
 * Some of a document's files couldn't be uploaded with it: the relay save
 * uploads them first and stops if any fails.
 */
export class AssetUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssetUploadError';
  }
}

/** The transfer service's own deadline ran out before the relay answered. */
export class TransferTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransferTimeoutError';
  }
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

/** The relay's structured error code, when its error body carried one. */
function relayCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('body' in error)) return undefined;
  const body = (error as { body?: unknown }).body;
  if (typeof body !== 'object' || body === null) return undefined;
  const code = (body as { errorCode?: unknown; error_code?: unknown }).errorCode ??
    (body as { error_code?: unknown }).error_code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Classify a failure from the transfer path. A relay refusal (a `RelayError`,
 * read structurally so this module needs no client import) is classified by its
 * error code and HTTP status; a `fetch` that couldn't reach the relay rejects
 * with a `TypeError`; the service's own deadline is a `TransferTimeoutError`.
 */
export function transferErrorCode(error: unknown): TransferErrorCode {
  if (error instanceof TransferTimeoutError) return 'timeout';
  if (error instanceof AssetUploadError) return 'files_failed';
  const status = statusOf(error);
  if (status !== undefined) {
    const code = relayCodeOf(error);
    if (code === 'VERSION_CONFLICT' || status === 409) return 'version_conflict';
    if (code === 'DOC_TOO_LARGE' || status === 413) return 'too_large';
    if (status === 401) return 'unauthorized';
    if (status === 403) return 'forbidden';
    if (status === 404) return 'not_found';
    if (status === 410) return 'deleted';
    if (status === 507) return 'storage_full';
    if (status >= 500) return 'server';
    return 'unknown';
  }
  if (error instanceof TypeError) return 'network';
  return 'unknown';
}

const TEXT: Record<Exclude<TransferErrorCode, 'unknown'>, string> = {
  unauthorized: 'Relay session expired — please sign in again.',
  forbidden: 'Only the document owner can do that.',
  not_found: 'The relay no longer has this document.',
  deleted: 'This document was deleted on the relay.',
  version_conflict: 'The relay copy was changed since you opened it. Please reload and try again.',
  too_large: 'Document is too large for the relay.',
  storage_full: 'The workspace has no storage left for this document.',
  files_failed: "Some of this document's files couldn't be uploaded. Check your connection and try again.",
  server: 'The relay ran into a problem. Please try again in a moment.',
  network: "Couldn't reach the relay. Check your connection and try again.",
  timeout: "The relay didn't answer in time. Check your connection and try again.",
};

/**
 * What to tell the user about a failed transfer: the text for its code, or,
 * when nothing classified it, its own message (never swallowed).
 */
export function transferErrorText(message: string | undefined, code: TransferErrorCode | undefined): string {
  if (code !== undefined && code !== 'unknown') return TEXT[code];
  return message || 'Unknown error';
}
