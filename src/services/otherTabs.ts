/**
 * DocuShark open in more than one tab: the open document, and what's stored.
 *
 * The lists look after themselves (`sharedBetweenTabs.ts`).
 */

import { useDocumentRegistry } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { isDocumentContentEmpty, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useSessionStore } from '../store/sessionStore';
import { onOtherTabWrote } from '../store/sharedBetweenTabs';
import { wasSavedElsewhere } from '../store/shownVersion';
import { DOCUMENT_VERSION, getDocumentMetadata, STORAGE_KEYS, type DocumentMetadata } from '../types/Document';

/**
 * Show what another tab saves of the document that's open here, as it saves it,
 * or once this tab is in view again. With changes of its own a tab stays as it
 * is: its next save keeps both versions (`saveDocument`). A workspace's document
 * needs none of this, its tabs merge. Returns how to stop.
 */
export function followOpenDocument(): () => void {
  let isBehind = false;

  const catchUp = (): void => {
    if (!isBehind || document.visibilityState === 'hidden') return;
    const { currentDocumentId: id, isDirty, loadDocument } = usePersistenceStore.getState();
    const { isInteracting, editingTextId } = useSessionStore.getState();
    if (isDirty || isInteracting || editingTextId !== null) return;
    isBehind = false;
    const stored = id ? loadDocumentFromStorage(id) : null;
    if (!stored || stored.isRelayDocument || !wasSavedElsewhere(stored)) return;
    // Saved by a newer DocuShark. Asked to, this one says that it can't open it.
    if (stored.version > DOCUMENT_VERSION) return;
    loadDocument(stored.id, { stay: true });
  };
  const look = (): void => {
    isBehind = true;
    catchUp();
  };

  const stop = onOtherTabWrote((key) => {
    if (key === `${STORAGE_KEYS.DOCUMENT_PREFIX}${usePersistenceStore.getState().currentDocumentId}`) look();
  });
  document.addEventListener('visibilitychange', catchUp);
  // A page that comes back from the browser's cache wasn't told meanwhile.
  window.addEventListener('pageshow', look);
  return () => {
    stop();
    document.removeEventListener('visibilitychange', catchUp);
    window.removeEventListener('pageshow', look);
  };
}

function storedIds(): string[] {
  const { DOCUMENT_PREFIX: prefix } = STORAGE_KEYS;
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? '')
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
}

/** The personal documents that are stored and in no list, but for the empty ones. */
function unlistedDocuments(stored: string[]): DocumentMetadata[] {
  const { documents } = usePersistenceStore.getState();
  const { getRecord } = useDocumentRegistry.getState();
  const found: DocumentMetadata[] = [];
  for (const id of stored) {
    // A workspace's document is for the workspace to list, whatever its copy says.
    if (documents[id] || !['local', undefined].includes(getRecord(id)?.type)) continue;
    try {
      const doc = loadDocumentFromStorage(id);
      if (doc?.id === id && !doc.isRelayDocument && !isDocumentContentEmpty(doc)) found.push(getDocumentMetadata(doc));
    } catch (error) {
      console.warn(`[documents] ${id} is stored, and can't be read:`, error);
    }
  }
  return found;
}

/**
 * At a start, list the personal documents that are stored and not listed, and
 * take out those that are listed and not stored.
 *
 * Every tab used to write the list as it knew it, so a document made in another
 * one dropped out of it: still stored, and shown nowhere. And a list that finds
 * no room in a full storage is still left out.
 */
export function listStoredDocuments(): void {
  const stored = storedIds();
  const found = unlistedDocuments(stored);
  const { documents } = usePersistenceStore.getState();
  const registry = useDocumentRegistry.getState();
  const isStored = new Set(stored);
  const gone = [
    ...Object.values(documents).filter(({ id, isRelayDocument }) => !isRelayDocument && !isStored.has(id) && registry.getRecord(id)?.type !== 'cached'),
    ...registry.getLocalDocuments().filter(({ id }) => !isStored.has(id)),
  ].map(({ id }) => id);
  if (found.length === 0 && gone.length === 0) return;

  const next = { ...documents, ...Object.fromEntries(found.map((metadata) => [metadata.id, metadata])) };
  for (const id of gone) delete next[id];
  try {
    usePersistenceStore.setState({ documents: next });
  } catch (error) {
    // Listed until DocuShark closes, and again at the next start.
    console.error('[documents] no room to store the list:', error);
  }
  found.forEach((metadata) => registry.registerLocal(metadata));
  gone.forEach((id) => {
    if (registry.isLocalDocument(id)) registry.removeDocument(id);
  });
  if (found.length === 0) return;
  useNotificationStore.getState().notify({
    message:
      found.length === 1
        ? `“${found[0]!.name}” was missing from your documents. It’s listed again.`
        : `${found.length} documents were missing from your documents. They’re listed again.`,
    severity: 'info',
    category: 'permanent',
    duration: 0,
    actionLabel: 'Open Documents',
    onAction: () => window.dispatchEvent(new CustomEvent('docushark:open-documents')),
  });
}
