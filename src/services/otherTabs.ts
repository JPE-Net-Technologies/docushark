/**
 * DocuShark open in more than one tab: the open document, and what's stored.
 *
 * The lists look after themselves (`sharedBetweenTabs.ts`).
 */

import { useDocumentRegistry } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { isDocumentContentEmpty, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useRichTextStore } from '../store/richTextStore';
import { useSessionStore } from '../store/sessionStore';
import { onOtherTabWrote } from '../store/sharedBetweenTabs';
import { isShownNowhereElse, noteStoredElsewhere, versionBefore } from '../store/shownVersion';
import { DOCUMENT_VERSION, getDocumentMetadata, STORAGE_KEYS, type DocumentMetadata } from '../types/Document';

/**
 * Show what another tab saves of the document that's open here, as it saves it,
 * or once this tab is in view again. With changes of its own a tab stays as it
 * is: its next save keeps both versions (`saveDocument`). A workspace's document
 * needs none of this, its tabs merge. Returns how to stop.
 */
export function followOpenDocument(): () => void {
  let isBehind = false;

  /** What another tab stored can lack some of what's shown here, which is then kept too. False when there's no room for both. */
  const keepsBoth = (): boolean => {
    try {
      const { currentDocumentId, saveDocument } = usePersistenceStore.getState();
      if (isShownNowhereElse(currentDocumentId)) saveDocument();
      return true;
    } catch (error) {
      console.error('[documents] no room to keep both versions of the open document:', error);
      return false;
    }
  };

  const catchUp = (): void => {
    if (!isBehind || document.visibilityState === 'hidden') return;
    const { isInteracting, editingTextId } = useSessionStore.getState();
    // Its text can have changes that a save outside the autosave has cleared the first mark of.
    if (usePersistenceStore.getState().isDirty || useRichTextStore.getState().isDirty || isInteracting || editingTextId !== null) return;
    isBehind = false;
    if (!keepsBoth()) return;
    const { currentDocumentId: id, loadDocument } = usePersistenceStore.getState();
    const stored = id ? loadDocumentFromStorage(id) : null;
    if (!stored || stored.isRelayDocument || !versionBefore(stored)) return;
    // Saved by a newer DocuShark. Asked to, this one says that it can't open it.
    if (stored.version > DOCUMENT_VERSION) return;
    loadDocument(stored.id, { stay: true });
  };
  const keyOfOpen = () => `${STORAGE_KEYS.DOCUMENT_PREFIX}${usePersistenceStore.getState().currentDocumentId}`;
  const look = (text: string | null): void => {
    noteStoredElsewhere(text);
    isBehind = true;
    // Out of view too: this tab may be closed before anyone looks at it again.
    if (keepsBoth()) catchUp();
  };
  const lookAgain = () => look(localStorage.getItem(keyOfOpen()));
  const onVisibilityChange = (): void => {
    // There may be room by now.
    isBehind ||= isShownNowhereElse(usePersistenceStore.getState().currentDocumentId);
    catchUp();
  };

  const stop = onOtherTabWrote((key, text) => {
    if (key === keyOfOpen()) look(text);
  });
  const stopWatching = usePersistenceStore.subscribe(({ currentDocumentId, isDirty }, before) => {
    // What was marked as changed had no change to keep, such as another page being open.
    if (before.isDirty && !isDirty) queueMicrotask(catchUp);
    // One that another tab deleted was listed here for as long as it was open.
    const left = before.currentDocumentId;
    if (left && left !== currentDocumentId) queueMicrotask(() => unlistIfGone(left));
  });
  // Once a shape isn't being dragged any more, or written in.
  const stopWaiting = useSessionStore.subscribe(() => isBehind && queueMicrotask(catchUp));
  document.addEventListener('visibilitychange', onVisibilityChange);
  // A page that comes back from the browser's cache wasn't told meanwhile.
  window.addEventListener('pageshow', lookAgain);
  return () => {
    stop();
    stopWatching();
    stopWaiting();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pageshow', lookAgain);
  };
}

/** Put personal documents into the lists, and take others out. */
function relist(found: DocumentMetadata[], gone: string[]): void {
  const documents = { ...usePersistenceStore.getState().documents };
  for (const metadata of found) documents[metadata.id] = metadata;
  for (const id of gone) delete documents[id];
  try {
    usePersistenceStore.setState({ documents });
  } catch (error) {
    // It's right until DocuShark closes, and again at the next start.
    console.error('[documents] no room to store the list:', error);
  }
  const registry = useDocumentRegistry.getState();
  found.forEach((metadata) => registry.registerLocal(metadata));
  gone.filter((id) => registry.isLocalDocument(id)).forEach((id) => registry.removeDocument(id));
}

function unlistIfGone(id: string): void {
  const { currentDocumentId, documents } = usePersistenceStore.getState();
  if (id === currentDocumentId || !documents[id] || documents[id].isRelayDocument) return;
  if (localStorage.getItem(`${STORAGE_KEYS.DOCUMENT_PREFIX}${id}`) === null) relist([], [id]);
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
  const personal = [
    ...Object.values(usePersistenceStore.getState().documents).filter(({ isRelayDocument }) => !isRelayDocument),
    ...useDocumentRegistry.getState().getLocalDocuments(),
  ];
  const gone = personal.map(({ id }) => id).filter((id) => !stored.includes(id));
  if (found.length > 0 || gone.length > 0) relist(found, gone);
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
