import { useEffect, useState } from 'react';
import { loadConnection } from '../../api/relayConnection';
import { workspaceIdFromRelayToken } from '../../api/relayTokenUser';
import { DEFAULT_WORKSPACE_ID, activeWorkspaceId } from '../../store/activeWorkspace';
import { useConnectionStore } from '../../store/connectionStore';

/** What a workspace is called, and its address, as far as they're known. */
export interface SavedWorkspace {
  name: string | null;
  slug: string | null;
}

const NONE: SavedWorkspace = { name: null, slug: null };

/**
 * The workspace this session is in, by name. The name is saved with the connection, which tells
 * nobody when it changes, so it's read again with each new token: a switch to another workspace
 * keeps the session signed in and changes only that. By the time the token is set the name is
 * saved (`completeCloudSignIn`). Nothing while nobody is signed in.
 */
export function useSavedWorkspace(): SavedWorkspace {
  const token = useConnectionStore((s) => s.token);
  const [saved, setSaved] = useState(NONE);
  useEffect(() => {
    if (!token) {
      setSaved(NONE);
      return undefined;
    }
    let current = true;
    void loadConnection().then((connection) => {
      if (current) setSaved({ name: connection?.workspaceName ?? null, slug: connection?.workspaceSlug ?? null });
    });
    return () => {
      current = false;
    };
  }, [token]);
  return saved;
}

/**
 * What the workspace whose documents are listed is called, or null while that isn't known. The saved name
 * comes with the id of the workspace it's of, so this is never the name of the one just left; and a session
 * that has lapsed still has it.
 */
export function useActiveWorkspaceName(): string | null {
  const workspaceId = useConnectionStore(activeWorkspaceId);
  const token = useConnectionStore((s) => s.token);
  const [saved, setSaved] = useState<{ workspaceId: string; name: string | null } | null>(null);
  useEffect(() => {
    let current = true;
    void loadConnection().then((connection) => {
      if (!current) return;
      const jwt = connection?.jwt;
      setSaved(jwt ? { workspaceId: workspaceIdFromRelayToken(jwt) ?? DEFAULT_WORKSPACE_ID, name: connection.workspaceName } : null);
    });
    return () => {
      current = false;
    };
  }, [token]);
  return saved?.workspaceId === workspaceId ? saved.name : null;
}
