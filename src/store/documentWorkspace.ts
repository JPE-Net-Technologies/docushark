/**
 * Which workspace a document belongs to (DSK-320).
 *
 * One relay serves many workspaces, so a relay's address (JP-117) doesn't say
 * where a document goes. A save, its files and a live session all land in the
 * workspace the token names, whatever document they're for. So each of them
 * asks here first.
 */
import { workspaceIdFromRelayToken } from '../api/relayTokenUser';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { isSyncedDocument } from '../types/DocumentRegistry';
import { DEFAULT_WORKSPACE_ID } from './activeWorkspace';
import { beingMade } from './beingMade';
import { useConnectionStore } from './connectionStore';
import { useDocumentRegistry } from './documentRegistry';

/** The workspace a document belongs to. Undefined for a personal one, and when this device can't tell. */
export function documentWorkspaceId(docId: string): string | undefined {
  const asked = beingMade(docId)?.workspaceId;
  if (asked !== undefined) return asked === DEFAULT_WORKSPACE_ID ? undefined : asked;
  const record = useDocumentRegistry.getState().getRecord(docId);
  let known: string[];
  if (record) known = isSyncedDocument(record) ? [record.workspaceId] : [];
  // Not listed yet, as on a start with a lapsed sign-in: its offline copy says.
  else known = RelayDocumentCache.list().filter((copy) => copy.id === docId).map((copy) => copy.workspaceId);
  // `default` is what's noted when no workspace is known.
  return known.length === 1 && known[0] !== DEFAULT_WORKSPACE_ID ? known[0] : undefined;
}

/**
 * The workspace a token is for. Undefined when signed out, and on a relay with
 * a single workspace: its tokens name none, and every document there is in the
 * right place.
 */
export function tokenWorkspaceId(
  token: string | null | undefined = useConnectionStore.getState().token,
): string | undefined {
  const named = workspaceIdFromRelayToken(token);
  return named && named !== DEFAULT_WORKSPACE_ID ? named : undefined;
}

/** Whether a document belongs to another workspace than the one a token is for. */
export function belongsToAnotherWorkspace(docId: string, token?: string | null): boolean {
  const signedInTo = token === undefined ? tokenWorkspaceId() : tokenWorkspaceId(token);
  if (signedInTo === undefined) return false;
  const home = documentWorkspaceId(docId);
  return home !== undefined && home !== signedInTo;
}
