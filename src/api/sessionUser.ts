/**
 * Who the app takes somebody for, and what they are in the workspace, as the session's token says.
 */

import { userFromRelayToken, workspaceIdFromRelayToken } from './relayTokenUser';
import { useConnectionStore, type AuthenticatedUser } from '../store/connectionStore';

/**
 * The person the token names. The one known so far may be another, or have the role they have in
 * the workspace they came from. A name that's known stays with its person, and so does the role
 * where the token names no workspace: that relay has only one.
 */
function userOf(token: string, known: AuthenticatedUser | null): AuthenticatedUser | null {
  const user = userFromRelayToken(token);
  if (!user || user.id !== known?.id) return user ?? known;
  const role = workspaceIdFromRelayToken(token) === null ? known.role : user.role;
  return { id: user.id, username: known.username, ...(role !== undefined ? { role } : {}) };
}

/**
 * Go by this token from here on. What's different from the person known so far: `person`, `role`,
 * or nothing. Nobody known before is nothing.
 */
export function takeOnUserOf(token: string): 'person' | 'role' | null {
  const { user: known, setUser } = useConnectionStore.getState();
  const user = userOf(token, known);
  if (user?.id === known?.id && user?.role === known?.role) return null;
  setUser(user);
  if (known === null) return null;
  return user?.id === known.id ? 'role' : 'person';
}
