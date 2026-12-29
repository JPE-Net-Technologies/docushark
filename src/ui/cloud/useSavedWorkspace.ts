import { useEffect, useState } from 'react';
import { loadConnection } from '../../api/relayConnection';
import { DEFAULT_WORKSPACE_ID, activeWorkspaceId } from '../../store/activeWorkspace';
import { useConnectionStore } from '../../store/connectionStore';

/** What a workspace is called, and its address, as far as they're known. */
export interface SavedWorkspace {
  name: string | null;
  slug: string | null;
}

const NONE: SavedWorkspace = { name: null, slug: null };

/**
 * What the workspaces are called that this tab has been in. The saved connection
 * says it only of the last one signed in to, which can be another tab's.
 */
const known = new Map<string, SavedWorkspace>();

/**
 * What the workspace this tab is in is called. That's saved with the connection, which tells
 * nobody when it changes, so it's read again with each new token: a switch to another workspace
 * keeps the session signed in and changes only that. By the time the token is set the name is
 * saved (`completeCloudSignIn`).
 */
function useWorkspaceHere(token: string | null): SavedWorkspace {
  const workspaceId = useConnectionStore(activeWorkspaceId);
  const [, setTimesRead] = useState(0);
  useEffect(() => {
    let current = true;
    void loadConnection().then((connection) => {
      if (connection?.workspaceName || connection?.workspaceSlug) {
        const { workspaceName: name, workspaceSlug: slug } = connection;
        known.set(connection.workspaceId ?? DEFAULT_WORKSPACE_ID, { name, slug });
      }
      if (current) setTimesRead((n) => n + 1);
    });
    return () => {
      current = false;
    };
  }, [token]);
  return known.get(workspaceId) ?? NONE;
}

/** The workspace this session is in, by name. Nothing while nobody is signed in. */
export function useSavedWorkspace(): SavedWorkspace {
  const token = useConnectionStore((s) => s.token);
  const here = useWorkspaceHere(token);
  return token ? here : NONE;
}

/** What the workspace whose documents are listed is called, or null while that isn't known. A session that has lapsed still has it. */
export function useActiveWorkspaceName(): string | null {
  return useWorkspaceHere(useConnectionStore((s) => s.token)).name;
}
