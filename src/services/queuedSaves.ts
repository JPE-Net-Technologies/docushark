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
import { loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { getDocProvider } from '../store/relayDocumentStore';
import { getTrashItem } from '../storage/TrashStorage';
import { asPersonalCopy } from '../store/trashStore';
import type { DiagramDocument } from '../types/Document';
import { hasWhiteboardNotes, isThere, notesOf } from './offlineCopies';
import { openDocumentById } from './openDocument';

/** A writing page as it reads: without the ids its blocks are given, and nothing for an empty one. */
function reading(html: string): string {
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  body.querySelectorAll('[id]').forEach((element) => element.removeAttribute('id'));
  const isEmpty = !body.textContent?.trim() && [...body.children].every((block) => block.tagName === 'P' && !block.children.length);
  return isEmpty ? '' : body.innerHTML.replace(/\s+/g, ' ').trim();
}

/** What people put into a document, without its dates and its order. */
function workIn(doc: DiagramDocument): object {
  return {
    name: doc.name,
    canvas: Object.fromEntries(Object.entries(doc.pages).map(([id, page]) => [id, { name: page.name, shapes: page.shapes }])),
    writing: Object.fromEntries(
      Object.entries(doc.richTextPages?.pages ?? {}).map(([id, page]) => [id, { name: page.name, text: reading(page.content) }]),
    ),
    references: doc.references?.items ?? {},
    fields: doc.fields?.fields ?? {},
    notes: hasWhiteboardNotes(doc) ? notesOf(doc) : {},
  };
}

/** Both ways: something missing there may be what was deleted here. */
function isSameWork(a: DiagramDocument, b: DiagramDocument): boolean {
  return isThere(workIn(a), workIn(b)) && isThere(workIn(b), workIn(a));
}

/** Documents whose copy found no room, so that it's said once. */
const toldOfNoRoom = new Set<string>();

/**
 * Deal with a queued save of a document the workspace already has: its work is
 * kept as a personal copy, unless it's the same there. True when there's nothing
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

  // The same id for the same save: another tab, or a start after the app was
  // closed midway, finds the copy made.
  const copyId = `${queued.id}-${queued.modifiedAt.toString(36)}`;
  if (!isSameWork(work, there) && !loadDocumentFromStorage(copyId) && !getTrashItem(copyId)) {
    const { collectionId: _collection, ...copy } = asPersonalCopy(work);
    copy.id = copyId;
    copy.name = `${work.name} (my changes)`;
    await ensureDocBlobsLocal(copy).catch(() => false);
    try {
      usePersistenceStore.getState().adoptDocument(copy);
    } catch (error) {
      // The save stays queued, and is tried again.
      if (!toldOfNoRoom.has(copyId)) {
        toldOfNoRoom.add(copyId);
        useNotificationStore
          .getState()
          .error(`There’s no room on this device for your changes to “${work.name}”. Free some space, and DocuShark keeps them as a local document.`, { category: 'permanent' });
      }
      throw error;
    }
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
