/**
 * Who this device says it is to everyone else in a shared document.
 *
 * The relay knows an account id and no name, so the name comes from the
 * workspace directory, as it does everywhere else a person is shown. Until the
 * directory has loaded, or where there is none (self-hosted), the name is
 * "Unknown user": never the raw id.
 */
import { resolvePersonName, useWorkspaceDirectory } from '../store/workspaceDirectoryStore';
import { personColor } from '../utils/personColor';

export interface LocalPresence {
  id: string;
  name: string;
  color: string;
}

export function localPresence(userId: string): LocalPresence {
  const members = Object.keys(useWorkspaceDirectory.getState().members);
  return { id: userId, name: resolvePersonName(userId), color: personColor(userId, members) };
}
