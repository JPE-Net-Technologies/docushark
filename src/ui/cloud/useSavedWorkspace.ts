import { useEffect, useState } from 'react';
import { loadConnection, workspaceNamed, type WorkspaceName } from '../../api/relayConnection';
import { DEFAULT_WORKSPACE_ID, activeWorkspaceId } from '../../store/activeWorkspace';
import { useConnectionStore } from '../../store/connectionStore';

const NONE: WorkspaceName = { name: null, slug: null };

/**
 * What the workspace this tab is in is called. That's saved with the connection, which tells
 * nobody when it changes, so it's read again with each new token: a switch to another workspace
 * keeps the session signed in and changes only that. By the time the token is set the name is
 * saved (`completeCloudSignIn`).
 */
function useWorkspaceHere(token: string | null): WorkspaceName {
  const workspaceId = useConnectionStore(activeWorkspaceId);
  const [, setTimesRead] = useState(0);
  useEffect(() => {
    let current = true;
    void loadConnection().then(() => {
      if (current) setTimesRead((n) => n + 1);
    });
    return () => {
      current = false;
    };
  }, [token]);
  return workspaceNamed(workspaceId === DEFAULT_WORKSPACE_ID ? null : workspaceId) ?? NONE;
}

/** The workspace this session is in, by name. Nothing while nobody is signed in. */
export function useSavedWorkspace(): WorkspaceName {
  const token = useConnectionStore((s) => s.token);
  const here = useWorkspaceHere(token);
  return token ? here : NONE;
}

/** What the workspace whose documents are listed is called, or null while that isn't known. A session that has lapsed still has it. */
export function useActiveWorkspaceName(): string | null {
  return useWorkspaceHere(useConnectionStore((s) => s.token)).name;
}
