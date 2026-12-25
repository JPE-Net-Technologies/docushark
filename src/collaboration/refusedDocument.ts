/**
 * A workspace document whose join the relay refused, as one it doesn't know.
 *
 * It can be in the workspace's list all the same, its content lost with a
 * server's disk. The relay then counts on a device that has a copy to save it
 * back (`handle_join_doc` in `relay/src/server/mod.rs`). The first edit here
 * did that, but the document takes no edits now (`notHereYet.ts`). So its copy
 * goes back without one, and the document opens.
 */
import { RelayError, VersionConflictError } from '../api/relayClient';
import { useConnectionStore } from '../store/connectionStore';
import { recordIsReadOnly, useDocumentRegistry } from '../store/documentRegistry';
import { loadDocumentFromStorage } from '../store/persistenceStore';
import { getDocProvider, useRelayDocumentStore } from '../store/relayDocumentStore';
import { isForeignRelayDoc, isSyncedDocument } from '../types/DocumentRegistry';
import { forgetRefusedJoin, useCollaborationStore } from './collaborationStore';

/** The session started here. Refused as well, the document isn't asked for once more. */
let secondTry: number | null = null;

/** Whether this person may save it, and in the workspace that refused it: another relay's document is at home there. */
function maySave(docId: string): boolean {
  const record = useDocumentRegistry.getState().getRecord(docId);
  if (!record || !isSyncedDocument(record) || recordIsReadOnly(record)) return false;
  return !isForeignRelayDoc(record, useConnectionStore.getState().host?.address);
}

/** Whether the workspace has its content after all. Throws when it can't say. */
async function isInWorkspace(docId: string): Promise<boolean> {
  const provider = getDocProvider();
  if (!provider) throw new Error('Not connected to host');
  try {
    await provider.getDocument(docId);
    return true;
  } catch (error) {
    if (error instanceof RelayError && error.status === 404) return false;
    throw error;
  }
}

/** Save this device's copy to the workspace. False when the document isn't in its list: it may have been deleted, long ago. */
async function giveBack(docId: string): Promise<boolean> {
  const workspace = useRelayDocumentStore.getState;
  if (!(await workspace().fetchDocumentList())) throw new Error('The workspace was left');
  const listed = workspace().relayDocuments[docId];
  if (!listed) return false;
  const copy = loadDocumentFromStorage(docId);
  if (!copy) throw new Error('No copy of it on this device');
  try {
    // Only onto what's listed: another device may have given its copy back.
    await workspace().saveToHost(copy, listed.serverVersion);
  } catch (error) {
    if (!(error instanceof VersionConflictError)) throw error;
  }
  return true;
}

/**
 * Open a refused document again, once, with this device's copy if the
 * workspace has lost its own. One that isn't in the workspace at all is left
 * to be edited here: nothing from there will replace it.
 */
export async function openRefusedDocumentAgain(docId: string): Promise<void> {
  const collab = useCollaborationStore.getState;
  const session = collab().sessionEpoch;
  if (session === secondTry || !maySave(docId)) return;
  /** Whether it was closed, or did open, meanwhile. */
  const isOver = () => collab().sessionEpoch !== session || !collab().isJoinRefused;
  try {
    let isThere = await isInWorkspace(docId);
    if (!isThere && !isOver()) isThere = await giveBack(docId);
    if (isOver()) return;
    forgetRefusedJoin();
    if (!isThere) return;
    collab().switchDocument(docId);
    secondTry = collab().sessionEpoch;
  } catch (error) {
    console.warn('[collab] a document the relay refused stays as it is:', error);
  }
}
