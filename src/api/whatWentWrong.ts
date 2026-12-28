/**
 * What to tell somebody when a call to the website, or to the workspace's server, failed.
 */

import { isTransientAuthFailure, RelayError } from './relayClient';
import { WebClientError } from './webClient';

const UNREACHABLE = 'DocuShark can’t be reached. Check your connection and try again.';
const SIGNED_OUT = 'You’re signed out of the workspace. Sign in again.';
const NOT_IN_IT = 'You aren’t in this workspace any more.';

/**
 * The website's own sentence where it sent one, otherwise `otherwise`, which may say to try
 * again: a refusal that trying again can't change has its own words. `refused` are the
 * caller's, where it's about one thing in the workspace and not about being in it. Never a
 * code, and never the browser's words for a connection that isn't there.
 */
export function whatWentWrong(error: unknown, otherwise: string, refused = NOT_IN_IT): string {
  if (!(error instanceof WebClientError)) return otherwise;
  if (error.code === 'network_error') return UNREACHABLE;
  if (error.code === 'not_signed_in' || error.status === 401) return SIGNED_OUT;
  if (error.code === 'owner_required') return 'Only the workspace’s owner can do this.';
  if (error.status === 403) return refused;
  return error.message === error.code ? otherwise : error.message;
}

/**
 * The same for a call about a document to the workspace's server, whose answers are written
 * for developers: only the status counts.
 */
export function whatWentWrongWithDocument(error: unknown, otherwise: string, refused = NOT_IN_IT): string {
  // `fetch` without a connection, in the desktop app too (`relayFetch`), or no answer in time.
  if (error instanceof TypeError) return UNREACHABLE;
  if (!(error instanceof RelayError)) return whatWentWrong(error, otherwise, refused);
  if (error.status === 504) return UNREACHABLE;
  if (error.isAuthError && !isTransientAuthFailure(error.message)) return SIGNED_OUT;
  if (error.isForbidden) return refused;
  return error.status === 410 ? 'This document has been deleted.' : otherwise;
}
