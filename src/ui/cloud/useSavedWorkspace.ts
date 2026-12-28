import { useEffect, useState } from 'react';
import { loadConnection } from '../../api/relayConnection';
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
