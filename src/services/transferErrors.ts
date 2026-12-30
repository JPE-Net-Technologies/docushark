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

/** Why a move to Personal stopped on this device, before the workspace was asked to delete anything. */
export type MoveStop =
  /** Nobody is signed in to the workspace. */
  | 'signed_out'
  /** The workspace doesn't have it. */
  | 'not_there'
  /** The workspace lists it, and has lost its content. */
  | 'content_lost'
  /** This device doesn't have everything the workspace does, or can't tell. */
  | 'not_in_step'
  /** It isn't open, and the copy here has work that the workspace refused, or hasn't been sent. */
  | 'unsent'
  /** Another document was opened before the copy was made. */
  | 'closed'
  /** The document can't be read whole. */
  | 'unreadable'
  /** No room on this device for the personal copy. */
  | 'no_room';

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
  | MoveStop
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

/** A move to Personal that stops here. Nothing has changed yet. */
export class MoveStoppedError extends Error {
  constructor(readonly code: MoveStop | 'files_failed') {
    super(`The move to Personal stopped: ${code}`);
    this.name = 'MoveStoppedError';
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
  if (error instanceof MoveStoppedError) return error.code;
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
    if (status === 504) return 'timeout'; // a request's own time limit answers with this, too
    if (status >= 500) return 'server';
    return 'unknown';
  }
  if (error instanceof TypeError) return 'network';
  return 'unknown';
}

/** Whether the relay itself answered, so it's done with the request. A gateway in front of it answers for itself. */
export function wasAnswered(error: unknown): boolean {
  const status = statusOf(error);
  return status !== undefined && ![502, 503, 504].includes(status);
}

const TEXT: Record<Exclude<TransferErrorCode, 'unknown' | MoveStop>, string> = {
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
  if (code !== undefined && code in TEXT) return TEXT[code as keyof typeof TEXT];
  return message || 'Unknown error';
}

const TRY_AGAIN = 'Check your connection and try again.';
const SIGN_IN_AGAIN = 'You’re signed out of the workspace. Sign in again.';

/** Why a document is still in the workspace, for each cause that has words of its own. */
const STILL_THERE: Partial<Record<TransferErrorCode, string>> = {
  not_in_step: `This device couldn’t get the latest of it. ${TRY_AGAIN}`,
  unsent: 'This device has changes to it that your workspace doesn’t have. Open it, check that they’re there, and try again.',
  closed: 'Another document was opened before the move was done. Try again.',
  unreadable: 'Part of it can’t be read here. Update DocuShark and try again.',
  no_room: 'There’s no room for it on this device. Settings → Storage shows what uses the space.',
  files_failed: `Some of its files couldn’t be downloaded. ${TRY_AGAIN}`,
  forbidden: 'You don’t have permission to take it out of the workspace.',
  unauthorized: SIGN_IN_AGAIN,
  signed_out: SIGN_IN_AGAIN,
  network: `Your workspace can’t be reached. ${TRY_AGAIN}`,
  timeout: `Your workspace can’t be reached. ${TRY_AGAIN}`,
};

/**
 * What to tell the user about a move to Personal that didn't happen: the
 * document is where it was, and why. Unless it isn't listed any more, deleted
 * by somebody meanwhile, say. What became of it is told when that's noticed.
 */
export function notMovedText(name: string, code: TransferErrorCode | undefined, isListed: boolean): string {
  if (!isListed || code === 'not_there') return `“${name}” wasn’t moved: it can’t be opened in your workspace.`;
  if (code === 'content_lost') {
    return `“${name}” wasn’t moved: your workspace has lost its content. Open it, put a copy back, and try again.`;
  }
  const why = (code && STILL_THERE[code]) ?? 'Something went wrong. Try again in a moment.';
  return `“${name}” is still in your workspace, as it was. ${why}`;
}

/** The same when the workspace's answer got lost, so that nobody can say whether it's still there. */
export function maybeInWorkspaceText(name: string): string {
  return (
    `Your workspace didn’t say whether it took “${name}” out, so it may still be there. ` +
    'This device has a copy of it, as a personal document: look at both in Documents before you delete either.'
  );
}
