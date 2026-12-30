/**
 * Persistence store for document saving/loading with localStorage.
 *
 * Manages document persistence, auto-save, and document index.
 * Each document is stored separately to avoid localStorage size limits.
 */

import { create } from 'zustand';
import { recordableName } from '../utils/recordableName';
import { persist } from 'zustand/middleware';
import { nanoid } from 'nanoid';
import {
  DiagramDocument,
  DocumentMetadata,
  STORAGE_KEYS,
  copyIsFrom,
  getDocumentMetadata,
} from '../types/Document';
import { validateDocumentJSON } from '../types/DocumentValidation';
import { normalizeTags, tagsEqual } from '../types/DocumentTags';
import { createEmptyRichTextContent, isRichTextEmpty } from '../types/RichText';
import { migrateDocument, DocumentVersionError } from '../migrations/documentMigrations';
import { usePageStore, PageStoreSnapshot } from './pageStore';
import { useNotificationStore } from './notificationStore';
import type { Page } from '../types/Document';
import { useRichTextStore } from './richTextStore';
import { useRichTextPagesStore } from './richTextPagesStore';
import { runPreSaveFlushes } from './preSaveFlush';
import { usePendingSyncPages } from './pendingSyncPages';
import { forgetKeptFiles, setItemMakingRoom, type MadeRoom } from './storageRoom';
import { REFUSED_SAVES_KEY, forgetRefusedSave, withRefusedSave } from './refusedSaves';
import { useReferenceStore } from './referenceStore';
import { useFieldStore } from './fieldStore';
import { settingsForSave, useDocumentSettingsStore } from './documentSettingsStore';
import { useUserStore } from './userStore';
import { isRelayAuthenticated, relaySessionUsable, useConnectionStore } from './connectionStore';
import {
  useRelayDocumentStore,
  getDocProvider,
  getEffectivePermission,
  hasRelayDocumentProvider,
  deletionSettledAfter,
  saveStamp,
} from './relayDocumentStore';
import { stampCollectionMembership } from './collectionMembership';
import { useCollectionStore } from './collectionStore';
import { collectionOfDocument } from './workspaceCollections';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { activeWorkspaceId } from './activeWorkspace';
import { doneMaking, goOnAs, isBeingMade } from './beingMade';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { useSessionStore } from './sessionStore';
import { useHistoryStore } from './historyStore';
import { activeDocReadOnlyReason, isActiveDocReadOnly, isNotLive, useDocumentRegistry } from './documentRegistry';
import type { NotLiveReason } from './notLive';
import { isMovingToTrash } from './movingToTrash';
import { wantNone } from './wantedDocument';
import { whereMoving, type Moving } from './transferStore';
import { belongsToAnotherWorkspace, documentWorkspaceId } from './documentWorkspace';
import { useTrashStore } from './trashStore';
import type { MoveToTrashOptions } from '../storage/TrashStorage';
import { isRemoteDocument, isCachedDocument, isSyncedDocument } from '../types/DocumentRegistry';
import { isCollabContentDoc, isInStep, waitsToBeJoined, ensureCollabSessionForDoc, purgeLocalDocRoom, startSessionOfNew, useCollaborationStore } from '../collaboration';
import { finishMaking } from '../collaboration/finishMaking';
import { isBlank, takeText } from '../collaboration/handOver';
import { registerOpenDocumentIdSource } from '../collaboration/openDocumentSource';
import { useWhiteboardStore } from './whiteboardStore';
import { mayBeElsewhere, sawCopy } from './notesElsewhere';
import { deletionsToStore, mergeNotes, type WhiteboardState } from '../types/Whiteboard';
import { sharedBetweenTabs } from './sharedBetweenTabs';
import { hasSameContent, isShownNowhereElse, LOOKED_FIRST, noteChangedFrom, noteStored, showsStored, versionBefore } from './shownVersion';
import { blobStorage } from '../storage/BlobStorage';
import { collectBlobReferences, deriveBlobReferences } from '../storage/AssetBundler';
import {
  withAutoSaveSuppressed,
  flushAutoSaveNow,
  runAfterDocumentReload,
  runBeforeDocumentSwitch,
  cancelPendingAutoSave,
} from './autoSaveGuard';
import { RelayError, VersionConflictError } from '../api/relayClient';
import { resetFileThumbnailCaches } from '../shapes/FileShape';

/**
 * Auto-save debounce time in milliseconds.
 */
export const AUTO_SAVE_DEBOUNCE = 2000;

/**
 * Resolve the relay a document belongs to (its *home* relay), independent of
 * whichever relay is currently connected. Origin is tracked on the document
 * record (`RemoteDocument`/`CachedDocument.relayId`) and, durably, on the
 * persistent cache entry. We consult both because the registry is in-memory
 * and empty on a cold boot — the persistent cache is the only origin source
 * for an offline edit made before any connection this boot (the JP-106 case).
 *
 * Returns `undefined` when the doc has no known origin yet — a brand-new doc
 * not registered or cached, which is being created on the connected relay.
 */
function resolveHomeRelayId(docId: string): string | undefined {
  const record = useDocumentRegistry.getState().getRecord(docId);
  if (record && (isRemoteDocument(record) || isCachedDocument(record))) {
    return record.relayId;
  }
  return RelayDocumentCache.getMeta(activeWorkspaceId(), docId)?.relayId ?? undefined;
}

/**
 * A workspace's document with the collection it's in (JP-159), for a save of the
 * whole of it: the relay goes by what the document says, and takes one that
 * names no collection out of the one it's in.
 */
function withItsCollection(doc: DiagramDocument): DiagramDocument {
  const listed = useRelayDocumentStore.getState().relayDocuments[doc.id];
  return stampCollectionMembership(doc, collectionOfDocument(doc.id, listed));
}

/**
 * Push a relay document to *its own* relay, or — when that relay isn't the
 * one we're connected to, or we can't reach it — durably cache it and queue
 * the save under the document's home relay for replay when we next connect
 * there, instead of dropping the edit or writing it to the wrong relay.
 *
 * (JP-106: offline edits to relay docs were being lost because the live
 * `isRelayAuthenticated()` gate is false while offline, so the save was never
 * attempted and never queued. JP-117: saves ignored the doc's origin and went
 * to whichever relay was connected — a cross-relay data-integrity/leak risk.)
 *
 * Gating: any `isRelayDocument` — such a doc always has a relay home, so its
 * edits must be durable even when made offline *before any connection this
 * boot* (the in-memory `relayDocumentStore.authenticated` flag is not
 * persisted, so it is `false` on a cold boot until auth completes; gating on
 * it dropped exactly these edits).
 *
 * Routing: the cache+queue are always tagged with the doc's home relay (its
 * own `relayId`, falling back to the connected relay only for a brand-new doc
 * with no origin yet). We push immediately only when the doc's home *is* the
 * connected relay; if its home is a different relay we never push — we queue
 * under home so it replays on the next connection there. When offline, or on a
 * connectivity failure, we cache+queue directly. Genuine errors (auth, version
 * conflict) are logged, not queued.
 */
function pushRelaySaveOrQueue(doc: DiagramDocument, context: string): void {
  if (!doc.isRelayDocument) return;
  // On its way there, the move sends it. Queued as well, it would go later though it wasn't moved.
  if (whereMoving(doc.id) === 'moving-to-workspace') return;
  // JP-127 (data safety): pin the reconciled blob reference set onto the doc up
  // front so the cached + offline-queued snapshot — and any reconnect replay of
  // it — can never persist a ref-less version. A replayed save that dropped a
  // ref made the relay release the ACL and GC the bytes (orphaned the asset).
  // saveToHost recomputes the same set; this guarantees the *queued* copy matches.
  doc = { ...doc, blobReferences: collectBlobReferences(doc) };

  // Before every branch below, so that the queued + offline-replay copies have it too.
  doc = withItsCollection(doc);
  const relayStore = useRelayDocumentStore.getState();

  // JP-234 diagnostics (temporary): trace the blob-upload trigger on the relay
  // save path. If you don't see this line on a collab edit, the autosave isn't
  // reaching here (or a stale service-worker build is running).
  console.log(
    '[JP-234] pushRelaySaveOrQueue:',
    context,
    'doc=', doc.id,
    'collab=', isCollabContentDoc(doc.id),
    'blobRefs=', doc.blobReferences?.length ?? 0,
  );

  const home = resolveHomeRelayId(doc.id);
  const connected = useConnectionStore.getState().host?.address;
  // A brand-new doc with no origin yet is being created on the connected relay.
  const homeRelayId = home ?? connected ?? 'unknown';
  const workspaceId = documentWorkspaceId(doc.id) ?? activeWorkspaceId();

  // JP-108 (relay sole writer): a doc in an active collab session is relay-owned
  // content — the CRDT sync + the relay's own persistence (JP-36 JSON + JP-108
  // binary) carry it. The client must NOT REST push or queue it: a queued LWW
  // snapshot would replay over the relay's merged state (clobber), and any REST
  // save bumps serverVersion, which strands the relay's binary Y.Doc sidecar
  // (→ prose + CRDT identity lost on the next hydrate). Keep only the local
  // cache so the doc still opens offline.
  if (isCollabContentDoc(doc.id)) {
    // Not of a new document that the workspace is still being asked to make. If
    // that comes to nothing, its offline copy would look like one of a document
    // that has been deleted there.
    if (!isBeingMade(doc.id)) {
      void RelayDocumentCache.put(doc, homeRelayId, workspaceId).catch((e) =>
        console.error('[persistenceStore] Failed to cache collab edit:', e),
      );
    }
    // JP-234: the REST `saveToHost` is suppressed above for collab docs (the
    // relay is the sole writer), but that path is also the only blob byte
    // uploader (JP-118) — so a file added mid-collab would sync its FileShape
    // via CRDT while its bytes never reach the relay (→ 404 on a fresh fetch).
    // Push just the bytes here: content-addressed + immutable, so no doc save /
    // serverVersion bump / CRDT clobber. Best-effort; debounced by autosave and
    // deduped server-side.
    //
    // JP-237: gate on connection — offline, the every-2s autosave would otherwise
    // retry-storm HEAD/PUTs the relay can't receive, and the failing existence
    // HEAD makes BlobSyncService conservatively re-queue blobs that already exist
    // server-side. The local cache `put` above keeps the bytes durable; on
    // reconnect, `uploadCollabBlobs` re-runs for the active doc (collaborationStore
    // onAuthenticated) so anything added offline still reaches the relay.
    //
    // Nor for a document the relay refused: until it's in the workspace again,
    // nothing there is about it (`refusedDocument.ts`).
    if (!isRelayAuthenticated() || useCollaborationStore.getState().joinRefusal !== null) {
      return;
    }
    console.log('[JP-234] collab branch: triggering uploadCollabBlobs for', doc.id);
    void relayStore
      .uploadCollabBlobs(doc)
      .then((result) => {
        if (result && result.failed > 0) {
          const detail = Array.from(result.errors.values())[0] ?? 'unknown error';
          console.warn(
            `[persistenceStore] collab blob upload: ${result.failed} of ${result.total} ` +
              `asset(s) for ${doc.id} failed: ${detail}`,
          );
        }
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        if (/quota exceeded/i.test(message)) {
          useNotificationStore.getState().error(
            'A file you added is out of storage room and was not uploaded — it’s kept ' +
              'locally and will upload once you free up space. Move a document to your ' +
              'personal space or delete files to free room.',
            { category: 'permanent' },
          );
        } else {
          console.warn('[persistenceStore] collab blob upload failed:', message);
        }
      });
    return;
  }

  // What's done in a new document gets there as sync data (`beingMade.ts`). Sent
  // whole as well, everything would be in it twice.
  if (isBeingMade(doc.id)) return;

  // JP-335: pages created offline in a shared doc (pending-sync) must reach the
  // relay over CRDT only — their HTML is blanked in any REST-bound body by
  // `serializeDocForRest`, applied inside the seams themselves (the wire call
  // in `relayDocumentStore.saveToHost` and `SyncStateManager.queueSave`,
  // JP-423) — so this path hands over the FULL doc. The local cache put also
  // keeps the FULL body so the doc still opens offline with its content; the
  // relay's own flatten writes the real HTML from its fragment once the CRDT
  // handoff completes.
  const queueForReplay = (reason: string): void => {
    void RelayDocumentCache.put(doc, homeRelayId, workspaceId).catch((e) =>
      console.error('[persistenceStore] Failed to cache relay edit:', e),
    );
    getSyncStateManager().queueSave(doc, homeRelayId);
    console.warn(
      `[persistenceStore] ${reason} — cached + queued relay save under ${homeRelayId} for replay (${context})`,
    );
  };

  // We're connected to a relay that isn't this doc's home: never push it to
  // the connected relay. Queue under its home relay instead. (When there's no
  // connected relay at all, this falls through to the offline branch below.)
  if (connected !== undefined && home !== undefined && home !== connected) {
    queueForReplay('Doc belongs to another relay');
    return;
  }

  if (!isRelayAuthenticated()) {
    // Offline: don't attempt a push the relay can't receive.
    queueForReplay('Offline');
    return;
  }

  const sentAt = saveStamp();
  relayStore.saveToHost(doc).then(
    // Taken: the copy holds nothing refused, unless a newer save was (DSK-315).
    () => forgetRefusedSave(doc.id, doc.modifiedAt),
    (err) => {
      // This device settled the document's deletion after the save was sent:
      // Trash took its latest work, or the user deleted it for good (DSK-315).
      // Whatever the answer, queued, its replay would only bring the document
      // back into Trash.
      if (deletionSettledAfter(doc.id, sentAt)) return;
      const message = err instanceof Error ? err.message : String(err);
      const status = (err as { status?: unknown }).status;
      const terminal =
        err instanceof VersionConflictError ||
        status === 507 ||
        /quota exceeded/i.test(message) ||
        status === 413 ||
        /DOC_TOO_LARGE/.test(message) ||
        status === 403;

      // Terminal failures (JP-127): a blind replay can't fix these, so don't
      // queue — but never *silently* drop the edit. Surface it and keep the local
      // copy (reattach's newer-local guard stops a later clobber). The copy is
      // all there is of the edit, so it's marked to stay whatever room a write
      // needs (DSK-315).
      if (terminal) keepRefusedCopy(doc);
      if (err instanceof VersionConflictError) {
        useNotificationStore
          .getState()
          .warning(
            'This document changed on the relay while you were away — your local ' +
              'edits were not pushed to avoid overwriting them. Reopen the document to merge.',
          );
        return;
      }
      // The relay maps an over-quota upload to 507; its body carries the
      // "storage quota exceeded" wording, which rides through the blob-upload
      // error wrapper in `saveToHost` (the thrown Error has no `status`).
      if (status === 507 || /quota exceeded/i.test(message)) {
        useNotificationStore.getState().error(
          'Save failed: the workspace is out of storage. Move a document to your ' +
            'personal space or delete files to free room — your local copy is kept ' +
            'and was not lost.',
          { category: 'permanent' },
        );
        return;
      }
      // JP-443: the relay refuses a document over the per-document size ceiling
      // with 413 (`DOC_TOO_LARGE`). Retrying can't help until content shrinks.
      if (status === 413 || /DOC_TOO_LARGE/.test(message)) {
        useNotificationStore.getState().error(
          'Save failed: this document is over the synced-document size limit. ' +
            'Split content into another document or attach large data as files — ' +
            'your local copy is kept and was not lost.',
          { category: 'permanent' },
        );
        return;
      }
      if (status === 403) {
        useNotificationStore.getState().error(
          'Save failed: you don’t have permission to edit this document. Your local copy is kept.',
          { category: 'permanent' },
        );
        return;
      }

      // Everything else is transient — network/timeout/abort, 5xx, 429, 401
      // (replays after token refresh), and a stalled or failed blob upload. Cache
      // + queue under the doc's home relay so the reconnect replay (which carries
      // the pinned blob refs) re-saves the edit instead of dropping it. This is
      // the path JP-127's ref-pinning was meant to protect: previously only a
      // literal "Not connected to host" reached it, so any other failure silently
      // lost the edit and a later reattach rolled the doc back.
      queueForReplay(
        message.includes('Not connected to host')
          ? 'Not connected'
          : `Transient save failure (${context})`,
      );
    },
  );
}

/**
 * Persistence state.
 */
export interface PersistenceState {
  /** ID of the currently open document (null if untitled) */
  currentDocumentId: string | null;
  /** Name of the current document */
  currentDocumentName: string;
  /** Index of all saved documents (metadata only) */
  documents: Record<string, DocumentMetadata>;
  /** Whether the current document has unsaved changes */
  isDirty: boolean;
  /** Timestamp of last save (null if never saved) */
  lastSavedAt: number | null;
  /** Whether auto-save is enabled */
  autoSaveEnabled: boolean;
  /**
   * True when the last-opened document was a relay doc that could not be
   * loaded because the collab connection wasn't available at startup.
   * UI uses this to show a "Reconnecting…" indicator and the collab
   * provider uses it to auto-reattach once authentication succeeds.
   */
  isAwaitingRelayLoad?: boolean;
  /**
   * True only when a relay doc was parked at startup *without* its content
   * hydrated into the page store (the doc wasn't cached locally). While
   * this is set, `saveDocument` must not run — serializing the blank/stale
   * page store would overwrite the relay doc or mint an orphan id (JP-106
   * defect D). Distinct from `isAwaitingRelayLoad`, which is also true in the
   * hydrated-from-cache reboot path where saving is perfectly safe. Cleared
   * once real content loads (`loadRemoteDocument` / `loadDocument`).
   */
  relayDocContentPending?: boolean;
}

/**
 * Persistence actions.
 */
/** How `newDocument` leaves the open document. */
export interface NewDocumentOptions {
  /**
   * The open document was just deleted: don't save it on the way out, or it
   * comes back under its own id (DSK-292).
   */
  discardOpen?: boolean;
}

export interface PersistenceActions {
  /** Create a new empty document */
  newDocument: (name?: string, options?: NewDocumentOptions) => void;
  /** Save the current document */
  saveDocument: () => void;
  /** Save the current document with a new name */
  saveDocumentAs: (name: string) => void;
  /** Load a document by ID. `stay`: at the pages that are open now, for another version of the same document. */
  loadDocument: (id: string, options?: { stay?: boolean }) => boolean;
  /** Delete a document by ID (soft delete → moves it to the Trash). */
  /** Move a document to the Trash. False when the Trash had no room to keep it: nothing was deleted. */
  deleteDocument: (id: string, options?: Pick<MoveToTrashOptions, 'behind'>) => boolean;
  /** Permanently delete a document, bypassing the Trash and releasing blobs. */
  permanentlyDeleteDocument: (id: string) => void;
  /**
   * Adopt an existing document object into local storage as a personal
   * document — used by the Trash to restore a trashed/stranded doc (JP-291).
   * Strips relay-only fields so the restored copy is local-only.
   */
  adoptDocument: (doc: DiagramDocument) => void;
  /**
   * Demote the currently-open relay document to a local-only document in place
   * (JP-175). Used when the relay deletes the doc out from under an open editor:
   * the user keeps their work and keeps editing — saves now go local. Network-
   * free (no relay delete; the relay already removed it). No-op if there's no
   * open doc or it isn't a relay document.
   */
  demoteCurrentDocumentToLocal: () => void;
  /**
   * Keep the copy here of a document that the workspace didn't take as a personal
   * one, under an id of its own. The workspace may have the document all the same:
   * its answer can get lost, and a later save can still be on its way. Under one
   * id, opening that one would put it in this one's place.
   */
  keepAsPersonal: (docId: string) => void;
  /**
   * Give a personal document whose id the workspace has too one of its own, for the
   * same reason. It stays as it is, where it is, and open if it was. False when
   * there's no such document here.
   */
  goOnUnderAnotherId: (docId: string) => boolean;
  /** Rename the current document */
  renameDocument: (name: string) => void;
  /** Export current document as JSON string */
  exportJSON: () => string;
  /** Import document from JSON string */
  importJSON: (json: string) => boolean;
  /** Mark the document as dirty (has unsaved changes) */
  markDirty: () => void;
  /** Set auto-save enabled/disabled */
  setAutoSave: (enabled: boolean) => void;
  /** Get all document metadata sorted by modified date */
  getDocumentList: () => DocumentMetadata[];
  /** Check if a document exists */
  documentExists: (id: string) => boolean;
  /** Transfer a personal document to relay documents */
  transferToRelay: (docId: string) => boolean;
  /** Transfer a relay document to personal documents */
  transferToPersonal: (docId: string) => boolean;
  /** Create a new relay document with the given name, awaiting the relay push */
  createRelayDocumentAs: (name: string) => Promise<{ ok: true; docId: string } | { ok: false; error: string }>;
  /**
   * New, in the workspace (DSK-195): a fresh, empty document created on the
   * relay and opened with its own collab session, in one step. Without a
   * workspace connection, or when the relay refuses, the user still has the
   * new document, as a local one, and the result says why.
   */
  newWorkspaceDocument: () => Promise<{ ok: true; docId: string } | { ok: false; error: string }>;
  /** Rename any document by id (handles active/non-active, local/relay) */
  renameDocumentById: (docId: string, newName: string) => Promise<DetailsResult>;
  /** Set a document's tags by id (handles active/non-active, local/relay; JP-388) */
  setDocumentTags: (docId: string, tags: string[]) => Promise<DetailsResult>;
  /**
   * Load a remote document (from host) directly into the editor. Throws, before
   * anything moves: `DocumentVersionError` for a document newer than this
   * build, `NoRoomToOpenError` when this browser's storage has no room for its
   * copy (DSK-315).
   */
  loadRemoteDocument: (doc: DiagramDocument) => void;
  /**
   * Load an EXTERNAL document (JP-464 guest view) into the editor: hydrate
   * the live stores and register the read-only `external` record — and
   * nothing else. Deliberately no localStorage write, no CURRENT_DOCUMENT
   * pointer, no collab session: a guest snapshot is render state, not
   * library membership, and must leave no trace on the visitor's machine
   * beyond the tab. Throws `DocumentVersionError` upward — the guest shell
   * owns the "newer than this build" message.
   */
  loadExternalDocument: (doc: DiagramDocument, record: import('../types/DocumentRegistry').ExternalDocument) => void;
  /** Reset to initial state */
  reset: () => void;
}

/**
 * Initial persistence state.
 */
const initialState: PersistenceState = {
  currentDocumentId: null,
  currentDocumentName: 'Untitled Document',
  documents: {},
  isDirty: false,
  lastSavedAt: null,
  autoSaveEnabled: true,
};

/**
 * A workspace document wasn't opened: this browser's storage has no room for
 * its copy, which other paths read as the document's current content
 * (DSK-315). `loadRemoteDocument` throws it before anything moves, so the open
 * document stays as it was, and each caller words it for its own action.
 */
export class NoRoomToOpenError extends Error {
  readonly documentName: string;

  constructor(documentName: string) {
    super(
      `No room in this browser’s storage for a copy of “${documentName}”, so it wasn’t opened. ` +
        'Settings → Storage shows what uses the space.',
    );
    this.name = 'NoRoomToOpenError';
    this.documentName = documentName;
  }
}

/** The version that was kept while this tab was out of view (`otherTabs.ts`), until it's saved in view. */
let keptOutOfView: string | null = null;

/**
 * Save a document to localStorage.
 *
 * When storage is full, copies of workspace documents that hold nothing kept
 * nowhere else make room, the oldest first (DSK-315, `storageRoom.ts`). The
 * open document's copy stays, and so does the copy of the one opened last in
 * any tab, which the next start opens. Throws when it doesn't fit even then.
 */
export function saveDocumentToStorage(doc: DiagramDocument): void {
  let made: MadeRoom;
  try {
    made = setItemMakingRoom(`${STORAGE_KEYS.DOCUMENT_PREFIX}${doc.id}`, LOOKED_FIRST + JSON.stringify(doc), keptWhileWriting([doc.id]), {
      headroom: true,
    });
  } catch (error) {
    console.error('Failed to save document to localStorage:', error);
    throw new Error('Failed to save document. Storage may be full.');
  }
  dropGoneFromIndex(made.gone, doc.id);
  if (!made.stored) {
    console.error(`Failed to save document to localStorage: no room for ${doc.id}`);
    throw new Error('Failed to save document. Storage may be full.');
  }
  // Its copy counts its files as in use again.
  forgetKeptFiles([doc.id]);
  noteStored(doc);
}

/**
 * Load a document from localStorage.
 */
export function loadDocumentFromStorage(id: string): DiagramDocument | null {
  try {
    const key = `${STORAGE_KEYS.DOCUMENT_PREFIX}${id}`;
    const json = localStorage.getItem(key);
    if (!json) return null;
    return JSON.parse(json) as DiagramDocument;
  } catch (error) {
    console.error('Failed to load document from localStorage:', error);
    return null;
  }
}

/**
 * A workspace document with this device's whiteboard notes. They don't sync:
 * the workspace's copy has the notes it was sent with, when it moved there from
 * this device or another. `onScreen`: those of the document while it's open,
 * which can be ahead of its stored copy.
 */
export function withNotesFromHere(doc: DiagramDocument, onScreen?: WhiteboardState): DiagramDocument {
  const whiteboard = mergeNotes(mergeNotes(doc.whiteboard, loadDocumentFromStorage(doc.id)?.whiteboard), onScreen);
  return whiteboard ? { ...doc, whiteboard: { ...whiteboard, isVisible: false } } : doc;
}

/**
 * Read just the `pdfSettings` slice of a document from disk. Returns
 * `null` when the document is missing or has no settings persisted.
 * Used by the PDF export dialog to seed its form per-document rather
 * than from app-wide defaults.
 */
export function loadDocumentPdfSettings(id: string): import('../types/PDFExport').PDFSettings | null {
  const doc = loadDocumentFromStorage(id);
  return doc?.pdfSettings ?? null;
}

/**
 * Say that a copy changes now. Without the workspace, that makes the copy of a
 * workspace document no newer than it was: it lacks what others did since
 * `before`, the copy there was, had everything.
 */
function stampChange(doc: DiagramDocument, before: DiagramDocument = doc): void {
  noteChangedFrom(doc, before.modifiedAt);
  doc.modifiedAt = Date.now();
  if (!doc.isRelayDocument) return;
  if (isInStep(doc.id)) {
    doc.upToDateAt = doc.modifiedAt;
    doc.isInSyncData = true;
    return;
  }
  doc.upToDateAt = copyIsFrom(before);
  if (!isCollabContentDoc(doc.id) || !useCollaborationStore.getState().isAdopted) return;
  // Saved from views that follow the sync data on this device, whatever `before` had.
  if (before.isInSyncData) doc.isInSyncData = true;
  else doc.upToDateAt = 'unknown';
}

/**
 * Drop the `pdfSettings` field from the saved document. After this, the
 * PDF export dialog will reseed from app-level factory defaults the next
 * time it opens for this document. Returns `false` when the document
 * doesn't exist in storage yet (caller can no-op).
 *
 * Relay docs are also handled: the cleared doc is pushed back to the host
 * so collaborators don't keep seeing the old settings.
 */
export function clearDocumentPdfSettings(id: string): boolean {
  const doc = loadDocumentFromStorage(id);
  if (!doc) return false;
  delete doc.pdfSettings;
  stampChange(doc);
  saveDocumentToStorage(doc);

  pushRelaySaveOrQueue(doc, 'clear pdfSettings');
  return true;
}

/**
 * Persist a `pdfSettings` snapshot to the saved document. Does a
 * read-modify-write so it survives independently of the next full
 * document save. Returns `false` when the document doesn't exist in
 * storage yet (e.g. brand-new unsaved doc) so the caller can defer
 * until the first proper save.
 *
 * Relay documents: the change is written to localStorage *and* pushed to
 * the host so it round-trips back to other collaborators on reload. We
 * mirror the same dual-write that `saveDocument` does for full doc
 * snapshots — see lines around the `saveToHost` invocation
 * there for the matching path. Push failures are logged but don't
 * surface to the caller; the localStorage write is the local source of
 * truth for the running session.
 */
export function saveDocumentPdfSettings(
  id: string,
  pdfSettings: import('../types/PDFExport').PDFSettings,
): boolean {
  const doc = loadDocumentFromStorage(id);
  if (!doc) return false;
  doc.pdfSettings = pdfSettings;
  stampChange(doc);
  saveDocumentToStorage(doc);

  pushRelaySaveOrQueue(doc, 'save pdfSettings');
  return true;
}

/**
 * The documents whose copies stay whatever room a write needs: those named,
 * the open one, and the one opened last in any tab, which the next start opens.
 */
function keptWhileWriting(ids: Iterable<string>): Set<string> {
  const open = usePersistenceStore.getState().currentDocumentId;
  const openedLast = localStorage.getItem(STORAGE_KEYS.CURRENT_DOCUMENT);
  return new Set([...ids, open, openedLast].filter((id): id is string => !!id));
}

/** Copies that went to make room leave the document index too. */
function dropGoneFromIndex(goneIds: string[], madeRoomFor: string): void {
  if (goneIds.length === 0) return;
  const gone = new Set(goneIds);
  console.warn(`[persistence] Copies of ${goneIds.length} workspace document(s) went to make room for ${madeRoomFor}.`);
  try {
    usePersistenceStore.setState((state) => ({
      documents: Object.fromEntries(Object.entries(state.documents).filter(([id]) => !gone.has(id))),
    }));
  } catch (error) {
    // The index is written to storage too. Left as it was, it lists copies
    // that went, which every reader already allows for.
    console.warn('[persistence] Could not update the document index:', error);
  }
}

/**
 * Write to localStorage, letting copies of workspace documents go to make room
 * when it's full (DSK-315), and leaving headroom after it. The copies of the
 * documents named, the open one and the one opened last stay. False when it
 * doesn't fit even then; other errors are thrown.
 */
export function writeMakingRoom(key: string, value: string, keep: Iterable<string>): boolean {
  const made = setItemMakingRoom(key, value, keptWhileWriting(keep), { headroom: true });
  dropGoneFromIndex(made.gone, key);
  return made.stored;
}

/**
 * Mark a document whose save the workspace refused for good, so its copy,
 * the only place the refused work is, never goes to make room
 * (`refusedSaves.ts`).
 */
function keepRefusedCopy(doc: DiagramDocument): void {
  const refused = withRefusedSave(doc.id, doc.modifiedAt);
  if (!refused) return;
  try {
    if (writeMakingRoom(REFUSED_SAVES_KEY, JSON.stringify(refused), [doc.id])) return;
  } catch {
    // Reported below.
  }
  console.error(`[persistence] The refused save of ${doc.id} couldn't be marked: its copy may go to make room.`);
}

/**
 * Delete a document from localStorage. Also drops it from the MCP mirror
 * so deleted docs don't keep being listed via MCP.
 */
export function deleteDocumentFromStorage(id: string): void {
  try {
    const key = `${STORAGE_KEYS.DOCUMENT_PREFIX}${id}`;
    localStorage.removeItem(key);
  } catch (error) {
    console.error('Failed to delete document from localStorage:', error);
  }
}

/** The new documents that a workspace is being asked to make at this moment. */
const asked = new Set<string>();
export const isAskedFor = (docId: string): boolean => asked.has(docId);

/** How long to wait before a request without an answer is made once more. */
const ASK_AGAIN_MS = 1000;

/**
 * Ask a workspace to make a document that's only on this device. One that it has
 * already stays as it is there. Throws when it doesn't take it.
 */
export async function askWorkspaceFor(doc: DiagramDocument, workspaceId: string): Promise<void> {
  const relayDocs = useRelayDocumentStore.getState;
  const relayId = useConnectionStore.getState().host?.address ?? 'unknown';
  asked.add(doc.id);
  try {
    await relayDocs().saveToHost(doc, 0).catch(async (error: unknown) => {
      if (error instanceof RelayError) throw error;
      // That's no answer. The connection broke, perhaps for a moment, or the page
      // is closing: then it gets no further than this, and the next start asks.
      await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
      if (activeWorkspaceId() !== workspaceId) throw error; // it would be made in the one signed in to since
      return relayDocs().saveToHost(doc, 0);
    });
  } catch (error) {
    // It says that it has it, or only its answer got lost: the document is in its list.
    if (!(error instanceof VersionConflictError) && !relayDocs().isRelayDocument(doc.id)) throw error;
  } finally {
    asked.delete(doc.id);
  }
  const metadata = usePersistenceStore.getState().documents[doc.id] ?? getDocumentMetadata(doc);
  // Another workspace may be signed in to by now. This one has it.
  useDocumentRegistry.getState().registerRemote(metadata, relayId, 'owner', 'synced', workspaceId);
  if (activeWorkspaceId() === workspaceId) void relayDocs().fetchDocumentList().catch(() => undefined);
}

/**
 * The workspace didn't take a new document. Keep the copy, honestly, as a local
 * document rather than one that claims a relay record it doesn't have (DSK-195).
 * This one, whatever is open by now.
 */
export async function goOnAsPersonal(docId: string, workspaceId: string): Promise<void> {
  if (isCollabContentDoc(docId)) {
    const { getYjsDocument, leaveDocument } = useCollaborationStore.getState();
    takeText(getYjsDocument()!);
    leaveDocument();
  }
  doneMaking(docId);
  usePendingSyncPages.getState().clearDoc(docId);
  usePersistenceStore.getState().keepAsPersonal(docId);
  // It holds what its queued saves carry, and its sync data.
  getSyncStateManager().discardPending(docId);
  await Promise.all([RelayDocumentCache.remove(workspaceId, docId).catch(() => undefined), purgeLocalDocRoom(docId)]);
}

/** What's stored here of a workspace document, made a personal one. Null when there's nothing. */
function personalCopyOf(docId: string | null): DiagramDocument | null {
  const doc = docId === null ? null : loadDocumentFromStorage(docId);
  if (!doc?.isRelayDocument) return null;
  doc.isRelayDocument = false;
  delete doc.ownerId;
  delete doc.ownerName;
  delete doc.lockedBy;
  delete doc.lockedByName;
  delete doc.lockedAt;
  delete doc.sharedWith;
  delete doc.lastModifiedBy;
  delete doc.lastModifiedByName;
  delete doc.serverVersion;
  // A workspace collection can't hold a local doc (JP-366) — the demoted
  // copy must not carry the workspace's membership stamp. (Tags stay:
  // they're document content, not scope-bound membership.)
  delete doc.collectionId;
  doc.modifiedAt = Date.now();
  return doc;
}

/** Store a document under an id of its own, in the place of what's stored under the one it has. Returns it as it's stored. */
function storeUnderAnotherId(doc: DiagramDocument): DiagramDocument {
  const own = { ...doc, id: nanoid() };
  try {
    saveDocumentToStorage(own);
    deleteDocumentFromStorage(doc.id);
    return own;
  } catch {
    // No room for both, so the first makes way for the second.
    deleteDocumentFromStorage(doc.id);
    try {
      saveDocumentToStorage(own);
      return own;
    } catch {
      // Another tab took that room. Under its old id it's kept as well.
      saveDocumentToStorage(doc);
      return doc;
    }
  }
}

/** List a personal document, stored already, in the place of the one with this id, and open if that was. */
function listInPlaceOf(docId: string, doc: DiagramDocument): void {
  if (doc.id !== docId) goOnAs(docId, doc.id); // first: who has it open looks at it as it is
  const metadata = getDocumentMetadata(doc);
  const isOpen = usePersistenceStore.getState().currentDocumentId === docId;
  usePersistenceStore.setState(({ documents: { [docId]: _gone, ...documents } }) => ({
    documents: { ...documents, [doc.id]: metadata },
    ...(isOpen && { currentDocumentId: doc.id }),
  }));
  const registry = useDocumentRegistry.getState();
  if (doc.id !== docId) registry.removeDocument(docId);
  registry.registerLocal(metadata);
  if (!isOpen) return;
  showsStored(doc);
  registry.setActiveDocument(doc.id);
  localStorage.setItem(STORAGE_KEYS.CURRENT_DOCUMENT, doc.id);
}

/**
 * Walk every page in a snapshot and verify shape/shapeOrder agreement.
 * Returns a list of issues (empty array means clean). This is the last
 * line of defense before a save: if a cross-page corruption ever bypassed
 * the historyStore guards, we'd rather refuse to write than overwrite a
 * good document on disk with corrupted state.
 */
function findPageIntegrityIssues(pages: Record<string, Page>): string[] {
  // Only flag the dangerous direction — shapeOrder pointing at a shape id
  // that doesn't exist. The reverse (shape present but not in shapeOrder)
  // is normal: group children are stored in `shapes` but tracked through
  // their parent group's `childIds`, never in the page-level shapeOrder.
  const issues: string[] = [];
  for (const [pageId, page] of Object.entries(pages)) {
    const shapeIds = new Set(Object.keys(page.shapes ?? {}));
    for (const id of page.shapeOrder ?? []) {
      if (!shapeIds.has(id)) {
        issues.push(`page ${pageId}: shapeOrder references missing shape "${id}"`);
      }
    }
  }
  return issues;
}

/**
 * Thrown by `createDocumentFromPageStore` when a corrupt in-memory page is
 * detected. Save callers catch this, surface a notification, and abort
 * rather than persist the corruption.
 */
export class DocumentIntegrityError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Document integrity check failed:\n${issues.join('\n')}`);
    this.name = 'DocumentIntegrityError';
  }
}

/**
 * The default name a brand-new, never-named document carries. Used both as the
 * `newDocument()` default and as the JP-384 guard's gate: a doc still wearing
 * this name and holding no content has never been touched, so it must not be
 * persisted (see `isPristineUntitled`).
 */
export const UNTITLED_DOCUMENT_NAME = 'Untitled Document';

/**
 * Is this HTML prose page effectively empty? Conservative: only paragraphs with
 * nothing in them but spaces and line breaks read as empty. Anything else is
 * content, with or without text, such as a formula or a blank table (DSK-317).
 */
export function isProseHtmlEmpty(html: string): boolean {
  if (!html) return true;
  const rest = html.replace(/<\/?(p|br)\b[^>]*>/gi, '').replace(/&nbsp;/gi, ' ');
  return rest.trim().length === 0;
}

/**
 * Is `doc` devoid of all user content across every surface — canvas shapes,
 * prose (legacy single-content + per-page), citations, fields, whiteboard, and
 * extra pages? Biased toward returning `false` (treat as having content) so the
 * JP-384 skip-persist guard can never drop a document that holds anything.
 */
export function isDocumentContentEmpty(doc: DiagramDocument): boolean {
  // More than one canvas/prose page is itself a deliberate edit.
  if (doc.pageOrder.length > 1) return false;
  if ((doc.richTextPages?.pageOrder.length ?? 0) > 1) return false;

  // Canvas shapes on any page.
  for (const page of Object.values(doc.pages)) {
    if (page.shapeOrder.length > 0 || Object.keys(page.shapes).length > 0) return false;
  }

  // Legacy single-document prose.
  if (doc.richTextContent && !isRichTextEmpty(doc.richTextContent)) return false;

  // Per-page prose (HTML).
  for (const page of Object.values(doc.richTextPages?.pages ?? {})) {
    if (!isProseHtmlEmpty(page.content)) return false;
  }

  // Citations / fields.
  if ((doc.references?.itemOrder.length ?? 0) > 0) return false;
  if ((doc.fields?.order.length ?? 0) > 0) return false;

  // Whiteboard notes.
  for (const board of Object.values(doc.whiteboard?.boards ?? {})) {
    if (board.noteOrder.length > 0 || Object.keys(board.notes).length > 0) return false;
  }

  return true;
}

/**
 * A pristine untitled doc is one that has never been saved (no id), still wears
 * the default {@link UNTITLED_DOCUMENT_NAME}, and holds no content. JP-384: such
 * a doc must never be persisted — otherwise the unload / boot-flush save mints a
 * fresh empty "Untitled Document" on every close/reload. A rename routes through
 * `saveDocument` only after setting a non-default name, so renamed-but-empty
 * docs still persist (the name no longer matches this gate).
 */
function isPristineUntitled(currentDocumentId: string | null, doc: DiagramDocument): boolean {
  return (
    !currentDocumentId &&
    doc.name === UNTITLED_DOCUMENT_NAME &&
    isDocumentContentEmpty(doc)
  );
}

/** Whether another tab has deleted the open personal document. It's stored again only for a change made here. */
export function wasDeletedElsewhere(): boolean {
  const { currentDocumentId: id, documents } = usePersistenceStore.getState();
  if (!id || !documents[id] || isRelayDocId(id)) return false;
  return localStorage.getItem(`${STORAGE_KEYS.DOCUMENT_PREFIX}${id}`) === null;
}

/** What a copy of a document keeps of it besides its content: its dates, tags and settings, not its workspace. */
function personalSettingsOf({ createdAt, tags, settings, pdfSettings }: DiagramDocument): DiagramDocument {
  return { createdAt, tags, settings, pdfSettings } as DiagramDocument;
}

/** The document with the pages open that are open here, where it still has them. */
function withOpenPages(doc: DiagramDocument): DiagramDocument {
  const canvas = usePageStore.getState().activePageId;
  const writing = useRichTextPagesStore.getState().activePageId;
  const { pages, richTextPages } = doc;
  return {
    ...doc,
    ...(canvas && pages[canvas] ? { activePageId: canvas } : {}),
    ...(writing && richTextPages?.pages[writing] ? { richTextPages: { ...richTextPages, activePageId: writing } } : {}),
  };
}

/**
 * Create a DiagramDocument from current page store state.
 *
 * Throws `DocumentIntegrityError` if any page's shapes/shapeOrder are
 * inconsistent — saving such a state would persist corruption.
 */
export function createDocumentFromPageStore(
  id: string,
  name: string,
  existingDoc?: DiagramDocument
): DiagramDocument {
  // Live editors first copy what they hold into the stores read below
  // (DSK-199): the local prose editor's page copy otherwise trails it by up to
  // a save cycle, and a reload reads that copy back.
  runPreSaveFlushes();
  const pageSnapshot = usePageStore.getState().getSnapshot();

  const issues = findPageIntegrityIssues(pageSnapshot.pages);
  if (issues.length > 0) {
    // eslint-disable-next-line no-console
    console.error('[persistenceStore] aborting save — page integrity check failed:', issues);
    throw new DocumentIntegrityError(issues);
  }
  const richTextContent = useRichTextStore.getState().getContent();
  const richTextPages = useRichTextPagesStore.getState().serialize();
  const references = useReferenceStore.getState().serialize();
  const fields = useFieldStore.getState().serialize();
  const { deletedNotes, ...whiteboard } = useWhiteboardStore.getState().getSnapshot();
  // A personal document has no other copy.
  const hasOtherCopies = isRelayDocId(id);

  const doc: DiagramDocument = {
    id,
    name,
    pages: pageSnapshot.pages,
    pageOrder: pageSnapshot.pageOrder,
    activePageId: pageSnapshot.activePageId ?? pageSnapshot.pageOrder[0] ?? '',
    createdAt: existingDoc?.createdAt ?? Date.now(),
    modifiedAt: Date.now(),
    version: 1,
    richTextContent,
    richTextPages,
    references,
    fields,
    whiteboard: {
      ...whiteboard,
      // Whether it's open is the screen's, not the document's: older versions
      // open it when a document says so.
      isVisible: false,
      ...deletionsToStore(deletedNotes, (key) => hasOtherCopies && mayBeElsewhere(id, key)),
    },
  };

  // Preserve PDF export settings — these are owned by the document, not
  // by the in-memory edit state. Without this, every save would erase the
  // user's per-document PDF preferences (margins, cover-page, etc.).
  if (existingDoc?.pdfSettings) {
    doc.pdfSettings = existingDoc.pdfSettings;
  }

  // Preserve tags (JP-388) — document-owned like pdfSettings; no live store
  // holds them, so a save must carry them forward from the stored copy.
  if (existingDoc?.tags !== undefined) {
    doc.tags = existingDoc.tags;
  }

  // Document settings (DSK-246): every setting the document holds, including
  // ones a newer build wrote that this build doesn't know.
  const settings = settingsForSave(existingDoc?.settings);
  if (settings) {
    doc.settings = settings;
  }

  // Preserve relay-related fields from existing document
  if (existingDoc) {
    if (existingDoc.isRelayDocument !== undefined) {
      doc.isRelayDocument = existingDoc.isRelayDocument;
    }
    if (existingDoc.ownerId !== undefined) {
      doc.ownerId = existingDoc.ownerId;
    }
    if (existingDoc.ownerName !== undefined) {
      doc.ownerName = existingDoc.ownerName;
    }
    if (existingDoc.lockedBy !== undefined) {
      doc.lockedBy = existingDoc.lockedBy;
    }
    if (existingDoc.lockedByName !== undefined) {
      doc.lockedByName = existingDoc.lockedByName;
    }
    if (existingDoc.lockedAt !== undefined) {
      doc.lockedAt = existingDoc.lockedAt;
    }
    if (existingDoc.sharedWith !== undefined) {
      doc.sharedWith = existingDoc.sharedWith;
    }
    if (existingDoc.lastModifiedBy !== undefined) {
      doc.lastModifiedBy = existingDoc.lastModifiedBy;
    }
    if (existingDoc.lastModifiedByName !== undefined) {
      doc.lastModifiedByName = existingDoc.lastModifiedByName;
    }
    if (existingDoc.isRelayDocument && existingDoc.collectionId !== undefined) {
      doc.collectionId = existingDoc.collectionId;
    }
  }

  return doc.isRelayDocument ? withItsCollection(doc) : doc;
}

/**
 * Load a DiagramDocument into the page store and rich text store.
 */
function loadDocumentToPageStore(input: DiagramDocument): void {
  // Version gate + migration funnel (JP-347): every document entering the live
  // stores is brought up to the current DOCUMENT_VERSION here, so no load path
  // can operate on an unmigrated document. Throws DocumentVersionError if the
  // document is newer than this build supports — callers surface a notice.
  loadMigratedDocumentToPageStore(migrateDocument(input));
}

/**
 * The rest of {@link loadDocumentToPageStore}, for a document `migrateDocument`
 * has already brought up to date. A caller that must check the version before
 * anything else happens migrates first, then loads with this.
 */
function loadMigratedDocumentToPageStore(doc: DiagramDocument): void {
  // Switching documents: drop the previous doc's FileShape thumbnail caches
  // (revoking minted object URLs) so this doc re-resolves its blob:// thumbnails
  // and never shows a stale image or a stale missing-blob overlay.
  resetFileThumbnailCaches();

  // Suppress autosave subscribers while we replay the document into the
  // live stores — these writes are a load, not a user edit, and would
  // otherwise schedule a spurious push back to the relay on next debounce.
  withAutoSaveSuppressed(() => {
    const snapshot: PageStoreSnapshot = {
      pages: doc.pages,
      pageOrder: doc.pageOrder,
      activePageId: doc.activePageId,
    };
    usePageStore.getState().loadSnapshot(snapshot);

    // Load rich text content. When the multi-page format is present, the pages
    // store owns prose and the legacy single-page field must be IGNORED: on
    // relay-derived documents it is a fossil frozen at the doc's first REST
    // save (the relay only maintains richTextPages), and seeding the live
    // store from it makes the editor open on first-save-era prose (JP-428).
    // Legacy-only documents (pre-multi-page) still load through it.
    const hasProsePages = (doc.richTextPages?.pageOrder.length ?? 0) > 0;
    // The fossil's dictionary is still the document's own words (DSK-92):
    // keep that list, never its prose, so they count while it's open.
    const fossilWords = doc.richTextContent?.customDictionary;
    useRichTextStore
      .getState()
      .loadContent(
        hasProsePages
          ? fossilWords?.length
            ? { ...createEmptyRichTextContent(), customDictionary: fossilWords }
            : undefined
          : doc.richTextContent,
      );

    // Load rich text pages (or initialize with default if not present)
    if (doc.richTextPages) {
      useRichTextPagesStore.getState().loadPages(doc.richTextPages);
    } else {
      // Backwards compatibility: reset to default page
      useRichTextPagesStore.getState().startOver();
    }

    // Load reference library (JP-89) — clear when absent so a prior document's
    // references never bleed into one that has none (back-compat for pre-JP-89
    // documents). `loadReferences` defensively normalizes malformed input.
    if (doc.references) {
      useReferenceStore.getState().loadReferences(doc.references);
    } else {
      useReferenceStore.getState().clear();
    }

    // Load field library (Phase 3) — clear when absent so a prior document's
    // fields never bleed into one that has none (back-compat for pre-Phase-3
    // documents). `loadFields` defensively normalizes malformed input.
    if (doc.fields) {
      useFieldStore.getState().loadFields(doc.fields);
    } else {
      useFieldStore.getState().clear();
    }

    // Document settings (DSK-246), whole: keys this build doesn't know
    // included. None when absent, so a prior document's never bleed in.
    useDocumentSettingsStore.getState().load(doc.settings, doc.id);

    // Load whiteboard state (or initialize with defaults if not present).
    // Whether it's open isn't the document's to say: the one on screen, loaded
    // again, leaves it as it is, and any other starts with it closed.
    const isVisible = useWhiteboardStore.getState().isVisible && usePersistenceStore.getState().currentDocumentId === doc.id;
    useWhiteboardStore.getState().loadSnapshot({ ...doc.whiteboard, isVisible });
  });
}

/**
 * Persistence store for document management.
 *
 * Usage:
 * ```typescript
 * const { saveDocument, loadDocument, isDirty } = usePersistenceStore();
 *
 * // Save current document
 * saveDocument();
 *
 * // Load a document
 * loadDocument(documentId);
 *
 * // Check for unsaved changes
 * if (isDirty) { ... }
 * ```
 */
/**
 * The relay→local exit: any transition that makes a LOCAL document the open one
 * must first leave a relay document's collab session, so its engine stops
 * broadcasting and the presence "collaborate" frame (gated on `isActive`)
 * clears (JP-188).
 *
 * `leaveDocument`, NOT `stopSession`: it stays signed in to the relay
 * (preserves the token), so reopening a relay doc reconnects authenticated
 * instead of dropping to offline/re-login (JP-190). Durable state stays on disk
 * (relay binary + y-indexeddb), so reopening the relay doc re-hydrates.
 *
 * Every path needs it, not just opening a local doc. `newDocument` and
 * `saveDocumentAs` used to skip it, which left the previous relay document
 * bound: page-list, field and metadata writes from the new document landed in
 * that document and the relay persisted them (DSK-192).
 */
function leaveCollabSessionForLocalDocument(): void {
  const collab = useCollaborationStore.getState();
  if (collab.isActive) collab.leaveDocument();
}

/** The document index, which every tab writes whole (`sharedBetweenTabs.ts`). */
const sharedIndex = sharedBetweenTabs<Pick<PersistenceState, 'documents'>>(STORAGE_KEYS.DOCUMENT_INDEX);

export const usePersistenceStore = create<PersistenceState & PersistenceActions>()(
  persist(
    (set, get) => ({
      // State
      ...initialState,

      // Create a new empty document
      newDocument: (name?: string, options?: NewDocumentOptions) => {
        const docName = name ?? UNTITLED_DOCUMENT_NAME;

        if (options?.discardOpen) {
          // The open document was just deleted (DSK-292). Finish its pending
          // work without scheduling a save, and drop any save still pending:
          // saving it would write it back under its own id.
          withAutoSaveSuppressed(runBeforeDocumentSwitch);
          cancelPendingAutoSave();
        } else {
          // Chosen, unlike the empty one that takes the place of a deleted one.
          wantNone();
          // Finish what belongs to the open document first (a page deletion
          // waiting out its Undo, DSK-260), and save it under its own id, as
          // loadDocument does.
          runBeforeDocumentSwitch();
          flushAutoSaveNow();
        }

        // A new document is local until it is saved to a workspace. Leave the
        // previous relay document's session BEFORE the store resets below, so
        // nothing they trigger can reach its Y.Doc (DSK-192).
        leaveCollabSessionForLocalDocument();

        // These store resets are a programmatic reset, NOT user edits — suppress
        // autosave so their subscriptions (and any nodeView reaction to
        // `referenceStore.clear`, e.g. a still-mounted bibliography) can't
        // schedule a save during the null-id window and mint a phantom doc
        // (JP-89). Mirrors `loadDocumentToPageStore`.
        withAutoSaveSuppressed(() => {
          // Reset page store to empty
          usePageStore.getState().reset();
          usePageStore.getState().initializeDefault();

          // Sync the new empty page to documentStore (clears old shapes)
          usePageStore.getState().syncDocumentToCurrentPage();

          // Reset rich text store to empty
          useRichTextStore.getState().reset();

          // Reset rich text pages and initialize with default page
          useRichTextPagesStore.getState().startOver();

          // Reset the reference library (JP-89) for the new empty document
          useReferenceStore.getState().clear();

          // …and its settings (DSK-246): a new document starts with none.
          useDocumentSettingsStore.getState().clear();

          // …and the field library and whiteboard (DSK-253): they belong to the
          // previous document, and the first save would copy them into this one.
          useFieldStore.getState().clear();
          useWhiteboardStore.getState().reset();

          // Clear selection and history
          useSessionStore.getState().clearSelection();
          useHistoryStore.getState().clear();

          // Clear active document in registry
          useDocumentRegistry.getState().setActiveDocument(null);

          set({
            currentDocumentId: null,
            currentDocumentName: docName,
            isDirty: false,
            lastSavedAt: null,
            // The one before may have been waiting for its content, and nothing
            // was saved meanwhile. This one has all of its own.
            isAwaitingRelayLoad: false,
            relayDocContentPending: false,
          });
        });
      },

      // Save the current document
      saveDocument: () => {
        const state = get();

        // Don't autosave while a relay doc was parked at startup *without*
        // its content hydrated (JP-106 defect D). The page store doesn't
        // hold this doc yet, so saving would overwrite the relay doc with a
        // blank snapshot or — if currentDocumentId is momentarily null —
        // mint a fresh nanoid and orphan the relay id (the FbJx-vs-kYev
        // divergence). NOTE: scoped to `relayDocContentPending`, not the
        // broader `isAwaitingRelayLoad`, which is also set in the
        // hydrated-from-cache reboot path where offline edits must save.
        if (state.relayDocContentPending) {
          return;
        }

        let docId = state.currentDocumentId;

        // If no ID, create a new one
        if (!docId) {
          docId = nanoid();
        }

        // Get existing document for createdAt timestamp and old blob references
        let existingDoc = loadDocumentFromStorage(docId);
        let name = state.currentDocumentName;

        // It's open in another tab too, and was saved there since it was shown
        // here. Saved over it, this version would take that one's changes away,
        // so it becomes a document of its own, if it has any changes itself.
        const shownBefore = existingDoc && versionBefore(existingDoc);
        const other = shownBefore ? existingDoc : null;
        const oldBlobRefs = new Set(other ? [] : (existingDoc?.blobReferences ?? []));

        // Create document from current state. Throws DocumentIntegrityError if
        // any page is internally inconsistent — refuse the save in that case
        // so we don't overwrite a good on-disk document with corrupted state.
        let doc: DiagramDocument;
        try {
          if (isBeingMade(docId) && isCollabContentDoc(docId)) takeText(useCollaborationStore.getState().getYjsDocument()!);
          doc = createDocumentFromPageStore(
            docId,
            name,
            // Without a stored copy (another tab removed it, DSK-310), who it's
            // shared with, its tags and its dates come from the index.
            shownBefore ?? existingDoc ?? (state.documents[docId] as DiagramDocument | undefined)
          );
          if (shownBefore && other) {
            const isNew = !hasSameContent(doc, shownBefore) || isShownNowhereElse(docId);
            if (!isNew || hasSameContent(doc, other)) {
              set({ isDirty: false });
              return;
            }
            docId = nanoid();
            name = `${name} (other version)`;
            existingDoc = null;
            doc = createDocumentFromPageStore(docId, name, personalSettingsOf(shownBefore));
          }
        } catch (err) {
          if (err instanceof DocumentIntegrityError) {
            useNotificationStore.getState().error(
              'Save aborted: page data failed an integrity check. Your previously saved version is unchanged. Please report this.',
              { category: 'permanent' },
            );
            return;
          }
          throw err;
        }

        // Another tab may have removed the stored copy these fields come from
        // (DSK-310): a workspace document stays one.
        if (!existingDoc && (isRelayDocId(docId) || isCollabContentDoc(docId))) doc.isRelayDocument = true;
        if (existingDoc) stampChange(doc, existingDoc);
        // Stored again with nothing changed, as after opening another page: a new
        // date would look like a change to a tab that has it open too.
        if (existingDoc && !doc.isRelayDocument && hasSameContent(doc, existingDoc)) {
          doc.modifiedAt = existingDoc.modifiedAt;
        }

        // JP-384: never persist a pristine, never-saved "Untitled Document"
        // (default name + no content). The unload / boot-flush save would
        // otherwise mint a fresh empty Untitled on every close/reload, piling
        // up duplicates. It earns storage only once it gains content or is
        // renamed (renameDocument sets a non-default name before saving, so it
        // fails this gate and persists). `state.currentDocumentId` — not the
        // freshly-minted `docId` — is the "never saved" signal.
        if (isPristineUntitled(state.currentDocumentId, doc)) {
          return;
        }

        // Recompute from live content (JP-494). Must DERIVE, not union in
        // the old array, or a removed image/file could never release its blob.
        doc.blobReferences = deriveBlobReferences(doc);
        const newBlobRefs = new Set(doc.blobReferences);

        // Track blob reference changes and update usage counts
        // Decrement usage for removed blobs (was in old, not in new)
        for (const blobId of oldBlobRefs) {
          if (!newBlobRefs.has(blobId)) {
            blobStorage.decrementUsageCount(blobId).catch((error) => {
              console.error(`Failed to decrement usage count for blob ${blobId}:`, error);
            });
          }
        }

        // Save to localStorage
        saveDocumentToStorage(doc);
        showsStored(doc);

        // Update metadata index
        const metadata = getDocumentMetadata(doc);

        set((state) => ({
          currentDocumentId: docId,
          currentDocumentName: name,
          documents: {
            ...state.documents,
            [docId!]: metadata,
          },
          isDirty: false,
          lastSavedAt: Date.now(),
        }));

        // Register in document registry (for local documents)
        if (!doc.isRelayDocument) {
          useDocumentRegistry.getState().registerLocal(metadata);
          useDocumentRegistry.getState().setActiveDocument(docId);
        }

        // Save current document ID. Not for a version that's kept out of view: a
        // tab that's reloaded opens the last one, and the other tab shows its own.
        if (document.visibilityState !== 'hidden') keptOutOfView = null;
        else if (other) keptOutOfView = docId;
        if (docId !== keptOutOfView) localStorage.setItem(STORAGE_KEYS.CURRENT_DOCUMENT, docId);

        // If relay document, push to the relay via REST — or cache + queue
        // for replay when offline so the edit isn't lost (JP-106).
        pushRelaySaveOrQueue(doc, 'saveDocument');

        if (other) {
          useNotificationStore.getState().notify({
            message: `“${other.name}” was changed in another tab. This tab’s version is now a document of its own, “${name}”.`,
            severity: 'warning',
            category: 'permanent',
            duration: 0,
            actionLabel: 'Open the other version',
            onAction: () => get().loadDocument(other.id),
          });
        }
      },

      // Save with a new name
      saveDocumentAs: (name: string) => {
        const newId = nanoid();

        // Create document from current state (integrity-guarded — see saveDocument)
        let doc: DiagramDocument;
        try {
          doc = createDocumentFromPageStore(newId, name);
        } catch (err) {
          if (err instanceof DocumentIntegrityError) {
            useNotificationStore.getState().error(
              'Save aborted: page data failed an integrity check. Please report this.',
              { category: 'permanent' },
            );
            return;
          }
          throw err;
        }

        // Recompute from live content (JP-494). Must DERIVE, not union in
        // the old array, or a removed image/file could never release its blob.
        doc.blobReferences = deriveBlobReferences(doc);

        // Save to localStorage
        saveDocumentToStorage(doc);
        showsStored(doc);

        // The copy is a LOCAL document. If the original is a relay document,
        // leave its session before the copy becomes the open document, or the
        // copy's edits would keep writing into the original (DSK-192).
        leaveCollabSessionForLocalDocument();

        // Update metadata index
        const metadata = getDocumentMetadata(doc);

        set((state) => ({
          currentDocumentId: newId,
          currentDocumentName: name,
          documents: {
            ...state.documents,
            [newId]: metadata,
          },
          isDirty: false,
          lastSavedAt: Date.now(),
        }));

        // Register in document registry
        useDocumentRegistry.getState().registerLocal(metadata);
        useDocumentRegistry.getState().setActiveDocument(newId);

        // Save current document ID
        localStorage.setItem(STORAGE_KEYS.CURRENT_DOCUMENT, newId);
      },

      // Load a document by ID
      loadDocument: (id: string, { stay = false }: { stay?: boolean } = {}): boolean => {
        // Commit any pending autosave under the *current* docId before we
        // flip currentDocumentId. Otherwise the debounced save would fire
        // later and write the new doc's content under the old doc's id —
        // losing the in-flight edit. Work waiting on the open document (a page
        // deletion's Undo window, DSK-260) finishes first, so the save has it.
        runBeforeDocumentSwitch();
        flushAutoSaveNow();

        const doc = loadDocumentFromStorage(id);
        if (!doc) {
          console.warn(`Document ${id} not found`);
          return false;
        }

        // Load into page store (migration-gated)
        try {
          loadDocumentToPageStore(stay ? withOpenPages(doc) : doc);
        } catch (e) {
          if (e instanceof DocumentVersionError) {
            useNotificationStore.getState().error(e.message);
            return false;
          }
          throw e;
        }

        set({
          currentDocumentId: id,
          currentDocumentName: doc.name,
          isDirty: false,
          lastSavedAt: doc.modifiedAt,
          isAwaitingRelayLoad: false,
          relayDocContentPending: false,
        });
        showsStored(doc);

        // Register in document registry and set as active
        const metadata = getDocumentMetadata(doc);
        if (!doc.isRelayDocument) {
          useDocumentRegistry.getState().registerLocal(metadata);
        }
        useDocumentRegistry.getState().setActiveDocument(id);
        useDocumentRegistry.getState().setDocumentContent(id, doc);

        // Activate the local CRDT engine for relay documents (JP-108 step 3).
        // This brings up the Y.Doc + y-indexeddb engine even with no connection
        // (engine ≠ provider), so edits are CRDT ops from the first keystroke
        // and survive offline. Local documents are renderer-owned and never get
        // an engine — emitting JOIN_DOC for them produces a misleading server
        // log and (worse) opens a cross-client leak if a second client ever
        // joins the same phantom doc id (JP-64); `ensureCollabSessionForDoc`
        // guards that. No-op if already the active engine for this doc.
        if (doc.isRelayDocument) {
          void ensureCollabSessionForDoc(id);
        } else {
          // Opening a local doc means we've LEFT any relay doc. A relay→relay
          // switch is handled by `switchDocument` above; this is the
          // relay→local exit.
          leaveCollabSessionForLocalDocument();
        }

        // Save current document ID
        localStorage.setItem(STORAGE_KEYS.CURRENT_DOCUMENT, id);

        return true;
      },

      // Delete a document by ID — soft delete: move it to the Trash so it's
      // recoverable (JP-292). Blobs are NOT released here; they stay referenced
      // via the trash mark-set until the entry is purged/emptied/expired
      // (JP-291). Hard removal is `permanentlyDeleteDocument`.
      deleteDocument: (id, options) => {
        const state = get();
        const deletingOpen = state.currentDocumentId === id;

        // The open document goes to the Trash with its latest edits (DSK-292):
        // finish its pending work and save it now, then leave it below without
        // saving again.
        if (deletingOpen) {
          runBeforeDocumentSwitch();
          flushAutoSaveNow();
        }

        const doc = loadDocumentFromStorage(id);
        // Snapshot into the trash, then drop the active copy. (No blob
        // decrement — the trashed copy still references them.) If the Trash
        // can't keep it (storage full), nothing is deleted: dropping the
        // active copy then lost the document outright.
        if (doc && !useTrashStore.getState().trashLocal(doc, options)) {
          return false;
        }

        // Drop the active localStorage copy + index entry. The trash keeps its
        // own copy under a separate key.
        deleteDocumentFromStorage(id);
        set((state) => {
          const newDocuments = { ...state.documents };
          delete newDocuments[id];
          return { documents: newDocuments };
        });
        useDocumentRegistry.getState().removeDocument(id);

        // If we deleted the current document, create a new one, without
        // saving the deleted one on the way out (DSK-292).
        if (deletingOpen) {
          get().newDocument(undefined, { discardOpen: true });
        }
        return true;
      },

      // Permanently delete a document, bypassing the Trash (JP-292). Releases
      // its blob references immediately. Use for "Delete permanently" and for
      // purging from the Trash.
      permanentlyDeleteDocument: (id: string) => {
        const state = get();

        // Load document to get blob references
        const doc = loadDocumentFromStorage(id);
        if (doc && doc.blobReferences) {
          // Decrement usage count for each referenced blob
          doc.blobReferences.forEach((blobId) => {
            blobStorage.decrementUsageCount(blobId).catch((error) => {
              console.error(`Failed to decrement usage count for blob ${blobId}:`, error);
            });
          });
        }

        // Delete from localStorage
        deleteDocumentFromStorage(id);

        // Remove from index
        set((state) => {
          const newDocuments = { ...state.documents };
          delete newDocuments[id];
          return { documents: newDocuments };
        });

        // Remove from document registry
        useDocumentRegistry.getState().removeDocument(id);

        // The doc is gone for good — drop any pending-sync markers so they
        // don't linger in localStorage (JP-423). Soft-delete (trash) keeps
        // them: a restored doc may still owe the relay its pages.
        usePendingSyncPages.getState().clearDoc(id);

        // If we deleted the current document, create a new one, without
        // saving the deleted one on the way out (DSK-292).
        if (state.currentDocumentId === id) {
          get().newDocument(undefined, { discardOpen: true });
        }
      },

      adoptDocument: (doc: DiagramDocument) => {
        // Restore into the personal/local space: drop relay-only fields so the
        // copy is local-only (a stranded relay doc can't go back to a relay
        // that deleted it — see JP-175). Blob bytes stay in IndexedDB and are
        // already kept alive via the trash mark-set, so refcounts are untouched.
        const localDoc = asLocalDocument(doc);

        const key = STORAGE_KEYS.DOCUMENT_PREFIX + localDoc.id;
        const before = localStorage.getItem(key);
        // Before anything is stored: it throws for one that can't be read.
        const metadata = getDocumentMetadata(localDoc);
        saveDocumentToStorage(localDoc);

        const { documents } = get();
        try {
          set({ documents: { ...documents, [localDoc.id]: metadata } });
        } catch (error) {
          // No room to list it. Left stored, it would be in no list, and count
          // as kept (`queuedSaves.ts`).
          if (before === null) localStorage.removeItem(key);
          else localStorage.setItem(key, before);
          set({ documents });
          throw error;
        }

        useDocumentRegistry.getState().registerLocal(metadata);
        // Back from Trash, it has the id that the workspace was asked to make it with.
        doneMaking(localDoc.id);
      },

      demoteCurrentDocumentToLocal: () => {
        // The open relay doc is mirrored to localStorage by loadRemoteDocument,
        // so it's loadable here. Flip it local in place (mirrors transferToPersonal's
        // field clear, minus the network delete — the relay already removed it).
        const doc = personalCopyOf(get().currentDocumentId);
        if (!doc) return;
        saveDocumentToStorage(doc);
        listInPlaceOf(doc.id, doc);
      },
      keepAsPersonal: (docId) => {
        const doc = personalCopyOf(docId);
        if (doc) listInPlaceOf(docId, storeUnderAnotherId(doc));
      },
      goOnUnderAnotherId: (docId) => {
        const doc = loadDocumentFromStorage(docId);
        if (!doc || doc.isRelayDocument) return false;
        const own = storeUnderAnotherId(doc);
        const { assignments, assignMany } = useCollectionStore.getState();
        const { [docId]: collectionId = null } = assignments;
        listInPlaceOf(docId, own);
        assignMany([docId], null);
        assignMany([own.id], collectionId);
        return true;
      },

      // Rename the current document
      renameDocument: (name: string) => {
        // The title is part of the document: none where it can't be edited
        // here (the read-only gate), whichever surface asked.
        if (isActiveDocReadOnly()) return;
        const state = get();
        const docId = state.currentDocumentId;
        const isSaved = !!(docId && state.documents[docId]);
        const isCollab = !!docId && isCollabContentDoc(docId);

        set({ currentDocumentName: name, isDirty: true });

        // If document is saved, update metadata
        if (isSaved) {
          const existingMeta = state.documents[docId!]!;
          const updatedMeta: DocumentMetadata = {
            ...existingMeta,
            name,
          };
          set({
            documents: {
              ...state.documents,
              [docId!]: updatedMeta,
            },
          });

          // Also update the document registry for reactivity
          useDocumentRegistry.getState().updateRecord(docId!, { name });
        }

        if (isCollab) {
          // CRDT-native rename: when this is the active collab content doc, push
          // the name through the Y.Doc metadata so it reaches the relay + peers.
          // The REST save path that would otherwise carry the name is suppressed
          // for collab docs (isCollabContentDoc), so without this the rename never
          // leaves the device.
          useCollaborationStore.getState().syncDocumentName(name);
        } else if (!isSaved) {
          // Fresh untitled / not-yet-saved local doc: it has no metadata-map
          // entry, so the rename would otherwise live only in
          // `currentDocumentName` and revert (desync) on the next save/reload —
          // JP-324 #9. Persist now so the rename is durable and the doc gains a
          // stable id + registry entry. `saveDocument` mints the id, writes the
          // metadata map, and registers it; it self-guards parked relay docs
          // (relayDocContentPending) and page-integrity failures.
          get().saveDocument();
        }
      },

      // Export current document as JSON
      exportJSON: (): string => {
        const state = get();
        const docId = state.currentDocumentId ?? nanoid();

        let doc: DiagramDocument;
        try {
          doc = createDocumentFromPageStore(docId, state.currentDocumentName);
        } catch (err) {
          if (err instanceof DocumentIntegrityError) {
            useNotificationStore.getState().error(
              'Export aborted: page data failed an integrity check.',
              { category: 'permanent' },
            );
            throw err;
          }
          throw err;
        }

        // Recompute from live content (JP-494). Must DERIVE, not union in
        // the old array, or a removed image/file could never release its blob.
        doc.blobReferences = deriveBlobReferences(doc);

        return JSON.stringify(doc, null, 2);
      },

      // Import document from JSON
      importJSON: (json: string): boolean => {
        try {
          // Validate document structure before importing
          const validation = validateDocumentJSON(json);

          if (!validation.valid) {
            console.error('Invalid document format:', validation.errors);
            // Try to show user-facing notification
            import('./notificationStore').then(({ useNotificationStore }) => {
              useNotificationStore.getState().error(
                `Import failed: ${validation.errors[0] ?? 'Invalid document format'}`
              );
            });
            return false;
          }

          // Log any warnings
          if (validation.warnings.length > 0) {
            console.warn('Document import warnings:', validation.warnings);
          }

          // Use validated and normalized document
          const doc = validation.document!;

          // Generate new ID to avoid conflicts
          const newId = nanoid();
          doc.id = newId;
          wantNone();
          doc.modifiedAt = Date.now();

          // JP-347: a `collectionId` in an imported/hand-edited file is a stale
          // transport stamp from another workspace — drop it so the import opens
          // Unassigned and the relay re-stamps membership on first save (the body
          // copy is transport-only; see DiagramDocument.collectionId).
          delete doc.collectionId;

          // Increment usage counts for referenced blobs
          if (doc.blobReferences) {
            doc.blobReferences.forEach((blobId) => {
              blobStorage.incrementUsageCount(blobId).catch((error) => {
                console.error(`Failed to increment usage count for blob ${blobId}:`, error);
              });
            });
          }

          // Save to localStorage
          saveDocumentToStorage(doc);

          // Load into page store
          loadDocumentToPageStore(doc);
          showsStored(doc);

          // Update metadata index
          const metadata = getDocumentMetadata(doc);

          set((state) => ({
            currentDocumentId: newId,
            currentDocumentName: doc.name,
            documents: {
              ...state.documents,
              [newId]: metadata,
            },
            isDirty: false,
            lastSavedAt: Date.now(),
          }));

          // Register in document registry
          useDocumentRegistry.getState().registerLocal(metadata);
          useDocumentRegistry.getState().setActiveDocument(newId);
          useDocumentRegistry.getState().setDocumentContent(newId, doc);

          // Save current document ID
          localStorage.setItem(STORAGE_KEYS.CURRENT_DOCUMENT, newId);

          // Show success notification
          import('./notificationStore').then(({ useNotificationStore }) => {
            useNotificationStore.getState().success(`Imported "${doc.name}"`);
          });

          return true;
        } catch (error) {
          console.error('Failed to import document:', error);
          // Show error notification
          import('./notificationStore').then(({ useNotificationStore }) => {
            const message = error instanceof Error ? error.message : 'Unknown error';
            useNotificationStore.getState().error(`Import failed: ${message}`);
          });
          return false;
        }
      },

      // Mark document as dirty. Once: every `set` writes the whole document
      // index to localStorage, and a drag calls this at each of its steps.
      markDirty: () => {
        if (!get().isDirty) set({ isDirty: true });
      },

      // Set auto-save
      setAutoSave: (enabled: boolean) => {
        set({ autoSaveEnabled: enabled });
      },

      // Get sorted document list
      getDocumentList: (): DocumentMetadata[] => {
        const docs = Object.values(get().documents);
        return docs.sort((a, b) => b.modifiedAt - a.modifiedAt);
      },

      // Check if document exists
      documentExists: (id: string): boolean => {
        return !!get().documents[id];
      },

      // Transfer a personal document to relay documents
      transferToRelay: (docId: string): boolean => {
        // Load the document
        const doc = loadDocumentFromStorage(docId);
        if (!doc) {
          console.warn(`Document ${docId} not found for transfer`);
          return false;
        }

        // Already a relay document
        if (doc.isRelayDocument) {
          console.warn(`Document ${docId} is already a relay document`);
          return false;
        }

        // Get current user for ownership
        const currentUser = useUserStore.getState().currentUser;

        // Update relay fields
        doc.isRelayDocument = true;
        if (currentUser?.id) {
          doc.ownerId = currentUser.id;
          doc.lastModifiedBy = currentUser.id;
        }
        // A name only, never the account id a nameless user has instead.
        const recordedName = recordableName(currentUser);
        if (recordedName) {
          doc.ownerName = recordedName;
          doc.lastModifiedByName = recordedName;
        }
        doc.modifiedAt = Date.now();

        // Save back to localStorage
        saveDocumentToStorage(doc);

        // Update metadata index
        const metadata = getDocumentMetadata(doc);
        set((state) => ({
          documents: {
            ...state.documents,
            [docId]: metadata,
          },
        }));

        // Push to the relay via REST — or cache + queue for replay when
        // offline so the edit isn't lost (JP-106).
        pushRelaySaveOrQueue(doc, 'createRelayDocument');

        return true;
      },

      // Transfer a relay document to personal documents
      transferToPersonal: (docId: string): boolean => {
        // Load the document
        const doc = loadDocumentFromStorage(docId);
        if (!doc) {
          console.warn(`Document ${docId} not found for transfer`);
          return false;
        }

        // Not a relay document
        if (!doc.isRelayDocument) {
          console.warn(`Document ${docId} is already a personal document`);
          return false;
        }

        // If connected to a relay, delete from the relay first.
        const relayDocs = useRelayDocumentStore.getState();
        if (relayDocs.authenticated && relayDocs.isRelayDocument(docId)) {
          relayDocs.deleteFromHost(docId).catch((error) => {
            console.error('Failed to delete relay document from server:', error);
          });
        }

        // Clear relay-specific fields
        doc.isRelayDocument = false;
        delete doc.ownerId;
        delete doc.ownerName;
        delete doc.lockedBy;
        delete doc.lockedByName;
        delete doc.lockedAt;
        delete doc.sharedWith;
        delete doc.lastModifiedBy;
        delete doc.lastModifiedByName;
        doc.modifiedAt = Date.now();

        // Local-only now: pending-sync markers are relay-handoff bookkeeping
        // with no remaining consumer for this doc (JP-423).
        usePendingSyncPages.getState().clearDoc(docId);

        // Save back to localStorage
        saveDocumentToStorage(doc);

        // Update metadata index
        const metadata = getDocumentMetadata(doc);
        set((state) => ({
          documents: {
            ...state.documents,
            [docId]: metadata,
          },
        }));

        return true;
      },

      // Create a new relay document with the given name. Wraps saveDocumentAs
      // and then marks the new doc as a relay doc + pushes it to the relay.
      // Awaits the relay push so callers can surface success/failure in the UI.
      createRelayDocumentAs: async (name: string) => {
        // Check the connection BEFORE creating anything. This used to save and
        // flag a local copy as a relay document first, then return "not
        // connected", leaving a local document that claimed to be a relay one
        // (DSK-195).
        //
        // The creation goes over REST, so the gate is the REST session (a valid
        // token), as for transfers (JP-211), not the live WebSocket: New leaves
        // the previous document's session first (DSK-192), which takes the
        // socket down while REST stays usable.
        if (!relaySessionUsable()) {
          return { ok: false, error: 'Not connected to a relay' };
        }
        if (!hasRelayDocumentProvider()) {
          return { ok: false, error: 'Not connected to your workspace' };
        }

        // Save locally first via the existing path (sets currentDocumentId).
        get().saveDocumentAs(name);

        const newId = get().currentDocumentId;
        if (!newId) {
          return { ok: false, error: 'Failed to create local document' };
        }

        const doc = loadDocumentFromStorage(newId);
        if (!doc) {
          return { ok: false, error: 'Local document went missing after save' };
        }

        // Mark as relay doc (mirrors transferToRelay's field set).
        const currentUser = useUserStore.getState().currentUser;
        doc.isRelayDocument = true;
        if (currentUser?.id) {
          doc.ownerId = currentUser.id;
          doc.lastModifiedBy = currentUser.id;
        }
        // A name only, never the account id a nameless user has instead.
        const recordedName = recordableName(currentUser);
        if (recordedName) {
          doc.ownerName = recordedName;
          doc.lastModifiedByName = recordedName;
        }
        doc.modifiedAt = Date.now();

        saveDocumentToStorage(doc);
        const metadata = getDocumentMetadata(doc);
        set((state) => ({
          documents: { ...state.documents, [newId]: metadata },
        }));

        const workspaceId = activeWorkspaceId();
        const answer = askWorkspaceFor(doc, workspaceId);
        // Asked, over the connection there was. The session brings its own, and
        // whatever is done in the document from here on goes into its Y.Doc. That
        // starts empty: what the document is sent with, the workspace puts into
        // its own, and the two together would have it twice.
        if (isBlank(doc)) startSessionOfNew(doc, (key, value) => writeMakingRoom(key, value, [newId]));
        try {
          await answer;
        } catch (err) {
          await goOnAsPersonal(newId, workspaceId);
          return { ok: false, error: err instanceof Error ? err.message : 'Unknown relay error' };
        }
        // Its session joins it now (`useCollaborationSync`), if that has begun and it's still open.
        if (isBeingMade(newId)) void finishMaking(newId);
        else await ensureCollabSessionForDoc(newId);
        return { ok: true, docId: newId };
      },

      newWorkspaceDocument: async () => {
        // Leave the previous document and start empty (DSK-192), then create
        // the empty document in the workspace and bind its own session.
        get().newDocument();
        return get().createRelayDocumentAs(UNTITLED_DOCUMENT_NAME);
      },

      // Rename a document by id (any document, active or not, local or relay).
      renameDocumentById: async (docId: string, newName: string) => {
        // Trash keeps the copy it took when the move began: a later name
        // would be lost with the document. So does a move elsewhere.
        const moving = whereMoving(docId);
        if (moving) return { ok: false, reason: moving };
        if (isMovingToTrash(docId)) return { ok: false, reason: 'moving-to-trash' };
        // Active doc takes the simpler path that also updates pageStore-driven
        // titles via the existing renameDocument action, which keeps to the
        // read-only gate.
        if (docId === get().currentDocumentId) {
          const refused = refusedByGate();
          if (refused) return refused;
          get().renameDocument(newName);
          return { ok: true };
        }

        if (isCalledByWorkspace(docId)) {
          return changeWorkspaceDetails(docId, { name: newName });
        }

        const doc = loadDocumentFromStorage(docId);
        if (!doc) {
          return { ok: false, reason: 'not-found' };
        }

        doc.name = newName;
        doc.modifiedAt = Date.now();
        saveDocumentToStorage(doc);

        // Update metadata + registry so the list reflects the rename immediately.
        const metadata = getDocumentMetadata(doc);
        set((state) => ({
          documents: { ...state.documents, [docId]: metadata },
        }));
        useDocumentRegistry.getState().updateRecord(docId, { name: newName });
        return { ok: true };
      },

      // Set a document's tags by id (any document, active or not, local or
      // relay). Tags are document content (JP-388): normalized on this write
      // seam, stored as an absent key when empty. For the active collab doc
      // the change rides the Y.Doc metadata map (peers adopt it, the relay
      // flatten persists it) instead of racing a REST save. An open relay doc
      // without a session REST-saves, with version conflicts surfaced as a
      // typed result.
      setDocumentTags: async (docId: string, tags: string[]) => {
        // As for a rename: the copy in Trash would lose them, and the open
        // document keeps to the read-only gate.
        const moving = whereMoving(docId);
        if (moving) return { ok: false, reason: moving };
        if (isMovingToTrash(docId)) return { ok: false, reason: 'moving-to-trash' };
        const refused = docId === get().currentDocumentId ? refusedByGate() : null;
        if (refused) return refused;
        const normalized = normalizeTags(tags);
        if (docId !== get().currentDocumentId && isCalledByWorkspace(docId)) {
          const shown = useDocumentRegistry.getState().getRecord(docId)?.tags;
          return tagsEqual(shown, normalized) ? { ok: true } : changeWorkspaceDetails(docId, { tags: normalized });
        }
        const doc = loadDocumentFromStorage(docId);
        if (!doc) {
          return { ok: false, reason: 'not-found' };
        }
        if (tagsEqual(doc.tags, normalized)) {
          return { ok: true };
        }

        if (normalized.length === 0) delete doc.tags;
        else doc.tags = normalized;
        stampChange(doc);
        saveDocumentToStorage(doc);

        // Update metadata + registry so chips/search reflect the edit immediately.
        const metadata = getDocumentMetadata(doc);
        set((state) => ({
          documents: { ...state.documents, [docId]: metadata },
        }));
        useDocumentRegistry.getState().updateRecord(docId, { tags: normalized });

        // Active collab content doc: the CRDT is the write path (REST content
        // saves are suppressed for collab docs) — push through the metadata map.
        if (docId === get().currentDocumentId && isCollabContentDoc(docId)) {
          useCollaborationStore.getState().syncDocumentTags(normalized);
          return { ok: true };
        }

        if (doc.isRelayDocument && !isBeingMade(docId) && isRelayAuthenticated()) {
          const relayDocStore = useRelayDocumentStore.getState();
          if (relayDocStore.authenticated) {
            try {
              await relayDocStore.saveToHost(withItsCollection(doc), doc.serverVersion);
            } catch (err) {
              if (err instanceof VersionConflictError) {
                return { ok: false, reason: 'version-conflict' };
              }
              const message = err instanceof Error ? err.message : 'Failed to save to relay';
              return { ok: false, reason: 'network-error', message };
            }
          }
        }

        return { ok: true };
      },

      // Load a remote document (from host) directly into the editor
      loadRemoteDocument: (doc: DiagramDocument) => {
        // A switch to another document: work waiting on the open one (a page
        // deletion's Undo window, DSK-260) finishes, and the open document is
        // saved, once, before anything else, as loadDocument does. Before the
        // refusals below: the outgoing document's save takes its room before
        // the incoming copy does, and nothing writes to storage between that
        // copy's store and the load. A refused switch so leaves the outgoing
        // document open with that work done and saved.
        //
        // The same document again (a reattach, a reload after an in-place
        // restore, Move to Personal of the open document): nothing switches.
        // The waiting work stays, and finishes against the fresh pages. Done
        // here, it was saved over the fresh copy, or lost when the fresh copy
        // replaced it.
        const reloading = get().currentDocumentId === doc.id;
        if (!reloading) runBeforeDocumentSwitch();
        flushAutoSaveNow();

        const onScreen = reloading && !get().relayDocContentPending;
        // Ensure relay document flag is set for documents loaded from host
        const docWithRelayFlag = {
          ...withNotesFromHere(doc, onScreen ? useWhiteboardStore.getState().getSnapshot() : undefined),
          isRelayDocument: true,
        };
        // Both stay in memory, and the document may be opened from either again.
        sawCopy(doc);
        sawCopy(docWithRelayFlag);

        // Refusals first, before anything moves: the version gate (JP-347,
        // DocumentVersionError), then the stored copy (DSK-315,
        // NoRoomToOpenError). Other paths read that copy as the document's
        // current content, so it can't open without one. Both are thrown: a
        // caller that opens a document to act on it next (Move to Personal, a
        // restore) has to stop, and each caller words the refusal. Storing
        // after loading the pages left them under the previous document's id
        // when the write threw, and the next save wrote them into it.
        const migrated = migrateDocument(docWithRelayFlag);
        try {
          saveDocumentToStorage(docWithRelayFlag);
        } catch (e) {
          console.error(`[persistence] No room to store ${docWithRelayFlag.id}; it stays closed:`, e);
          throw new NoRoomToOpenError(docWithRelayFlag.name);
        }

        loadMigratedDocumentToPageStore(migrated);
        // The work a reload keeps sees the fresh pages: a page waiting to be
        // deleted may be the one the fresh copy shows. Showing another page is
        // no edit: unsuppressed, it scheduled a save of the copy just loaded.
        if (reloading) withAutoSaveSuppressed(runAfterDocumentReload);

        // Update metadata index
        const metadata = getDocumentMetadata(docWithRelayFlag);

        set((state) => ({
          currentDocumentId: docWithRelayFlag.id,
          currentDocumentName: docWithRelayFlag.name,
          documents: {
            ...state.documents,
            [docWithRelayFlag.id]: metadata,
          },
          isDirty: false,
          lastSavedAt: docWithRelayFlag.modifiedAt,
          isAwaitingRelayLoad: false,
          relayDocContentPending: false,
        }));

        // Register in document registry
        // Note: For remote documents, the registry entry should already exist
        // from fetchDocumentList - we just set it as active and cache content
        const registry = useDocumentRegistry.getState();
        if (!registry.hasDocument(docWithRelayFlag.id)) {
          // Not listed yet. Never as a local document: that has no engine, and
          // no workspace to go by (DSK-320).
          const { host, user } = useConnectionStore.getState();
          registry.registerRemote(
            metadata,
            host?.address ?? 'unknown',
            getEffectivePermission(metadata, user?.id, user?.role),
            'synced',
          );
        }
        registry.setActiveDocument(docWithRelayFlag.id);
        registry.setDocumentContent(docWithRelayFlag.id, docWithRelayFlag);

        // Activate / switch the local CRDT engine to this relay document
        // (JP-108 step 3). No-op if it's already the active engine's doc — which
        // is the case on the on-connect reattach path (loading the doc that's
        // already the session target), so this won't tear down the provider
        // whose callback is driving the reattach.
        void ensureCollabSessionForDoc(docWithRelayFlag.id);

        // Save current document ID
        localStorage.setItem(STORAGE_KEYS.CURRENT_DOCUMENT, docWithRelayFlag.id);
      },

      loadExternalDocument: (doc, record) => {
        // Migration-gated like every load path (JP-347). Version errors
        // propagate: the guest shell renders them, since there is no
        // notification chrome yet at guest boot.
        loadDocumentToPageStore(doc);

        set({
          currentDocumentId: doc.id,
          currentDocumentName: doc.name,
          isDirty: false,
          // Autosave must never fire for a guest snapshot; the record is
          // read-only so edits can't occur, but belt-and-braces here costs
          // nothing and survives future read-only-bypass bugs.
          autoSaveEnabled: false,
        });

        const registry = useDocumentRegistry.getState();
        registry.registerExternal(record);
        registry.setActiveDocument(doc.id);
        registry.setDocumentContent(doc.id, doc);
      },

      // Reset to initial state
      reset: () => {
        set(initialState);
      },
    }),
    {
      name: STORAGE_KEYS.DOCUMENT_INDEX,
      // DSK-207: `autoSaveEnabled` is not persisted. A guest share load turns
      // it off for its read-only snapshot, and guest pages share the editor's
      // origin, so persisting it left every later editor session in that
      // browser without autosave — and without the close-tab flush, which goes
      // through the same switch. It was never a user setting.
      //
      // Deliberately NOT a version bump: code that predates a version can't
      // read it, and zustand then starts empty and writes the empty index back.
      // A rollback past a bump would wipe every local document index. Instead
      // the version stays 1 and `merge` takes only the index from storage, so
      // a browser that stored "off" recovers on its next load and older code
      // still reads what this writes.
      version: 1,
      storage: sharedIndex.storage,
      partialize: (state) => ({
        // Only the document index, never current-document state or the
        // autosave switch.
        documents: state.documents,
      }),
      merge: (persisted, current) => {
        const stored = persisted as { documents?: PersistenceState['documents']; autoSaveEnabled?: boolean } | null;
        if (stored?.autoSaveEnabled === false) {
          console.info('[persistence] ignored a stored "autosave off" in the document index (DSK-207)');
        }
        return { ...current, documents: stored?.documents ?? current.documents };
      },
    }
  )
);

sharedIndex.follow(usePersistenceStore, ({ documents }, { currentDocumentId: open, documents: here }) => {
  // The open document stays listed though another tab deleted it: its next save stores it again.
  const openHere = open ? here[open] : undefined;
  return { documents: open && openHere ? { [open]: openHere, ...documents } : documents };
});

/**
 * True when `docId` is a relay/cloud document. Classified by the durable
 * `isRelayDocument` metadata flag (primary — it survives a cold boot, whereas the
 * registry's `remote` entries hydrate asynchronously via `warmupCache`) or the
 * registry record type. Shared by `initializePersistence` and the boot
 * auto-sign-in (`restoreCloudSession`).
 */
export function isRelayDocId(docId: string | null): boolean {
  if (!docId) return false;
  return (
    usePersistenceStore.getState().documents[docId]?.isRelayDocument === true ||
    useDocumentRegistry.getState().entries[docId]?.record.type === 'remote'
  );
}

/** The last-opened document id persisted across restarts, or null. */
export function getLastOpenedDocId(): string | null {
  return localStorage.getItem(STORAGE_KEYS.CURRENT_DOCUMENT);
}

/**
 * Initialize persistence on app startup.
 * Loads the last opened document or creates a new one.
 * Also migrates existing documents to the document registry.
 */
export function initializePersistence(): void {
  const store = usePersistenceStore.getState();
  const registry = useDocumentRegistry.getState();

  // Migrate existing documents to registry (only local documents)
  const existingDocs = store.documents;
  for (const [id, metadata] of Object.entries(existingDocs)) {
    if (!registry.hasDocument(id) && !metadata.isRelayDocument) {
      registry.registerLocal(metadata);
    }
  }

  // Try to load the last opened document, unless it's another workspace's than
  // the one signed in to: switching closed it (DSK-320).
  const lastDocId = localStorage.getItem(STORAGE_KEYS.CURRENT_DOCUMENT);

  if (lastDocId && !belongsToAnotherWorkspace(lastDocId)) {
    // If the last doc is a relay document, don't fall back to a fresh local
    // doc when it can't be loaded (server may not be up yet). Instead, park
    // the selection and let the collab provider reattach on auth.
    const metadata = store.documents[lastDocId];
    const isRelayMetadata = metadata?.isRelayDocument === true;
    const isRelayRegistryEntry = registry.entries[lastDocId]?.record.type === 'remote';
    // (classification mirrors `isRelayDocId`; kept inline here for the name/metadata
    // lookups the branches below reuse.)

    if (store.documentExists(lastDocId)) {
      const success = store.loadDocument(lastDocId);
      if (success) {
        if (isRelayMetadata || isRelayRegistryEntry) {
          // Content WAS hydrated from local cache — keep the reattach hook
          // engaged for fresh server data, but saving is safe (offline edits
          // after reboot must persist), so content is not "pending".
          usePersistenceStore.setState({
            isAwaitingRelayLoad: true,
            relayDocContentPending: false,
          });
        }
        return;
      }
    }

    if (isRelayMetadata || isRelayRegistryEntry) {
      const name = metadata?.name ?? registry.entries[lastDocId]?.record.name ?? 'Relay Document';
      // Parked WITHOUT content (doc wasn't cached locally). Block saves until
      // real content arrives so we don't blank the relay doc (defect D).
      usePersistenceStore.setState({
        currentDocumentId: lastDocId,
        currentDocumentName: name,
        isDirty: false,
        lastSavedAt: null,
        isAwaitingRelayLoad: true,
        relayDocContentPending: true,
      });
      // It's the open document to the registry too, whose read-only gate took
      // it for a new, unsaved one: what was drawn on it was never saved.
      if (registry.hasDocument(lastDocId)) registry.setActiveDocument(lastDocId);
      // Bring up the local CRDT engine for the parked relay doc (JP-108 step 3).
      // If this device has persisted Y.Doc state in y-indexeddb (synced before,
      // but the localStorage cache was lost), the engine adopts it — recovering
      // offline content even without a connection. No-op without persisted
      // state until the provider attaches on connect.
      void ensureCollabSessionForDoc(lastDocId);
      return;
    }
  }

  // No last document or failed to load - create new document
  store.newDocument();
}

type DetailsResult =
  | { ok: true }
  | {
      ok: false;
      // `moving-to-…`: the document is on its way there; the last ones: the open
      // document can't be edited here (the read-only gate), for now or at all.
      reason: 'not-found' | 'version-conflict' | 'network-error' | 'moving-to-trash' | Moving | NotLiveReason | 'read-only';
      message?: string;
    };

/** The answer to a change of the open document's name or tags, when the read-only gate refuses it. */
function refusedByGate(): Extract<DetailsResult, { ok: false }> | null {
  const reason = activeDocReadOnlyReason();
  if (reason === null) return null;
  return { ok: false, reason: isNotLive(reason) ? reason : 'read-only' };
}

/** A document as this device keeps its own: without what only a relay sets. */
export function asLocalDocument(doc: DiagramDocument): DiagramDocument {
  const {
    isRelayDocument: _isRelay,
    serverVersion: _sv,
    lockedBy: _lb,
    lockedByName: _lbn,
    lockedAt: _la,
    ...rest
  } = doc;
  return { ...rest, isRelayDocument: false };
}

/** Whether a workspace has it, as far as this device knows. */
export function isWorkspaceDocument(docId: string): boolean {
  const record = useDocumentRegistry.getState().getRecord(docId);
  return (record && isSyncedDocument(record)) || loadDocumentFromStorage(docId)?.isRelayDocument === true;
}

/**
 * Whether the workspace has its name and tags. Not of one that it's only being
 * asked to make: those go there with everything else (`beingMade.ts`).
 */
function isCalledByWorkspace(docId: string): boolean {
  return isWorkspaceDocument(docId) && !(isBeingMade(docId) && useDocumentRegistry.getState().getRecord(docId)?.type === 'local');
}

/** The open document's id, if it's a workspace document. */
export function openWorkspaceDocumentId(): string | null {
  const docId = usePersistenceStore.getState().currentDocumentId;
  return docId && (isWorkspaceDocument(docId) || isCollabContentDoc(docId)) ? docId : null;
}

/**
 * Change the name or tags of a workspace document that isn't open here
 * (DSK-316). In the workspace, where only those change. Saving this device's
 * copy for it put back everything edited since the document was last open
 * here. Without the workspace, nothing changes.
 */
async function changeWorkspaceDetails(
  docId: string,
  details: { name?: string; tags?: string[] },
): Promise<DetailsResult> {
  const provider = relaySessionUsable() ? getDocProvider() : null;
  if (!provider?.setDocumentDetails) return { ok: false, reason: 'network-error' };

  // The list shows it at once, and the old ones again if it's refused.
  const registry = useDocumentRegistry.getState();
  const record = registry.getRecord(docId);
  registry.updateRecord(docId, details);
  try {
    await provider.setDocumentDetails(docId, details);
  } catch (err) {
    // Unless something newer arrived meanwhile.
    const shown = registry.getRecord(docId);
    if (record && details.name !== undefined && shown?.name === details.name) registry.updateRecord(docId, { name: record.name });
    if (record && details.tags && shown?.tags === details.tags) registry.updateRecord(docId, { tags: record.tags ?? [] });
    // A 404 that says nothing is from a relay too old to have this endpoint.
    const isGone = err instanceof RelayError && err.status === 404 && err.body !== undefined;
    return { ok: false, reason: isGone ? 'not-found' : 'network-error', message: String(err) };
  }

  // This device's copy, if it has one. Not its date: it's no newer than it was.
  const copy = loadDocumentFromStorage(docId);
  if (copy) {
    Object.assign(copy, details);
    if (copy.tags?.length === 0) delete copy.tags;
    saveDocumentToStorage(copy);
    usePersistenceStore.setState((state) => ({
      documents: { ...state.documents, [docId]: getDocumentMetadata(copy) },
    }));
  }
  return { ok: true };
}

/**
 * Apply a document name received over the collaboration channel (a remote
 * rename via the Y.Doc `metadata` map) to local state — WITHOUT writing back to
 * the relay or the Y.Doc, which would loop. Updates the active doc's display
 * name, the persisted document index, and the registry record. The cached doc
 * file is refreshed from the relay on the next full load. [CRDT-native rename]
 */
export function applyRemoteDocumentName(docId: string, name: string): void {
  if (!docId || typeof name !== 'string' || name.length === 0) return;
  const s = usePersistenceStore.getState();
  const isActive = s.currentDocumentId === docId;
  // Idempotent: skip if nothing would change (avoids churn from echoed updates).
  if (s.documents[docId]?.name === name && (!isActive || s.currentDocumentName === name)) {
    return;
  }
  usePersistenceStore.setState((prev) => {
    const meta = prev.documents[docId];
    return {
      ...(prev.currentDocumentId === docId ? { currentDocumentName: name } : {}),
      documents: meta ? { ...prev.documents, [docId]: { ...meta, name } } : prev.documents,
    };
  });
  useDocumentRegistry.getState().updateRecord(docId, { name });
}

/**
 * Adopt a peer's tag change from the collab metadata map (JP-388) — the tags
 * counterpart of {@link applyRemoteDocumentName}. Local-only write (index +
 * registry, no save/echo); the tags reach this device's stored copy on the
 * next save, and the relay copy via the flatten.
 */
export function applyRemoteDocumentTags(docId: string, tags: unknown): void {
  if (!docId || !Array.isArray(tags)) return;
  const next = tags.filter((t): t is string => typeof t === 'string');
  const s = usePersistenceStore.getState();
  // Idempotent: skip if nothing would change (avoids churn from echoed updates).
  if (tagsEqual(s.documents[docId]?.tags, next)) return;
  usePersistenceStore.setState((prev) => {
    const meta = prev.documents[docId];
    if (!meta) return prev;
    const nextMeta: DocumentMetadata = { ...meta };
    if (next.length === 0) delete nextMeta.tags;
    else nextMeta.tags = next;
    return { documents: { ...prev.documents, [docId]: nextMeta } };
  });
  useDocumentRegistry.getState().updateRecord(docId, { tags: next });
}

/**
 * Attempt to reload the relay document the user had open at startup, after
 * the collab connection has authenticated. Called from collaborationStore's
 * onAuthenticated hook. Safe to call repeatedly; no-op if not awaiting.
 */
export async function reattachAwaitingRelayDocument(): Promise<void> {
  const state = usePersistenceStore.getState();
  if (!state.isAwaitingRelayLoad || !state.currentDocumentId) return;
  const docId = state.currentDocumentId;
  const hydrated = state.relayDocContentPending !== true;

  // The views already follow the document's Y.Doc, since the relay was out of
  // reach at first (DSK-318). The sync brings the rest. The relay's copy would
  // replace the canvas, and what was drawn meanwhile isn't in it. Of a new
  // document (`beingMade.ts`) it has the blank one at most.
  const session = useCollaborationStore.getState();
  if (hydrated && (isBeingMade(docId) || (session.isAdopted && session.config?.documentId === docId))) {
    usePersistenceStore.setState({ isAwaitingRelayLoad: false });
    return;
  }
  // The workspace had lost it. If it's there again, what this device has is kept
  // apart before anything replaces it (`refusedDocument.ts`).
  if (hydrated && waitsToBeJoined() && session.config?.documentId === docId) return;

  // If the locally-loaded copy has unsynced offline edits queued for replay,
  // do NOT overwrite the editor with the relay/server copy (JP-106): that
  // copy predates the offline edits, so loadRemoteDocument would clobber the
  // page store *and* localStorage and the edits would flicker out and revert.
  // Keep the local edits — already hydrated and queued — and let the sync
  // queue push them to the relay. Just disengage the reattach hook.
  if (hydrated && getSyncStateManager().hasPendingChanges(docId)) {
    usePersistenceStore.setState({ isAwaitingRelayLoad: false });
    return;
  }

  try {
    // Without any content yet, this device's copy beats none, however old.
    const doc = await useRelayDocumentStore.getState().loadRelayDocument(docId, { orCopyHere: !hydrated });
    // Whatever was opened meanwhile, or made with New, stays.
    if (usePersistenceStore.getState().currentDocumentId !== docId) return;

    // JP-127: a save can fail or be interrupted (a stalled upload, a dropped
    // non-"Not connected" error) without ever reaching the durable sync queue,
    // so `hasPendingChanges` was false above. But the locally-stored copy is
    // still *newer* than the relay's and holds the unsynced edit (e.g. a
    // just-added file). Overwriting it with the older relay copy is exactly the
    // rollback/data-loss the user hit. When local is newer, keep it and queue a
    // replay (carrying pinned blob refs) instead of clobbering.
    if (hydrated) {
      const local = loadDocumentFromStorage(docId);
      if (local?.isRelayDocument && local.modifiedAt > doc.modifiedAt) {
        const connected = useConnectionStore.getState().host?.address;
        const home = resolveHomeRelayId(docId) ?? connected ?? 'unknown';
        const pinned: DiagramDocument = {
          ...local,
          blobReferences: collectBlobReferences(local),
        };
        void RelayDocumentCache.put(pinned, home, activeWorkspaceId()).catch((e) =>
          console.error('[persistence] Failed to re-cache newer local copy:', e),
        );
        // JP-108: for a collab-session doc the relay owns content — don't queue
        // an LWW replay (it would clobber the CRDT merge and bump serverVersion,
        // stranding the relay's binary Y.Doc). Keep the cached local copy; the
        // CRDT sync handshake reconciles. (Non-collab docs keep the JP-127 net.)
        if (!isCollabContentDoc(docId)) {
          getSyncStateManager().queueSave(pinned, home);
          // Push promptly rather than waiting for the next reconnect; the
          // host-queue processor is guarded against concurrent runs.
          if (home === connected) {
            void getSyncStateManager().processQueueForHost(home).catch(() => {});
          }
          console.warn(
            `[persistence] Local copy of ${docId} is newer than the relay copy ` +
              '(unsynced edit) — keeping it and queuing a replay instead of ' +
              'overwriting with the older relay copy (JP-127).',
          );
        }
        usePersistenceStore.setState({ isAwaitingRelayLoad: false });
        return;
      }
    }

    usePersistenceStore.getState().loadRemoteDocument(doc);
  } catch (error) {
    // Refused before anything moved. Said once per document: the reattach runs
    // again at every reconnect, and the document stays as it is meanwhile.
    if (error instanceof NoRoomToOpenError || error instanceof DocumentVersionError) {
      if (!toldOfRefusedReattach.has(docId)) {
        toldOfRefusedReattach.add(docId);
        useNotificationStore
          .getState()
          .error(
            !hydrated
              ? error.message
              : error instanceof NoRoomToOpenError
                ? `No room in this browser’s storage for the latest copy of “${error.documentName}”, so this ` +
                  'device shows the copy it had. Settings → Storage shows what uses the space.'
                : `A newer version of DocuShark saved “${usePersistenceStore.getState().currentDocumentName}”, so ` +
                  'this device shows the copy it had. Update DocuShark to see the latest.',
          );
      }
      return;
    }
    console.warn('[persistence] Failed to reattach relay document on auth:', error);
  }
}

/** Documents whose reattach was refused, and the user told: once per document (reattachAwaitingRelayDocument). */
const toldOfRefusedReattach = new Set<string>();

/**
 * On relay (re)connect, push the open relay doc if it has unsynced in-session
 * edits — so a save fires on connect, not only on the next edit (JP-106
 * follow-up). Version-checked against the known `serverVersion` so a
 * concurrent server edit surfaces a conflict toast instead of being silently
 * clobbered. Docs with edits already in the durable sync queue are left to
 * the queue's reconnect replay (the single writer for those), and a clean
 * doc is a no-op. Called from collaborationStore's onAuthenticated hook.
 */
/**
 * On reconnect, re-push the active collab doc's blob bytes (JP-237). The collab
 * branch of `pushRelaySaveOrQueue` skips blob uploads while offline, so a file
 * added offline never reached the relay; this re-runs the (server-deduped) upload
 * once authenticated so it lands without needing a further edit. No-op for
 * non-collab docs (their bytes ride the REST save), when still offline, and for
 * one the relay refused.
 */
export async function uploadCollabBlobsOnConnect(): Promise<void> {
  const ps = usePersistenceStore.getState();
  const docId = ps.currentDocumentId;
  if (!docId || !isCollabContentDoc(docId) || !isRelayAuthenticated()) return;
  if (useCollaborationStore.getState().joinRefusal !== null) return;

  const existing = loadDocumentFromStorage(docId);
  if (!existing?.isRelayDocument) return;

  try {
    await useRelayDocumentStore.getState().uploadCollabBlobs(existing);
  } catch (err) {
    console.warn('[persistenceStore] on-connect collab blob upload failed:', err);
  }
}

export async function syncCurrentDocToRelayOnConnect(): Promise<void> {
  const ps = usePersistenceStore.getState();
  const docId = ps.currentDocumentId;
  if (!docId || ps.relayDocContentPending) return;

  // JP-108: a doc in an active collab session is relay-owned — the WS sync
  // handshake reconciles its content on reconnect. A REST push here would
  // clobber the merge and bump serverVersion (stranding the binary Y.Doc).
  if (isCollabContentDoc(docId)) return;

  // The durable queue owns docs with queued offline edits — it auto-replays
  // on reconnect, so don't double-write them here (a second unversioned write
  // could clobber a freshly-pushed copy).
  if (getSyncStateManager().hasPendingChanges(docId)) return;
  if (!ps.isDirty) return;

  const existing = loadDocumentFromStorage(docId);
  if (!existing?.isRelayDocument) return;

  // Only push the current doc to the relay we just connected to if that relay
  // is the doc's home (JP-117). If it belongs elsewhere, leave it to the
  // durable queue, which is tagged with — and only replays under — its home
  // relay; pushing here would write it to the wrong relay.
  const home = resolveHomeRelayId(docId);
  const connected = useConnectionStore.getState().host?.address;
  if (connected !== undefined && home !== undefined && home !== connected) return;

  const relayStore = useRelayDocumentStore.getState();
  if (!relayStore.authenticated) return;

  // Serialize the freshest in-memory state, carrying the known server version
  // for the conflict check.
  let doc: DiagramDocument;
  try {
    doc = createDocumentFromPageStore(docId, ps.currentDocumentName, existing);
  } catch {
    return; // integrity guard — never push a corrupt snapshot
  }

  const sentAt = saveStamp();
  try {
    await relayStore.saveToHost(doc, existing.serverVersion);
    saveDocumentToStorage(doc);
    usePersistenceStore.setState({ isDirty: false, lastSavedAt: Date.now() });
  } catch (err) {
    // As for any save: sent before this device settled the document's
    // deletion, it carries nothing Trash lacks (DSK-315).
    if (deletionSettledAfter(docId, sentAt)) return;
    if (err instanceof VersionConflictError) {
      useNotificationStore
        .getState()
        .warning(
          'This document changed on the relay while you were away — your local ' +
            'edits were not pushed to avoid overwriting them. Reopen the document to merge.',
        );
      return;
    }
    // Transient failure — don't drop the edit (JP-127). Cache + queue under the
    // doc's home relay (pinning refs) so it replays instead of being lost; the
    // doc also stays `isDirty` so it's retried on the next reconnect.
    const homeRelay = home ?? connected ?? 'unknown';
    const pinned: DiagramDocument = { ...doc, blobReferences: collectBlobReferences(doc) };
    void RelayDocumentCache.put(pinned, homeRelay, activeWorkspaceId()).catch(() => {});
    getSyncStateManager().queueSave(pinned, homeRelay);
    console.warn('[persistence] on-connect relay sync failed; queued for replay:', err);
  }
}

/**
 * Put a copy of a document back into the workspace, which lists it at `version`
 * and has lost its content (`putCopyBack.ts`). False when the workspace has
 * another version by now: another device was faster. The text of the pages in
 * `textFollows` is left to the next sync.
 */
export async function putBackOnHost(
  copy: DiagramDocument,
  version: number,
  textFollows: ReadonlySet<string>,
): Promise<boolean> {
  const { saveToHost } = useRelayDocumentStore.getState();
  // As every whole save: `pushRelaySaveOrQueue` says why.
  const doc = withItsCollection({ ...copy, blobReferences: collectBlobReferences(copy) });
  try {
    await saveToHost(doc, version, { textFollows });
  } catch (error) {
    if (!(error instanceof VersionConflictError)) throw error;
    // Live with the other copy by now, maybe: the news of that can be quicker than this answer.
    if (isInStep(doc.id)) useDocumentRegistry.getState().setSyncState(doc.id, 'synced');
    return false;
  }
  forgetRefusedSave(doc.id, doc.modifiedAt);
  try {
    // The news of this save can be quicker than its answer. Live by then, it may have been changed since.
    if (!isInStep(doc.id)) saveDocumentToStorage({ ...doc, upToDateAt: doc.modifiedAt });
    // The editor has its content, wherever that came from, so it can be saved from here on.
    if (usePersistenceStore.getState().currentDocumentId === doc.id) usePersistenceStore.setState({ relayDocContentPending: false });
  } catch (error) {
    // No room for it here. The workspace has it.
    console.warn('[persistence] the copy put back could not be stored here:', error);
  }
  return true;
}

/**
 * Download the current document as a JSON file.
 */
export function downloadDocument(filename?: string): void {
  const store = usePersistenceStore.getState();
  const json = store.exportJSON();
  const name = filename ?? `${store.currentDocumentName}.json`;

  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Upload and import a document from a JSON file.
 * Returns a promise that resolves to true if successful.
 */
export function uploadDocument(): Promise<boolean> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';

    input.onchange = (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) {
        resolve(false);
        return;
      }

      const reader = new FileReader();
      reader.onload = () => {
        const json = reader.result as string;
        const success = usePersistenceStore.getState().importJSON(json);
        resolve(success);
      };
      reader.onerror = () => {
        console.error('Failed to read file');
        resolve(false);
      };
      reader.readAsText(file);
    };

    input.click();
  });
}

// DSK-192: the collab sync layer checks every store→CRDT write against the
// document that is actually open, and drops writes aimed at a stale session.
registerOpenDocumentIdSource(() => usePersistenceStore.getState().currentDocumentId);
