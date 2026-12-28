/**
 * What somebody's role lets them do to the workspace itself, where there's no document to go by:
 * make a document in it, change its collections, save styles to it. The relay asks the same.
 * A role that isn't known is no reason to refuse here, since the relay does.
 */

import { useNotificationStore } from './notificationStore';
import { useUserStore } from './userStore';

export function mayAddToWorkspace(role: string | undefined = useUserStore.getState().currentUser?.role): boolean {
  return role !== 'viewer';
}

/** The same for one of its saved styles, saying why if it can't be changed. */
export function mayChangeStyles(): boolean {
  if (mayAddToWorkspace()) return true;
  useNotificationStore.getState().info('You can only view this workspace, so its styles stay as they are.');
  return false;
}

/** The same for one of its collections, saying why if it can't be changed. */
export function mayChangeCollections(): boolean {
  if (mayAddToWorkspace()) return true;
  useNotificationStore.getState().info('You can only view this workspace, so its collections stay as they are.');
  return false;
}
