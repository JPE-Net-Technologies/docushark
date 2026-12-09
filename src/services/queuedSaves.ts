/**
 * What a queued save may do when it replays (DSK-320).
 *
 * A queued save is a whole document. Sent for one the workspace already has, it
 * replaces everything done there since. The relay can't refuse it as out of
 * date either: live edits don't raise a document's version. So a queued save
 * only ever adds a document. Work on one that the workspace has is kept apart,
 * as a personal copy.
 *
 * Few saves get here. Work on an open workspace document goes into its Y.Doc,
 * which merges. These are the saves an earlier version queued after signing
 * out, and those of a document the relay doesn't know.
 */
import { RelayError } from '../api/relayClient';
import { isCollabContentDoc } from '../collaboration/collaborationStore';
import { prefetchYdoc } from '../collaboration/prefetchYdoc';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { useConnectionStore } from '../store/connectionStore';
import { useNotificationStore } from '../store/notificationStore';
import { ensureDocBlobsLocal } from '../store/offlineAvailability';
import { usePersistenceStore } from '../store/persistenceStore';
import { getDocProvider } from '../store/relayDocumentStore';
import { asPersonalCopy } from '../store/trashStore';
import type { DiagramDocument } from '../types/Document';
import { hasWhiteboardNotes, isThere, notesOf } from './offlineCopies';
import { openDocumentById } from './openDocument';

/** What people put into a document, without its dates, its order and how its text is marked up. */
function workIn(doc: DiagramDocument): object {
  const text = (html: string) =>
    (new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '').replace(/\s+/g, ' ').trim();
  return {
    shapes: Object.fromEntries(Object.entries(doc.pages).map(([id, page]) => [id, page.shapes])),
    text: Object.fromEntries(
      Object.entries(doc.richTextPages?.pages ?? {})
        .map(([id, page]) => [id, text(page.content)])
        .filter(([, words]) => words !== ''),
    ),
    references: doc.references?.items ?? {},
    fields: doc.fields?.fields ?? {},
    notes: hasWhiteboardNotes(doc) ? notesOf(doc) : {},
  };
}

/**
 * Deal with a queued save of a document the workspace already has: its work is
 * kept as a personal copy, unless it's all there. True when there's nothing
 * left to send. False when the workspace doesn't have the document, so the save
 * adds it. Throws when the workspace can't say, or refuses.
 */
export async function keepQueuedWorkApart(queued: DiagramDocument): Promise<boolean> {
  const provider = getDocProvider();
  if (!provider) throw new Error('Not connected to host');
  const workspaceId = activeWorkspaceId();

  let there: DiagramDocument;
  try {
    const answer = await provider.getDocument(queued.id);
    there = 'document' in answer ? answer.document : answer;
  } catch (error) {
    if (error instanceof RelayError && error.status === 404) return false;
    throw error;
  }

  // The offline copy of the same save has the text of pages made offline, which
  // a queued body leaves out (`serializeDocForRest`).
  const cached = await RelayDocumentCache.get(workspaceId, queued.id).catch(() => null);
  const work = cached?.modifiedAt === queued.modifiedAt ? cached : queued;

  if (!isThere(workIn(work), workIn(there))) {
    const { collectionId: _collection, ...copy } = asPersonalCopy(work);
    copy.name = `${work.name} (my changes)`;
    await ensureDocBlobsLocal(copy).catch(() => false);
    // Throws when this device is full. The save then stays queued.
    usePersistenceStore.getState().adoptDocument(copy);
    useNotificationStore
      .getState()
      .info(
        `“${work.name}” may have changed in the workspace since your last edits here. Yours are in “${copy.name}”, a local document.`,
        { category: 'permanent', actionLabel: 'Open', onAction: () => void openDocumentById(copy.id) },
      );
  }

  // This device's copy is the workspace's again: its sync data first (DSK-318).
  // An open document's session sees to both.
  if (cached && !isCollabContentDoc(queued.id)) {
    const relayId = useConnectionStore.getState().host?.address ?? 'unknown';
    await prefetchYdoc(queued.id, { refresh: true })
      .then((result) => (result === 'failed' ? undefined : RelayDocumentCache.put(there, relayId, workspaceId)))
      .catch((error) => console.warn('[queuedSaves] the offline copy stays as it was:', error));
  }
  return true;
}
