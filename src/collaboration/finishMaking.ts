/**
 * Get new documents to their workspace that were left, or closed with the app,
 * before it had everything that was done in them (`store/beingMade.ts`). Their
 * sync data goes there, as their session would have sent it: how far that got
 * before makes no difference.
 */
import { IndexeddbPersistence } from 'y-indexeddb';
import { RelayError } from '../api/relayClient';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { activeWorkspaceId } from '../store/activeWorkspace';
import { beingMade, beingMadeFor, doneMaking, type Making } from '../store/beingMade';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { pendingPagesForDoc, usePendingSyncPages } from '../store/pendingSyncPages';
import { askWorkspaceFor, goOnAsPersonal, isAskedFor, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { isSyncedDocument } from '../types/DocumentRegistry';
import { tagsEqual } from '../types/DocumentTags';
import { UnifiedSyncProvider } from './UnifiedSyncProvider';
import { YjsDocument } from './YjsDocument';
import { collabIdbRoom } from './collabRoom';
import { signedInRelay } from './ensureCollabSession';
import { fill, hasNothing, isUntouched, outlineHere, outlineOf, setDetails, takeDetails, writeOver } from './handOver';
import { ensureProseSchema } from './proseSchema';

/** How long one gets in the background. It goes on with the workspace's next list of documents. */
const TIME_LIMIT_MS = 30_000;

const underWay = new Set<string>();

const isOpen = (docId: string) => usePersistenceStore.getState().currentDocumentId === docId;

/** Whether the workspace has said that it has the document. */
function isThere(docId: string): boolean {
  const record = useDocumentRegistry.getState().getRecord(docId);
  return record !== undefined && isSyncedDocument(record);
}

/** The workspace has everything that was done in a new document. The copies of it here are the blank one's until now. */
export function isAllThere(docId: string, { workspaceId }: Making): void {
  doneMaking(docId);
  const copy = loadDocumentFromStorage(docId);
  if (!copy) return;
  useRelayDocumentStore.setState(({ documentCache }) => ({ documentCache: { ...documentCache, [docId]: copy } }));
  useDocumentRegistry.getState().setDocumentContent(docId, copy);
  const relayId = useConnectionStore.getState().host?.address ?? 'unknown';
  void RelayDocumentCache.put(copy, relayId, workspaceId).catch((error) => console.warn('[finishMaking] no offline copy:', error));
}

/** Go on with all those of the workspace that's signed in to, one by one. It has just listed its documents. */
export async function finishMakingAll(): Promise<void> {
  for (const docId of beingMadeFor(activeWorkspaceId())) await finishMaking(docId);
}

/** Go on with a new document, unless it's open: then its session does. */
export async function finishMaking(docId: string): Promise<void> {
  const signedIn = signedInRelay();
  if (!signedIn || beingMade(docId)?.workspaceId !== activeWorkspaceId() || underWay.has(docId)) return;
  if (!isThere(docId) && isAskedFor(docId)) return; // its answer comes here again
  underWay.add(docId);
  try {
    // It has been deleted since, or made a personal one.
    if (!loadDocumentFromStorage(docId)?.isRelayDocument) return doneMaking(docId);
    if (!isThere(docId) && !(await askAgain(docId))) return;
    if (!isOpen(docId)) await send(docId, signedIn);
  } catch (error) {
    console.warn(`[finishMaking] ${docId} waits:`, error);
  } finally {
    underWay.delete(docId);
  }
}

/** The app was closed before the workspace heard of it. Whether it has the document now. */
async function askAgain(docId: string): Promise<boolean> {
  const { blank, workspaceId } = beingMade(docId)!;
  try {
    await askWorkspaceFor(blank, workspaceId);
    return true;
  } catch (error) {
    if (!(error instanceof RelayError) || !isRefusal(error.status)) throw error;
    const name = loadDocumentFromStorage(docId)?.name ?? blank.name;
    await goOnAsPersonal(docId, workspaceId);
    useNotificationStore
      .getState()
      .warning(`Couldn't create “${name}” in your workspace (${error.message}). It's a local document instead; you can move it to your workspace later.`);
    return false;
  }
}

/** Not for now, but for good, or until there's room. */
const isRefusal = (status: number) => status === 507 || (status >= 400 && status < 500 && ![401, 408, 429].includes(status));

/** Sync it with the workspace once, beside the session of whatever is open. */
async function send(docId: string, { serverUrl, token }: NonNullable<ReturnType<typeof signedInRelay>>): Promise<void> {
  const yjsDoc = new YjsDocument();
  const kept = typeof indexedDB === 'undefined' ? null : new IndexeddbPersistence(collabIdbRoom(serverUrl, docId), yjsDoc.getDoc());
  let answer: (isSynced: boolean) => void = () => {};
  const provider = new UnifiedSyncProvider(yjsDoc.getDoc(), {
    url: serverUrl,
    documentId: docId,
    token,
    isInBackground: true,
    autoReconnect: false,
    onSynced: () => answer(true),
    onError: () => answer(false),
    onStatusChange: (status) => (status === 'error' || status === 'disconnected') && answer(false),
  });
  let stopWaiting = () => {};
  const isInterrupted = new Promise<false>((resolve) => {
    const limit = setTimeout(() => resolve(false), TIME_LIMIT_MS);
    // Its session goes on with it, from the same sync data.
    const unsubscribe = usePersistenceStore.subscribe(() => isOpen(docId) && resolve(false));
    stopWaiting = () => {
      clearTimeout(limit);
      unsubscribe();
    };
  });
  const isSyncedAfter = (ask: () => void) => {
    const isSynced = new Promise<boolean>((resolve) => (answer = resolve));
    ask();
    return Promise.race([isSynced, isInterrupted]);
  };
  try {
    if (!(await Promise.race([kept ? kept.whenSynced : true, isInterrupted]))) return;
    const isEmpty = isUntouched(yjsDoc);
    if (isEmpty) await ensureProseSchema();
    const [making, stored] = [beingMade(docId), loadDocumentFromStorage(docId)];
    if (!making || !stored) return;
    const { blank } = making;
    if (!isEmpty) takeDetails(yjsDoc, stored, blank);
    else if (kept) fill(yjsDoc, stored, blank);
    const ours = isEmpty ? outlineHere(stored) : outlineOf(yjsDoc);
    if (!(await isSyncedAfter(() => provider.connect()))) return;
    // A device that has no databases doesn't know whether it got there before.
    if (!kept && hasNothing(yjsDoc)) fill(yjsDoc, stored, blank);
    writeOver(yjsDoc, ours, outlineHere(blank));
    const now = loadDocumentFromStorage(docId);
    if (!now) return; // it was deleted meanwhile
    if (now.name !== stored.name || !tagsEqual(now.tags, stored.tags)) setDetails(yjsDoc, now, blank); // changed in the list
    if (!(await isSyncedAfter(() => provider.requestSync()))) return;
    isAllThere(docId, making);
    // So its pages aren't new to the workspace when it's opened next.
    pendingPagesForDoc(docId).filter((id) => ours.canvas.pages[id] ?? ours.prose.pages[id]).forEach(usePendingSyncPages.getState().clearPending);
    void useRelayDocumentStore.getState().uploadCollabBlobs(now).catch((error) => console.warn(`[finishMaking] files of ${docId}:`, error));
  } finally {
    stopWaiting();
    provider.destroy();
    await kept?.destroy();
    yjsDoc.destroy();
  }
}
