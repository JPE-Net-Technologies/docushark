/**
 * A workspace document whose join the relay refused, as one it doesn't know.
 *
 * That can pass: a relay that has only just started may not know it yet. So the
 * workspace is asked for the document after every refusal, and with that at
 * every connection. If it's there, it's joined once more.
 *
 * Or its content is nowhere in the workspace, lost with a server's disk, say.
 * Nothing is sent from here by itself then: another device may have a newer
 * copy, and work on this one may not be the document's owner's to publish.
 * - The workspace still lists it: it takes no edits until somebody puts a copy
 *   back (`services/putCopyBack.ts`).
 * - It doesn't list it either: its edits stay on this device. Saved there, it
 *   would be a new document, this person's own, whoever's it was.
 *
 * Until it goes live, the views follow what this device last synced of it, if it
 * did (`useCollaborationSync.ts`): the newest there is here.
 */
import { RelayError } from '../api/relayClient';
import { flushAutoSaveNow } from '../store/autoSaveGuard';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { loadDocumentFromStorage } from '../store/persistenceStore';
import { editorCopy, getDocProvider } from '../store/relayDocumentStore';
import type { DocumentMetadata } from '../types/Document';
import { isForeignRelayDoc } from '../types/DocumentRegistry';
import { useCollaborationStore, waitsToBeJoined } from './collaborationStore';

/** What the workspace has of a document. */
export interface InWorkspace {
  /** Its place in the list. */
  listed: DocumentMetadata | undefined;
  hasContent: boolean;
}

/**
 * Ask the workspace what it has of a document. Throws when it can't say.
 *
 * The list first: a copy put back from here names the version in it. Read after
 * the content was found missing, that could be the version of another device's
 * copy, put back in between, and the save would replace that.
 */
export async function askWorkspaceFor(docId: string): Promise<InWorkspace> {
  const provider = getDocProvider();
  if (!provider) throw new Error('Not connected to host');
  const listed = (await provider.listDocuments()).find(({ id }) => id === docId);
  try {
    await provider.getDocument(docId);
    return { listed, hasContent: true };
  } catch (error) {
    if (error instanceof RelayError && error.status === 404) return { listed, hasContent: false };
    throw error;
  }
}

/** The workspace has nothing of the open document, or only its place in the list. */
export function noteMissing(isListed: boolean): void {
  const { joinRefusal } = useCollaborationStore.getState();
  if (!isListed && joinRefusal !== 'unlisted') {
    useNotificationStore
      .getState()
      .warning('This document isn’t in the workspace any more. Your changes are kept on this device only.', { category: 'permanent' });
  }
  useCollaborationStore.setState({ joinRefusal: isListed ? 'content-lost' : 'unlisted' });
}

/** When the document was last joined once more: the session, its last sync, and the refusal before it. */
let joinedAgain: { sessionEpoch: number; syncEpoch: number; joinRefusals: number } | null = null;

/** Join the document again, on the connection there is. Until it syncs, nothing more is known of it. */
export function joinAgain(): void {
  useCollaborationStore.setState({ joinRefusal: 'refused' });
  useCollaborationStore.getState().getSyncProvider()?.resync();
}

/** Find out what the refusal of the open document means, and go by it. */
export async function askAboutRefusal(docId: string): Promise<void> {
  const collab = useCollaborationStore.getState;
  const { sessionEpoch, syncEpoch, joinRefusals } = collab();
  // Refused again right after that. It isn't tried a third time, until the next connection.
  const wasJoinedAgain =
    joinedAgain?.sessionEpoch === sessionEpoch &&
    joinedAgain.syncEpoch === syncEpoch &&
    joinedAgain.joinRefusals === joinRefusals - 1;
  const record = useDocumentRegistry.getState().getRecord(docId);
  // Another relay than its own has no say about it.
  if (!record || isForeignRelayDoc(record, useConnectionStore.getState().host?.address)) return;
  try {
    const { listed, hasContent } = await askWorkspaceFor(docId);
    // It was closed meanwhile, or has synced.
    const { joinRefusal } = collab();
    if (collab().sessionEpoch !== sessionEpoch || joinRefusal === null || joinRefusal === 'back') return;
    if (!hasContent) {
      joinedAgain = null;
      noteMissing(listed !== undefined);
    } else if (waitsToBeJoined()) {
      await joinOnceKeptApart(docId);
    } else if (!wasJoinedAgain) {
      joinedAgain = { sessionEpoch, syncEpoch, joinRefusals };
      collab().getSyncProvider()?.resync();
    }
  } catch (error) {
    console.warn('[collab] a document the relay refused stays as it is:', error);
  }
}

/**
 * The workspace has the open document again, and not from here. Keep what this
 * device has as a personal copy, if it's any different, and join it then. If
 * that fails (there may be no room for a copy), it stays as it was.
 */
export async function joinOnceKeptApart(docId: string): Promise<void> {
  const collab = useCollaborationStore.getState;
  const { sessionEpoch, joinRefusal: before } = collab();
  const isStill = () => collab().sessionEpoch === sessionEpoch && collab().joinRefusal === 'back';
  useCollaborationStore.setState({ joinRefusal: 'back' });
  try {
    flushAutoSaveNow();
    const copy = loadDocumentFromStorage(docId) ?? editorCopy(docId);
    if (copy) {
      // Lazy, as it imports the stores that import this folder.
      const { keepQueuedWorkApart } = await import('../services/queuedSaves');
      await keepQueuedWorkApart(copy);
    }
    if (isStill()) joinAgain();
  } catch (error) {
    if (isStill()) useCollaborationStore.setState({ joinRefusal: before });
    throw error;
  }
}
