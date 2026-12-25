/**
 * A workspace document whose join the relay refused, as one it doesn't know.
 *
 * That can pass: a relay that has only just started may not know it yet. The
 * document is opened again then, once.
 *
 * Or its content is nowhere in the workspace, lost with a server's disk, say.
 * Nothing from there can replace what is changed here, so it takes edits. If
 * it's still listed, the first one is saved with the whole document, as the
 * relay counts on (`handle_join_doc` in `relay/src/server/mod.rs`), and it can
 * go live. If not, its edits stay on this device (`isCollabContentDoc`).
 */
import { RelayError } from '../api/relayClient';
import { flushAutoSaveNow } from '../store/autoSaveGuard';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { getDocProvider } from '../store/relayDocumentStore';
import { isForeignRelayDoc } from '../types/DocumentRegistry';
import { useCollaborationStore } from './collaborationStore';

/** The session started here. Refused as well, the document isn't asked for once more. */
let secondTry: number | null = null;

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

/** Find out why the open document was refused: open it again, or let it be edited here. */
export async function openRefusedDocumentAgain(docId: string): Promise<void> {
  const collab = useCollaborationStore.getState;
  const session = collab().sessionEpoch;
  const record = useDocumentRegistry.getState().getRecord(docId);
  // Another relay than its own has no say about it.
  if (session === secondTry || !record || isForeignRelayDoc(record, useConnectionStore.getState().host?.address)) return;
  try {
    const isThere = await isInWorkspace(docId);
    // It was closed meanwhile, or did go live.
    if (collab().sessionEpoch !== session || collab().joinRefusal !== 'refused') return;
    if (isThere) {
      collab().switchDocument(docId);
      secondTry = collab().sessionEpoch;
    } else {
      // Opening it can count as a change to the autosave. Kept on this device,
      // which may have an old copy: only a change made from here on sends it.
      flushAutoSaveNow();
      useCollaborationStore.setState({ joinRefusal: 'content-missing' });
    }
  } catch (error) {
    console.warn('[collab] a document the relay refused stays as it is:', error);
  }
}

/** All of a document was saved to the workspace. If its content was missing there, it can go live now. */
export function openSavedDocument(docId: string): void {
  const { config, joinRefusal, switchDocument } = useCollaborationStore.getState();
  if (config?.documentId === docId && joinRefusal === 'content-missing') switchDocument(docId);
}
