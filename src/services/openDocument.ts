/**
 * Open a document by id — the one implementation, for every surface.
 *
 * This lived inside `useDocumentBrowserModel` as a hook-bound callback, which
 * meant only the browser could open a document. The command palette's quick-open
 * needs the same behaviour and cannot call a hook, and the obvious shortcut —
 * writing a second version there — is the defect this epic keeps finding: two
 * implementations of one action, drifting quietly (see the Tools menu and the
 * palette describing the same four commands differently).
 *
 * The behaviour is not trivial enough to duplicate safely. A relay-backed
 * document loads over the network and can fail in two distinguishable ways, and
 * "you are offline" versus "that did not work" is the difference between a user
 * who knows to use *Make available offline* and one who thinks the app is
 * broken.
 */

import { useDocumentRegistry } from '../store/documentRegistry';
import { NoRoomToOpenError, usePersistenceStore } from '../store/persistenceStore';
import { DocumentVersionError } from '../migrations/documentMigrations';
import {
  useRelayDocumentStore,
  RelayDocumentUnavailableOfflineError,
} from '../store/relayDocumentStore';
import { useNotificationStore } from '../store/notificationStore';
import { RelayError } from '../api/relayClient';
import { cancelPendingAutoSave } from '../store/autoSaveGuard';
import { isWanted, want, wantNone } from '../store/wantedDocument';

/**
 * Load `docId` into the editor. Resolves once the document is open, or after
 * the failure has been reported to the user — it never rejects, because every
 * caller so far is a UI affordance with nothing useful to do with a throw.
 * Says whether it's open: if not, a list that it was clicked in stays.
 *
 * A no-op when the document is already open, or unknown to the registry. One that
 * takes a while to load doesn't take the place of what was opened meanwhile.
 */
export async function openDocumentById(docId: string): Promise<boolean> {
  const persistence = usePersistenceStore.getState();
  if (docId === persistence.currentDocumentId) {
    wantNone();
    return true;
  }

  const entry = useDocumentRegistry.getState().entries[docId];
  if (!entry) return false;

  const { record } = entry;
  if (record.type !== 'remote' && record.type !== 'cached') {
    wantNone();
    persistence.loadDocument(docId);
    return isOpen(docId);
  }

  const wish = want(docId);
  wish.requests += 1;
  try {
    // A document whose content the workspace lost opens with this device's copy,
    // to be put back (`LostContentBanner`).
    const doc = await useRelayDocumentStore.getState().loadRelayDocument(docId, { orCopyHere: true });
    if (isWanted(wish)) {
      usePersistenceStore.getState().loadRemoteDocument(doc);
      wantNone();
    }
  } catch (error) {
    // Not while a second click's request can still open it.
    if (isWanted(wish) && wish.requests === 1) sayWhyItStaysClosed(docId, error);
  }
  wish.requests -= 1;
  return isOpen(docId);
}

const isOpen = (docId: string) => usePersistenceStore.getState().currentDocumentId === docId;

function sayWhyItStaysClosed(docId: string, error: unknown): void {
  // Refused before anything moved (no room for its copy, or newer than this
  // build): the refusal says why in its own words.
  if (error instanceof NoRoomToOpenError || error instanceof DocumentVersionError) {
    useNotificationStore.getState().error(error.message);
    return;
  }
  console.error('Failed to load relay document:', error);
  if (error instanceof RelayError && error.status === 404 && useRelayDocumentStore.getState().relayDocuments[docId]) {
    useNotificationStore
      .getState()
      .warning(
        'Couldn’t open this document. The workspace has lost its content, and this device has no copy of it. ' +
          'If it was open on another device, open it there.',
        { category: 'permanent' },
      );
    return;
  }
  // Being offline is a different problem with a different fix, and the user
  // can only act on the right one.
  const offline =
    error instanceof RelayDocumentUnavailableOfflineError ||
    (typeof navigator !== 'undefined' && navigator.onLine === false);
  useNotificationStore
    .getState()
    .warning(
      offline
        ? 'This document isn’t available offline. Open it while connected, or use “Make available offline” first, then reopen.'
        : 'Couldn’t open this document. Check your connection and try again.',
    );
}

/**
 * After a version restore (DSK-43): reload the document in place, or open the
 * restored copy (older relays). Like openDocumentById it never rejects: on a
 * failure it says why, and opens Documents.
 *
 * In place, a failed reload leaves the editor showing the document as it was
 * before the restore. Its next save would write that back over the restore, so
 * the document closes unsaved, as a deleted document does (DSK-292). The
 * workspace keeps the restored version.
 *
 * For the same reason, an edit to the open view still waiting to be saved is
 * dropped, before the restored version is fetched and again before it loads:
 * saved, it would go to the workspace over the restore. (The panel reloads in
 * place only without a live session, so those saves go over REST.)
 */
export async function openRestoredDocument(
  docId: string,
  how: { inPlace: boolean },
  openDocuments?: () => void,
): Promise<void> {
  const supersededView = () => how.inPlace && isOpen(docId);
  // Somebody can go on to another document meanwhile. One that's reloaded has to
  // be open still, and a copy has to be the last one that was asked for.
  const wish = isOpen(docId) ? null : want(docId);
  const isStillFor = () => (wish ? isWanted(wish) : isOpen(docId));
  try {
    if (supersededView()) cancelPendingAutoSave();
    const doc = await useRelayDocumentStore.getState().loadRelayDocument(docId);
    if (!isStillFor()) return;
    if (supersededView()) cancelPendingAutoSave();
    usePersistenceStore.getState().loadRemoteDocument(doc);
    if (wish) wantNone();
  } catch (error) {
    if (!isStillFor()) return;
    console.error('Failed to open restored document:', error);
    const persistence = usePersistenceStore.getState();
    const closed = how.inPlace && persistence.currentDocumentId === docId;
    if (closed) persistence.newDocument(undefined, { discardOpen: true });
    useNotificationStore.getState().error(restoredNotShown(error, how.inPlace, closed));
    openDocuments?.();
  }
}

/** Why a restored document isn't shown, in the restore's words. */
function restoredNotShown(error: unknown, inPlace: boolean, closed: boolean): string {
  const what = inPlace ? 'this document couldn’t be reloaded' : 'the new copy couldn’t be opened';
  const andClosed = closed ? ', so it was closed' : '';
  if (error instanceof NoRoomToOpenError) {
    return (
      `Restored, but ${what}: this browser’s storage has no room for it${andClosed}. ` +
      'Settings → Storage shows what uses the space.'
    );
  }
  if (error instanceof DocumentVersionError) {
    return `Restored, but ${what}: a newer version of DocuShark saved it${andClosed}. Update DocuShark to open it.`;
  }
  return inPlace
    ? `Restored, but this document couldn’t be reloaded${andClosed}. Reopen it from Documents.`
    : 'Restored, but the new copy couldn’t be opened. Find it in Documents.';
}
