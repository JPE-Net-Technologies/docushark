/**
 * What to tell somebody when a call to the website failed.
 */

import { WebClientError } from './webClient';

/**
 * The website's own sentence where it sent one, otherwise `otherwise`, which may say to try
 * again: a refusal that trying again can't change has its own words. Never a code, and never
 * the browser's words for a connection that isn't there.
 */
export function whatWentWrong(error: unknown, otherwise: string): string {
  if (!(error instanceof WebClientError)) return otherwise;
  if (error.code === 'network_error') return 'DocuShark can’t be reached. Check your connection and try again.';
  if (error.code === 'not_signed_in' || error.status === 401) return 'You’re signed out of the workspace. Sign in again.';
  if (error.code === 'owner_required') return 'Only the workspace’s owner can do this.';
  if (error.status === 403) return 'You aren’t in this workspace any more.';
  return error.message === error.code ? otherwise : error.message;
}
