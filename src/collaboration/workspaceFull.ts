/**
 * A workspace with no room for one more connection. The relay refuses AUTH, but
 * the token is good: the editor stays signed in, works on the copy this device
 * has, and tries again later.
 */

import { ERR_EDITOR_LIMIT, ERR_WORKSPACE_CONNECTION_LIMIT, hasErrorCode } from './protocol';

/** Which limit was reached: connections of any kind, or editors. */
export type WorkspaceFull = 'connections' | 'editors';

/** The limit an AUTH refusal is about, or null when it's about something else. */
export function workspaceFullFrom(error: string): WorkspaceFull | null {
  if (hasErrorCode(error, ERR_WORKSPACE_CONNECTION_LIMIT)) return 'connections';
  if (hasErrorCode(error, ERR_EDITOR_LIMIT)) return 'editors';
  return null;
}

/** What the person kept out reads, wherever the connection state shows. */
export const WORKSPACE_FULL_MESSAGES: Record<WorkspaceFull, string> = {
  connections:
    'This workspace is full right now: too many people and devices are connected. ' +
    'Your changes are saved on this device, and DocuShark keeps trying.',
  editors:
    'Too many people are editing in this workspace right now. ' +
    'Your changes are saved on this device, and DocuShark keeps trying.',
};
