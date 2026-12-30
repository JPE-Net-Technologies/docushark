/**
 * Relay Document Store
 *
 * Manages documents fetched from a relay server. Works alongside
 * persistenceStore which handles local documents.
 *
 * Relay documents are stored on the relay and synced to clients;
 * this store maintains the client-side view.
 *
 * Phase 14.1: Updated to work with UnifiedSyncProvider.
 * Phase 14.9.2: Added persistent offline cache support.
 * Phase 20.3 Slice B: Renamed from `teamDocumentStore` (JP-290 finished the tail).
 */

import { create } from 'zustand';
import { getDocumentMetadata, type DocumentMetadata, type DiagramDocument } from '../types/Document';
import type { DocEvent } from '../collaboration/protocol';
import { webClient } from '../api/webClient';
import { useDocumentRegistry } from './documentRegistry';
import { useConnectionStore, useRelaySessionUsable } from './connectionStore';
import { useUserStore } from './userStore';
import { isCachedDocument, isRemoteDocument, type Permission } from '../types/DocumentRegistry';
import {
  bundleDocumentWithAssets,
  collectBlobReferences,
  deriveBlobReferences,
  extractAssetsFromBundle,
  hasBlobReferences,
  hasEmbeddedAssets,
} from '../storage/AssetBundler';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { AssetUploadError } from '../services/transferErrors';
import { activeWorkspaceId } from './activeWorkspace';
import { isBeingMade } from './beingMade';
import { belongsToAnotherWorkspace, tokenWorkspaceId } from './documentWorkspace';
import { registerBlobDownloader } from '../storage/blobResolver';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { isCollabContentDoc, useCollaborationStore } from '../collaboration/collaborationStore';
import { finishMakingAll } from '../collaboration/finishMaking';
import { flushAutoSaveNow } from './autoSaveGuard';
import {
  createDocumentFromPageStore,
  deleteDocumentFromStorage,
  loadDocumentFromStorage,
  usePersistenceStore,
  withNotesFromHere,
  writeMakingRoom,
} from './persistenceStore';
import { usePendingSyncPages } from './pendingSyncPages';
import { serializeDocForRest } from './serializeDocForRest';
import { useNotificationStore } from './notificationStore';
import { useTrashStore } from './trashStore';
import { getTrashItem, getTrashItems, type TrashOrigin } from '../storage/TrashStorage';
import type { BlobSyncProgress, BlobSyncResult, BlobUploadOptions } from '../collaboration/BlobSyncService';
import { RelayError } from '../api/relayClient';
import type {
  RecoveryListing,
  RelayCollectionDef,
  RelayStyleProfileDef,
  RelayUsage,
  RestoreRecoveryAck,
} from '../api/relayClient';
import { useUploadStatusStore } from './uploadStatusStore';
import { setMovingToTrash } from './movingToTrash';
import { forgetKeptFiles } from './keptFiles';
import { sawCopy, sawWorkspaceCopy } from './notesElsewhere';
import { forgetRefusedSaves, hasRefusedSaveMark, holdsRefusedSave } from './refusedSaves';
import { handedOver } from './handedOver';
import { collectionsAsked, collectionsNotRead } from './workspaceCollections';

/**
 * The editor's mirror of the relay's document authorization (JP-458).
 *
 * The relay is the authority — `permissions::resolve` in
 * `relay/src/server/permissions.rs`. This exists so the UI can predict what the
 * server will allow (which actions to offer, whether to open read-only) without
 * a round trip. It must not be more permissive than the relay, or the editor
 * offers actions that fail.
 *
 * The two are pinned together by a shared table,
 * `relay/tests/fixtures/permission-matrix.json`, which both this function's
 * test and the Rust resolver's test read. Before that existed the two had
 * silently diverged in both directions: this function fell through to
 * `'viewer'` where the relay returns none, and it granted on `userRole ===
 * 'admin'`, a value the relay never sends.
 *
 * Sources are applied in the relay's order — highest grant wins, then the
 * workspace-viewer cap clamps.
 */
export function getEffectivePermission(
  doc: DocumentMetadata,
  userId: string | undefined,
  userRole: string | undefined
): Permission {
  // Identity not loaded. The user is known whenever a session holds a token:
  // a socket session sets it from its AUTH response, a REST-only one from the
  // token itself (`standUpRestProvider`), and leaving a document keeps it
  // (DSK-19, pinned by ownedDocumentsKeepTheirActions.test.ts). What remains is
  // a token the editor can't read a subject from (not a relay JWT), or a caller
  // that lists before any session exists; these floors are the safety net.
  //
  // Resolving to 'none' in that window would mark every document inaccessible
  // and flip the editor read-only. The relay has already filtered its listing
  // to documents this token may read, so presence in the list is itself
  // evidence of at least read access; an unowned document keeps the same
  // Editor grant the relay's legacy carve-out gives it. Both are floors — the
  // real level is computed as soon as identity arrives.
  if (!userId) return doc.ownerId ? 'viewer' : 'editor';

  const role = normalizeWorkspaceRole(userRole);
  let granted: Permission = 'none';

  // The document's owner.
  if (doc.ownerId === userId) granted = maxPermission(granted, 'owner');

  // Workspace owners manage every document in the workspace — the inheritance
  // the access panel draws as "via workspace".
  if (role === 'owner') granted = maxPermission(granted, 'owner');

  // Legacy documents with no recorded owner stay workspace-visible. The relay
  // stamps an owner on every write now, so this set drains; until it does, an
  // unowned document must not read as inaccessible.
  if (!doc.ownerId) granted = maxPermission(granted, 'editor');

  // Explicit per-document shares.
  if (doc.sharedWith) {
    for (const share of doc.sharedWith) {
      if (share.userId !== userId) continue;
      if (share.permission === 'edit') granted = maxPermission(granted, 'editor');
      if (share.permission === 'view') granted = maxPermission(granted, 'viewer');
    }
  }

  // The workspace viewer role is a ceiling: a share cannot promote a read-only
  // member to a writer.
  if (role === 'viewer') return minPermission(granted, 'viewer');

  return granted;
}

/** Rank for comparing permissions; higher is more privileged. */
const PERMISSION_RANK: Record<Permission, number> = {
  none: 0,
  viewer: 1,
  editor: 2,
  owner: 3,
};

function maxPermission(a: Permission, b: Permission): Permission {
  return PERMISSION_RANK[a] >= PERMISSION_RANK[b] ? a : b;
}

function minPermission(a: Permission, b: Permission): Permission {
  return PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b;
}

/**
 * The workspace role as the relay spells it (`WorkspaceRole::as_str`).
 *
 * `'admin'` is accepted as a legacy alias for `'owner'`: it is the value the
 * client used to test for, and tolerating it means this can ship independently
 * of the relay change rather than depending on deploy order.
 */
function normalizeWorkspaceRole(role: string | undefined): 'owner' | 'member' | 'viewer' | null {
  switch (role) {
    case 'owner':
    case 'admin':
      return 'owner';
    case 'member':
    case 'user':
      return 'member';
    case 'viewer':
      return 'viewer';
    default:
      return null;
  }
}

/** Relay document store state */
interface RelayDocumentState {
  /** Relay documents from host (metadata only until loaded) */
  relayDocuments: Record<string, DocumentMetadata>;

  /** Currently loading document IDs */
  loadingDocs: Set<string>;

  /** Cached full documents (for quick switching) */
  documentCache: Record<string, DiagramDocument>;

  /** Connection status to host */
  hostConnected: boolean;

  /** Whether authenticated with host */
  authenticated: boolean;

  /** Last sync timestamp */
  lastSyncAt: number | null;

  /** Error state */
  error: string | null;

  /** Loading state for document list */
  isLoadingList: boolean;
}

/**
 * Provider interface that the store calls for CRUD. As of 20.3 Slice E.2
 * this is satisfied by `RestDocumentProvider` wrapping `RelayClient`;
 * the legacy WS-multiplexed implementation on `UnifiedSyncProvider`
 * stays in place but is no longer wired in here.
 */
/**
 * Thrown by `loadRelayDocument` when a relay doc can't be opened because we're
 * offline and it was never cached (not "made available offline"). Typed so the
 * open path can show a specific "not available offline" message rather than a
 * generic failure.
 */
export class RelayDocumentUnavailableOfflineError extends Error {
  constructor(public readonly docId: string) {
    super('Document is not available offline');
    this.name = 'RelayDocumentUnavailableOfflineError';
  }
}

/**
 * Thrown when the relay refuses a document the caller used to be able to open
 * (JP-459) — a share revoked, or ownership transferred away. Distinct from the
 * offline error because the remedy is different: waiting won't help, and the
 * document has been removed from the browser rather than left looking stale.
 */
export class RelayDocumentAccessRevokedError extends Error {
  constructor(public readonly docId: string) {
    super('You no longer have access to this document');
    this.name = 'RelayDocumentAccessRevokedError';
  }
}

/** Why the relay refuses a document's saves for good. */
export type RefusalReason = 'access-revoked' | 'deleted';

/**
 * The copy of a document's work to keep when the relay refuses it for good. The
 * offline cache comes first: an offline edit is cached in full before its save
 * is queued. Without it, the newer of the in-memory copy and the queued save's
 * body. The queued body withholds the text of pages created offline in a shared
 * document (`serializeDocForRest`), so it's taken only when it's newer.
 */
/**
 * Writes a stranded document's Trash copy, letting other workspace copies go to
 * make room: its own copy is often the only one left, and stays (DSK-315).
 */
function strandWriter(docId: string): (key: string, value: string) => boolean {
  return (key, value) => writeMakingRoom(key, value, [docId]);
}

/**
 * Put a workspace document's copy in Trash, with the whiteboard notes this
 * device has for it. They don't sync, so a copy from elsewhere can be without
 * them, and the stored copy that has them goes next (`dropStoredCopy`). False
 * when Trash has no room.
 */
function strandCopy(copy: DiagramDocument, origin: TrashOrigin, ...options: [{ pending: boolean }?]): boolean {
  return useTrashStore.getState().trashStranded(withNotesFromHere(copy), origin, strandWriter(copy.id), ...options);
}

/**
 * The stored copy, when it holds a save the workspace refused for good
 * (`refusedSaves.ts`): it is the one to keep in Trash, whatever a copy from
 * elsewhere's time, since no other copy has that work. Only a mark that can be
 * read says so: unreadable marks say nothing of this document, so the newer
 * copy goes to Trash, and `dropStoredCopy` keeps the stored one all the same.
 */
function refusedCopyOf(docId: string, stored: DiagramDocument | null): DiagramDocument | null {
  return stored?.isRelayDocument && hasRefusedSaveMark(docId) ? stored : null;
}

/**
 * The copy Trash took for a document, and whether it holds everything the
 * stored copy does: it is the stored copy, or the editor's own, which the
 * stored copy was saved from (DSK-315).
 */
export interface KeptCopy {
  copy: DiagramDocument;
  holdsStored: boolean;
}

/** How `deleteFromHost` treats this device once the workspace deleted the document. */
export interface DeleteFromHostOptions {
  /** What Trash took for it: the stored copy stays when it holds more (`dropStoredCopy`). */
  kept?: KeptCopy;
  /**
   * Leave the document if it's open, before its stored copy goes. Whoever
   * deletes it from here passes it.
   */
  leaveOpenDocument?: boolean;
  /**
   * It's moving to Personal, and this device has all of it. One that is gone
   * already counts as deleted. And its published link is turned off last, not
   * first: a move that the workspace refuses leaves the document as it was.
   */
  movingToPersonal?: boolean;
}

/**
 * Leave a deleted document when it's open, without saving it on the way out:
 * with its stored copy going, a save would write it back as a personal
 * document. The relay's notice of the delete, which would leave it otherwise,
 * never comes to a session without a socket (DSK-292).
 */
function leaveDeletedDocument(docId: string): void {
  if (usePersistenceStore.getState().currentDocumentId !== docId) return;
  useCollaborationStore.getState().leaveDocument();
  usePersistenceStore.getState().newDocument(undefined, { discardOpen: true });
}

/**
 * The open document as the editor holds it, for a copy of it when its last save
 * didn't reach storage (a full storage refused it, DSK-315): no stored copy
 * has that work. Null when it isn't open, or can't be read whole.
 */
export function editorCopy(docId: string): DiagramDocument | null {
  const state = usePersistenceStore.getState();
  if (state.currentDocumentId !== docId || state.relayDocContentPending) return null;
  try {
    const base = loadDocumentFromStorage(docId) ?? (state.documents[docId] as DiagramDocument | undefined);
    const doc = createDocumentFromPageStore(docId, state.currentDocumentName, base);
    doc.isRelayDocument = true;
    doc.blobReferences = deriveBlobReferences(doc);
    return doc;
  } catch {
    return null;
  }
}

/** The workspace already deleted the document (a tombstone answers 410). */
function deletedAlready(error: unknown): boolean {
  return error instanceof RelayError && error.status === 410;
}

/**
 * The order of saves and settled deletions on this device (DSK-315): a save
 * stamped before a deletion's settle was sent before it. A counter, not the
 * clock, which can be set back between the two.
 */
let lastStamp = 0;
export function saveStamp(): number {
  lastStamp += 1;
  return lastStamp;
}

/**
 * When this device settled each document's deletion (DSK-315): deleted it in
 * the workspace, or put it in Trash once the workspace refused it, with
 * nothing newer left stored than the copy Trash took. A save sent before then
 * carries nothing Trash lacks, whatever its answer: it isn't queued, and a
 * replay of one is dropped. Queued, it brought the document back into Trash,
 * even after Empty Trash or Delete permanently. A save sent later is handled
 * as any other: the id may have come back (a restore of the original) and
 * gone again. In memory: such an answer comes within the session.
 */
const settledDeletions = new Map<string, number>();

function settleDeletion(docId: string): void {
  settledDeletions.set(docId, saveStamp());
}

/**
 * Settle a deletion unless a stored copy newer than Trash's (`kept`) stays:
 * work saved after Trash took its copy. Its save's answer must still reach
 * Trash, through the queue, so nothing settles (DSK-315).
 */
function settleUnlessNewerStored(docId: string, kept: DiagramDocument | undefined): void {
  const left = loadDocumentFromStorage(docId);
  if (kept && left?.isRelayDocument && left.modifiedAt > kept.modifiedAt) return;
  settleDeletion(docId);
}

/** Whether this device settled the document's deletion after a save stamped `sentAt` (DSK-315). */
export function deletionSettledAfter(docId: string, sentAt: number): boolean {
  const at = settledDeletions.get(docId);
  return at !== undefined && sentAt < at;
}

/**
 * Moves to Trash on their way, by document (DSK-315). A second Move to Trash
 * of the same document (a second click, the bulk action) waits for the first,
 * rather than writing its own copy over the first's.
 */
const movesToTrash = new Map<string, Promise<void>>();

/** How long a delete waits for its share link's revoke, which is best-effort. */
const SHARE_LINK_REVOKE_WAIT_MS = 10_000;

/** `promise`, or a rejection once `ms` have passed. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Move to Trash refused: Trash had no room for the copy, so nothing was deleted. */
export class NoRoomInTrashError extends Error {
  constructor(name: string) {
    super(`No room in Trash for “${name}”`);
    this.name = 'NoRoomInTrashError';
  }
}

/**
 * Remove a workspace document's stored copy, and its index entry, once nothing
 * needs it. Nothing lists the copy of a document that has gone, so nothing else
 * would ever remove it, and a full storage keeps copies nothing lists (DSK-315).
 * With `kept`, what Trash took, the stored copy stays when it is newer, or when
 * it holds a refused save and isn't the copy Trash took: no other copy has that
 * work. Without it, the document was deleted on purpose and its copy goes. A
 * personal document with the same id (an earlier version's Move to Personal)
 * keeps its copy.
 */
function dropStoredCopy(docId: string, kept?: KeptCopy): void {
  const stored = loadDocumentFromStorage(docId);
  if (!stored?.isRelayDocument) {
    // No workspace copy here for a mark to keep.
    forgetRefusedSaves([docId]);
    return;
  }
  if (kept) {
    if (!(stored.modifiedAt <= kept.copy.modifiedAt)) return;
    if (!kept.holdsStored && holdsRefusedSave(docId)) return;
  }
  deleteDocumentFromStorage(docId);
  usePersistenceStore.setState(({ documents }) => {
    if (!(docId in documents)) return {};
    const { [docId]: _gone, ...rest } = documents;
    return { documents: rest };
  });
  forgetRefusedSaves([docId]);
}

/** Trash couldn't take a copy: say so, and that it stays where it is. */
function reportNoRoomInTrash(name: string): void {
  useNotificationStore
    .getState()
    .error(
      `There’s no room on this device to keep “${name}” in Trash. It stays here as it is; free some space (Storage), and it moves to Trash the next time the workspace is checked.`,
      { category: 'permanent' },
    );
}

function keepableCopy(
  cached: DiagramDocument | null,
  inMemory: DiagramDocument | null,
  queued: DiagramDocument | null,
): DiagramDocument | null {
  if (cached) return cached;
  if (inMemory && queued) return queued.modifiedAt > inMemory.modifiedAt ? queued : inMemory;
  return inMemory ?? queued;
}

/**
 * Keep the unsynced work on a document the relay now refuses for good: access
 * revoked (403, DSK-13), or the document deleted, or replaced by a restored
 * version, elsewhere (410, DSK-282). Its newest copy goes to Trash as a stranded
 * document, the same place `strandOrDemoteDeletedDoc` puts one. Restoring it
 * there makes a personal copy under a new id (`trashStore.asPersonalCopy`), so
 * it never collides with the workspace's copy it came from. Then the document's
 * queued saves are dropped, since every replay would be refused, and its
 * bookkeeping and offline cache go, so a later list refresh can't strand an
 * older snapshot over this one (Trash is keyed by document id).
 *
 * The copy is picked by `keepableCopy`. When only the queued body is left, the
 * document went before its saves were dealt with (until DSK-282 a document
 * deleted elsewhere went to Trash and left its saves queued). Then the body goes
 * to Trash only if Trash holds nothing as new, and the saves go either way.
 *
 * A document the registry holds as local is the user's own and never moves:
 * the open copy of a revoked document is demoted to a local document under the
 * same id. Only its stale workspace saves are dropped, since they can only be
 * refused, and the local document already holds what they carried.
 *
 * Returns false, changing nothing, when no readable copy exists. When Trash has
 * no room for the copy, nothing changes either, and it says so: true, since the
 * work is kept where it is, for the next refusal to try again (DSK-315).
 */
export async function strandRefusedWork(
  docId: string,
  reason: RefusalReason = 'access-revoked',
): Promise<boolean> {
  const registry = useDocumentRegistry.getState();
  const sync = getSyncStateManager();
  if (registry.isLocalDocument(docId)) {
    sync.discardPending(docId);
    return true;
  }
  const workspaceId = activeWorkspaceId();
  const meta = useRelayDocumentStore.getState().relayDocuments[docId];
  const cached = await RelayDocumentCache.get(workspaceId, docId).catch(() => null);
  const inMemory =
    useRelayDocumentStore.getState().documentCache[docId] ?? registry.getDocumentContent(docId) ?? null;
  const refused = refusedCopyOf(docId, loadDocumentFromStorage(docId));
  const copy = refused ?? keepableCopy(cached, inMemory, sync.pendingDocument(docId) ?? null);
  if (!copy) return false;

  if (!cached && !inMemory) {
    const trashed = getTrashItem(docId);
    if (trashed && trashed.originalMetadata.modifiedAt >= copy.modifiedAt) {
      sync.discardPending(docId);
      return true;
    }
  }

  const origin: TrashOrigin = { relayId: useConnectionStore.getState().host?.address ?? 'unknown' };
  if (meta?.ownerId) origin.ownerId = meta.ownerId;
  if (meta?.modifiedAt) origin.lastSyncedAt = meta.modifiedAt;
  if (!strandCopy(copy, origin)) {
    // The work stays where it is, queued, cached and stored, and the next
    // refusal tries again: losing access isn't a reason to lose it (DSK-315).
    reportNoRoomInTrash(copy.name);
    return true;
  }
  dropStoredCopy(docId, { copy, holdsStored: copy === refused });
  sync.discardPending(docId);
  registry.removeDocument(docId);
  useRelayDocumentStore.setState((state) => {
    const { [docId]: _dropped, ...documentCache } = state.documentCache;
    const { [docId]: _meta, ...relayDocuments } = state.relayDocuments;
    return { documentCache, relayDocuments };
  });
  await RelayDocumentCache.remove(workspaceId, docId).catch(() => {
    /* best-effort: Trash holds the copy now */
  });
  useNotificationStore
    .getState()
    .info(
      reason === 'deleted'
        ? `“${copy.name}” was deleted, or replaced by a restored version. Your unsaved changes are in Trash, where you can restore them as a personal copy.`
        : `You no longer have access to “${copy.name}”. Your unsaved changes are in Trash, where you can restore them as a personal copy.`,
    );
  return true;
}

/**
 * A queued save's replay failed. The offline queue's provider calls this,
 * wired in App.tsx, which keeps the REST push itself (JP-423's write boundary).
 *
 * Two answers mean no replay can ever succeed, so the work goes to Trash and
 * the saves are dropped:
 *  - 403: the workspace now refuses the document (DSK-13). This is the common
 *    way to meet a revocation with unsynced work: the edits made the offline
 *    copy fresher than anything the server lists, so opening the document
 *    serves that copy and never sees the 403.
 *  - 410: the document was deleted, or replaced by a restored version,
 *    elsewhere (DSK-282). Saves queued while signed out or offline meet it
 *    here, and were replayed on every reconnect, for ever.
 *
 * An open document is left to the collaboration layer, which demotes or
 * strands it itself. Any other error (offline, signed out, the relay busy or
 * full) is left to the queue's retries.
 */
export async function handleReplayFailure(docId: string, error: unknown, sentAt: number): Promise<void> {
  if (!(error instanceof RelayError)) return;
  const reason: RefusalReason | null = error.isForbidden
    ? 'access-revoked'
    : error.status === 410
      ? 'deleted'
      : null;
  if (!reason) return;
  // Sent before this device settled its deletion: Trash took its latest work
  // first, or the user deleted it for good (DSK-315).
  if (deletionSettledAfter(docId, sentAt)) {
    getSyncStateManager().discardPending(docId);
    return;
  }
  if (usePersistenceStore.getState().currentDocumentId === docId) return;
  await strandRefusedWork(docId, reason);
}

/**
 * Forget a document the relay now denies: drop it from the registry so it stops
 * being listed, and drop its offline copy so a stale snapshot can't resurrect
 * the title on the next boot.
 *
 * **Unsynced work is never destroyed.** A share can be revoked while the holder
 * is offline with edits still queued, and purging the cache would silently take
 * those with it — the one outcome that is worse than a stale row. Losing access
 * to the server's copy is not permission to delete the user's own writing.
 *
 * With pending changes, the work goes to Trash through `strandRefusedWork`
 * (DSK-13). Only when no readable copy exists are the cached bytes kept as
 * they are.
 */
async function forgetDeniedDocument(docId: string): Promise<void> {
  const hasUnsynced = getSyncStateManager().hasPendingChanges(docId);
  if (hasUnsynced && (await strandRefusedWork(docId, 'access-revoked'))) return;

  const registry = useDocumentRegistry.getState();
  registry.removeDocument(docId);
  useRelayDocumentStore.setState((state) => {
    const { [docId]: _dropped, ...documentCache } = state.documentCache;
    const { [docId]: _meta, ...relayDocuments } = state.relayDocuments;
    return { documentCache, relayDocuments };
  });

  if (hasUnsynced) {
    // No readable copy anywhere: keep whatever is cached and say so.
    useNotificationStore
      .getState()
      .error(
        'Access to a document was revoked, but it has unsaved changes — its offline copy has been kept.',
      );
    return;
  }
  await RelayDocumentCache.remove(activeWorkspaceId(), docId).catch(() => {
    /* best-effort: the registry removal is what stops it being listed */
  });
}

/** At most this many unlisted documents are asked about per list refresh. */
const MAX_DELETION_PROBES = 10;

/**
 * What the workspace says of the open document, or of a new one, can have its name
 * from before the latest one got there: a new document is listed before it has any.
 */
function asNamedHere(listed: DocumentMetadata): DocumentMetadata {
  const { currentDocumentId, currentDocumentName, documents } = usePersistenceStore.getState();
  const isFollowed = listed.id === currentDocumentId && isCollabContentDoc(listed.id) && useCollaborationStore.getState().isAdopted;
  const name = isFollowed ? currentDocumentName : isBeingMade(listed.id) ? documents[listed.id]?.name : undefined;
  return name === undefined ? listed : { ...listed, name };
}

/**
 * Documents deleted while this window wasn't listening (DSK-269). A listing
 * adds and updates library entries, and only a Deleted event removes one, so a
 * document deleted while this window was away stayed listed. This asks the
 * relay about each of this relay's and workspace's records that the listing no
 * longer names, and moves the copy to Trash only where the relay says the
 * document was deleted (410). Being left out of a listing isn't proof on its
 * own: a cold relay index can leave out a live document for a moment (JP-395,
 * JP-397), so a 404, a 403 or a failure leaves the record as it is.
 *
 * Returns the ids moved to Trash.
 */
export async function strandDocumentsDeletedElsewhere(
  provider: Pick<DocumentProvider, 'getDocument'>,
  listedIds: ReadonlySet<string>,
  relayId: string,
): Promise<string[]> {
  const ws = activeWorkspaceId();
  const unlisted = Object.values(useDocumentRegistry.getState().entries)
    .map((entry) => entry.record)
    .filter(
      (record) =>
        (isRemoteDocument(record) || isCachedDocument(record)) &&
        record.relayId === relayId &&
        record.workspaceId === ws &&
        !listedIds.has(record.id),
    )
    .slice(0, MAX_DELETION_PROBES);

  const stranded: string[] = [];
  for (const record of unlisted) {
    // A switch of workspace mid-run makes the rest someone else's business.
    if (activeWorkspaceId() !== ws) break;
    try {
      await provider.getDocument(record.id);
    } catch (e) {
      const status = (e as { status?: unknown } | null)?.status;
      // The entry may have gone while we asked: a Deleted event, or an
      // overlapping listing's check, already moved it to Trash.
      const stillListed = useDocumentRegistry.getState().getRecord(record.id) !== undefined;
      if (status === 410 && stillListed && activeWorkspaceId() === ws) {
        useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(record.id);
        stranded.push(record.id);
      }
    }
  }
  return stranded;
}

export interface DocumentProvider {
  listDocuments(): Promise<DocumentMetadata[]>;
  getDocument(docId: string): Promise<DiagramDocument | { document: DiagramDocument; serverVersion?: number }>;
  saveDocument(
    doc: DiagramDocument,
    expectedVersion?: number,
    opts?: { overrideTombstone?: boolean },
  ): Promise<void | { newVersion?: number }>;
  deleteDocument(docId: string): Promise<void>;
  updateDocumentShares?(
    docId: string,
    shares: Array<{ userId: string; userName: string; permission: string }>
  ): Promise<void>;
  transferDocumentOwnership?(
    docId: string,
    newOwnerId: string,
    newOwnerName: string
  ): Promise<void>;
  /**
   * Public projection (JP-464). Optional so non-REST providers opt out.
   * Publish writes the sanitized artifact server-side (owner-only there);
   * status carries the configured artifact cap so no client hardcodes it.
   */
  publishDocument?(docId: string): Promise<import('../api/relayClient').RelayPublishAck>;
  unpublishDocument?(docId: string): Promise<{ success: boolean; removed: boolean }>;
  getPublishStatus?(docId: string): Promise<import('../api/relayClient').RelayPublishStatus>;
  /**
   * Upload referenced blobs to the relay blob store before a doc save.
   * Optional: when absent the store falls back to base64-embedding assets
   * in the doc (legacy path). When present, assets are stored as deduped,
   * metered blobs and the doc keeps blob:// references (JP-118).
   */
  uploadBlobs?(
    hashes: string[],
    onProgress?: (progress: BlobSyncProgress) => void,
    options?: BlobUploadOptions,
  ): Promise<BlobSyncResult>;
  /** Download referenced blobs missing locally after a doc load. */
  downloadBlobs?(hashes: string[]): Promise<BlobSyncResult>;
  /** Caller's own workspace usage + effective limits (`GET /api/v1/usage`). */
  getUsage?(): Promise<RelayUsage>;
  /**
   * Document recovery (JP-183). Optional so non-REST providers opt out. List a
   * doc's recovery points (and whether its relay restores in place, DSK-43),
   * fetch one's content (non-destructive, for download-to-local), or restore
   * one: as a new doc id that retires the source, or in place under the same
   * id.
   */
  listRecovery?(docId: string): Promise<RecoveryListing>;
  /** Capture a recovery point now (JP-428) — best-effort freshness for the panel. */
  captureRecoveryPoint?(docId: string): Promise<{ captured: boolean }>;
  getRecoveryPointContent?(docId: string, pointId: string): Promise<DiagramDocument>;
  /**
   * JP-422: fetch a document's authoritative binary Y.Doc sidecar (raw
   * lib0-v1 full-state bytes) so it can be seeded into the local Y.Doc room for
   * offline editing. Optional so non-REST providers opt out; null = no sidecar.
   */
  getYdoc?(docId: string): Promise<Uint8Array | null>;
  restoreRecoveryPoint?(docId: string, pointId: string): Promise<RestoreRecoveryAck>;
  /**
   * Collection sync (JP-159). Optional so non-REST providers opt out. The relay
   * scopes all three to the connected workspace from the bearer token. The
   * registry `version` + `expectedVersion` pair is the JP-424 optimistic-
   * concurrency handshake; `version` is absent on pre-JP-424 relays and an
   * omitted `expectedVersion` degrades to the legacy blind replace.
   */
  getCollections?(): Promise<{ collections: RelayCollectionDef[]; version?: number }>;
  setCollections?(collections: RelayCollectionDef[], expectedVersion?: number): Promise<void>;
  setDocumentCollection?(docId: string, collectionId: string | null): Promise<void>;
  /** Change a document's name, its tags or both, and nothing else (DSK-316). */
  setDocumentDetails?(docId: string, details: { name?: string; tags?: string[] }): Promise<void>;
  /**
   * Style-profile sync (JP-301). Same optional-and-workspace-scoped contract as
   * the collection registry above, and the same version/`expectedVersion`
   * handshake. Unlike collections, a `set` can be refused for quota (507) —
   * the registry is metered storage — so callers must surface that rather than
   * treating every failure as a transient best-effort miss.
   */
  getStyleProfiles?(): Promise<{ profiles: RelayStyleProfileDef[]; version?: number }>;
  setStyleProfiles?(profiles: RelayStyleProfileDef[], expectedVersion?: number): Promise<void>;
}

/** Relay document store actions */
interface RelayDocumentActions {
  /** Set the document provider used for all CRUD operations. */
  setProvider: (provider: DocumentProvider | null) => void;

  /** Fetch document list from host. False when it wasn't taken over: not connected, or the workspace was left meanwhile. */
  fetchDocumentList: () => Promise<boolean>;

  /**
   * Load a relay document's content. `orCopyHere`: the copy this device has,
   * however old, of one that is nowhere in the workspace.
   */
  loadRelayDocument: (docId: string, opts?: { orCopyHere?: boolean }) => Promise<DiagramDocument>;

  /** 
   * Save a document to host as relay document.
   * Uses optimistic locking if expectedVersion is provided. The text of the
   * pages in `textFollows` is left out: it comes by sync.
   * @throws VersionConflictError if version mismatch detected
   */
  saveToHost: (
    doc: DiagramDocument,
    expectedVersion?: number,
    opts?: { overrideTombstone?: boolean; textFollows?: ReadonlySet<string> },
  ) => Promise<{ newVersion?: number }>;

  /**
   * JP-234: upload the blob bytes a document references to the relay blob
   * store **without** a doc save. The collab/CRDT path (JP-108) suppresses
   * `saveToHost` for the active collab doc, but its referenced blob bytes must
   * still reach the relay or collaborators (and the same client after a cache
   * clear) get a 404. Blobs are content-addressed + immutable, so uploading
   * them never touches the relay's authoritative doc state / `serverVersion` /
   * Y.Doc sidecar — the relay-sole-writer invariant holds. Best-effort: only
   * blobs the relay is missing are sent (deduped); resolves to the upload
   * result, or `undefined` when there's nothing to do (no provider / no refs).
   */
  uploadCollabBlobs: (doc: DiagramDocument) => Promise<BlobSyncResult | undefined>;

  /**
   * Delete a relay document from host. `kept` is the copy Trash took for it,
   * which decides whether the stored copy may go (DSK-315).
   */
  deleteFromHost: (docId: string, options?: DeleteFromHostOptions) => Promise<void>;

  /**
   * "Delete" a relay document (non-permanent): hard-delete it on the relay
   * (there's no relay-side soft-delete yet — that's JP-294) but keep the
   * deleter a recoverable copy in their own Trash as a stranded entry (JP-292).
   * Other connected editors strand it via the broadcast `Deleted` event; the
   * self-broadcast back to us is skipped by the self-initiated guard, so this
   * is the single place the deleter's own copy is preserved.
   */
  trashRelayDocument: (docId: string) => Promise<void>;

  /** Update document sharing permissions */
  updateDocumentShares: (
    docId: string,
    shares: Array<{ userId: string; userName: string; permission: string }>
  ) => Promise<void>;

  /** Transfer document ownership */
  transferDocumentOwnership: (
    docId: string,
    newOwnerId: string,
    newOwnerName: string
  ) => Promise<void>;

  /** Handle document events from host */
  handleDocumentEvent: (event: DocEvent) => void;

  /**
   * React to a relay document that's gone from the workspace (JP-175) — either
   * a `DocEvent::Deleted` broadcast or a JOIN_DOC `ERR_UNKNOWN_DOC` rejection.
   * The client never silently drops it:
   *  - if it's the **open** doc → demote it to a local document so the user
   *    keeps editing (saves go local), stop relay sync, and notify;
   *  - otherwise, if we hold a copy → **strand** it into Trash (recoverable);
   *  - clean up the relay bookkeeping either way.
   * Skips preservation when *we* initiated the deletion (`deletedByUserId` is us).
   */
  strandOrDemoteDeletedDoc: (
    docId: string,
    deletedByUserId?: string,
    /**
     * Why the doc is being stranded — drives the user-facing copy. `'deleted'`
     * (default): the relay removed it. `'access-revoked'` (JP-370): the doc
     * still exists but we lost read access (un-shared / removed from workspace).
     */
    reason?: 'deleted' | 'access-revoked',
  ) => void;

  /** Set host connection status */
  setHostConnected: (connected: boolean) => void;

  /**
   * Set authenticated status. By default, flipping to `true` eagerly fetches the
   * document list (+ refreshes stale cached docs). Pass `{ skipFetch: true }` to
   * set the flag without the fetch — used by the REST-only relay-doc boot, where
   * the WS `onAuthenticated` will fetch once on its own (avoids a double-fetch).
   */
  setAuthenticated: (authenticated: boolean, opts?: { skipFetch?: boolean }) => void;

  /** Clear relay documents (on disconnect) */
  clearRelayDocuments: () => void;

  /** Set error state */
  setError: (error: string | null) => void;

  /** Check if a document is known to this store (relay-backed). */
  isRelayDocument: (docId: string) => boolean;

  /** Get metadata for a relay document. */
  getMetadata: (docId: string) => DocumentMetadata | undefined;

  /** Get cached document content */
  getCachedDocument: (docId: string) => DiagramDocument | undefined;
  
  /** Check if a document is available in offline cache */
  isAvailableOffline: (docId: string) => boolean;
  
  /** Get list of document IDs available offline */
  getOfflineDocumentIds: () => string[];
  
  /** Refresh stale cached documents from server (call after reconnect) */
  refreshStaleCachedDocuments: () => Promise<void>;

  /**
   * Best-effort refresh of the relay document list + stale cached docs. No-ops
   * unless authenticated with a live provider, so it's safe to fire from
   * focus/visibility/online listeners (JP-324 #10): a doc transferred from
   * another session shows up without a manual reload, even while the user sits
   * idle on a local/offline document with no live WS to drive a reconnect
   * refetch. The reconnect path itself is already covered (the relay re-auths on
   * every WS reconnect → `setAuthenticated` → `fetchDocumentList`).
   */
  refreshDocumentList: () => void;

  /** Preload cached documents into memory (call on app start) */
  warmupCache: () => Promise<void>;
}

/** Document provider instance (module-level singleton) */
let docProvider: DocumentProvider | null = null;


/**
 * Whether a REST document provider is installed. Creating or transferring a
 * relay document needs only this plus a usable token (JP-211, DSK-195); the
 * `authenticated` flag tracks the live host socket, which leaving a document
 * takes down while REST stays usable.
 */
export function hasRelayDocumentProvider(): boolean {
  return docProvider !== null;
}

// Let the blob resolver pull a blob that's missing locally (e.g. a viewer
// opening a file whose bytes were never downloaded, or one a collaborator
// uploaded after this client loaded the doc). Routes through the same provider
// + platform fetch seam as the eager doc-load pull. A local-only doc (no
// provider, or a provider without blob sync) resolves to "not downloadable",
// so the viewer falls back to its recovery UI rather than hanging (JP-129).
registerBlobDownloader(async (hash) => {
  if (!docProvider?.downloadBlobs) return false;
  const result = await docProvider.downloadBlobs([hash]);
  return result.success > 0;
});

/** Whether this is the id of a personal document here. One that's on its way to the workspace is stored as that's. */
function isPersonalHere(id: string): boolean {
  return useDocumentRegistry.getState().isLocalDocument(id) && loadDocumentFromStorage(id)?.isRelayDocument !== true;
}

/**
 * The workspace has a document with the id of a personal one here, as after a move
 * there whose answer got lost. The list takes one of them, which would be the
 * workspace's: the personal one, with what was done in it since, would be in none.
 * So that goes on under an id of its own.
 */
function keepPersonalOne(id: string): void {
  if (!isPersonalHere(id)) return;
  const name = useDocumentRegistry.getState().getRecord(id)!.name;
  if (!usePersistenceStore.getState().goOnUnderAnotherId(id)) return;
  useNotificationStore.getState().info(`“${name}” is in the workspace too. The personal one stays on this device, as a document of its own.`);
}

/** The workspaces whose copies were caught up, or tried, since the app started (DSK-318). */
const catchUpTried = new Set<string>();

/** Create the relay document store */
export const useRelayDocumentStore = create<RelayDocumentState & RelayDocumentActions>(
  (set, get) => ({
    // Initial state
    relayDocuments: {},
    loadingDocs: new Set(),
    documentCache: {},
    hostConnected: false,
    authenticated: false,
    lastSyncAt: null,
    error: null,
    isLoadingList: false,

    // Actions
    setProvider: (provider) => {
      docProvider = provider;

      // Note: Document events are handled by collaborationStore's onDocumentEvent callback
      // which calls handleDocumentEvent directly, so no subscription needed here
    },

    fetchDocumentList: async () => {
      // The provider this listing started with: a sign-out can swap it mid-way.
      const provider = docProvider;
      const workspaceId = activeWorkspaceId();
      // Its collections are read with its documents.
      const read = collectionsAsked(workspaceId);
      if (!provider) {
        set({ error: 'Not connected to host' });
        collectionsNotRead(read);
        return false;
      }

      set({ isLoadingList: true, error: null });

      try {
        const documents = (await provider.listDocuments()).map(asNamedHere);
        // Signed out, or switched, meanwhile: these would be registered as the
        // new workspace's (DSK-320), which has a listing of its own.
        if (!docProvider || activeWorkspaceId() !== workspaceId) return false;

        // Convert to record
        const relayDocuments: Record<string, DocumentMetadata> = {};
        for (const doc of documents) {
          relayDocuments[doc.id] = doc;
        }

        set({
          relayDocuments,
          lastSyncAt: Date.now(),
          isLoadingList: false,
        });

        // Register remote documents in the registry with proper permissions
        const registry = useDocumentRegistry.getState();
        const connection = useConnectionStore.getState();
        const userState = useUserStore.getState();
        const relayId = connection.host?.address ?? 'unknown';
        const userId = userState.currentUser?.id;
        const userRole = userState.currentUser?.role;

        // Register each document with its calculated effective permission
        for (const doc of documents) {
          const permission = getEffectivePermission(doc, userId, userRole);
          if (permission !== 'none') keepPersonalOne(doc.id);
          registry.registerRemote(doc, relayId, permission, 'synced');
        }

        // DSK-269: entries this listing no longer names may have been deleted
        // while this window wasn't listening. Checked one by one, off the list's
        // critical path; only a definite "deleted" moves a copy to Trash.
        void strandDocumentsDeletedElsewhere(
          provider,
          new Set(documents.map((doc) => doc.id)),
          relayId,
        ).catch((err) => console.warn('[relayDocumentStore] deleted-document check failed:', err));

        void finishMakingAll();

        // JP-459: the rows we just registered carry account ids where a person's
        // name belongs, so warm the workspace directory that resolves them.
        // Lazy + fire-and-forget: names are decoration, and a listing must never
        // wait on (or fail because of) the control plane.
        void import('./workspaceDirectoryStore')
          .then((m) => m.useWorkspaceDirectory.getState().ensureLoaded())
          .catch(() => {
            /* self-host / offline — names fall back, the list still renders */
          });

        // JP-159: reconcile this workspace's collection definitions + per-doc
        // membership into the client store. Lazy import breaks the module cycle
        // (collectionSync imports this store); best-effort — never fails the list.
        void import('./collectionSync')
          .then((m) => m.reconcileFromRelay(documents, read))
          .catch((err) => {
            console.warn('[relayDocumentStore] collection reconcile failed:', err);
            collectionsNotRead(read);
          });

        // JP-301: hydrate this workspace's style profiles once per connection.
        // Deliberately NOT a per-fetch reconcile like collections above — the
        // registry is the user's own working set, so re-pulling it mid-session
        // would silently revert a local edit. Refreshing again is explicit.
        void import('./styleProfileSync')
          .then((m) => m.ensureStyleProfilesHydrated())
          .catch((err) => console.warn('[relayDocumentStore] style profile hydrate failed:', err));
        return true;
      } catch (e) {
        const error = e instanceof Error ? e.message : 'Failed to fetch documents';
        set({ error, isLoadingList: false });
        collectionsNotRead(read);
        throw e;
      }
    },

    loadRelayDocument: async (docId, opts) => {
      // The workspace doesn't have everything yet that this device's copy of a new one has.
      const ours = isBeingMade(docId) ? loadDocumentFromStorage(docId) : null;
      if (ours) return ours;
      const registry = useDocumentRegistry.getState();
      const workspaceId = activeWorkspaceId();

      // Cache freshness gate. `relayDocuments[id]` carries the latest
      // metadata we've seen from the server — both via fetchDocumentList
      // and via DocEvent::Updated broadcasts. If a cached copy predates
      // that timestamp, skip the cache and force a fresh fetch.
      const remoteMeta = get().relayDocuments[docId];
      const isFresh = (cachedModifiedAt: number): boolean =>
        !remoteMeta || cachedModifiedAt >= remoteMeta.modifiedAt;

      // Check in-memory cache first (fastest)
      const memoryCached = get().documentCache[docId];
      if (memoryCached && isFresh(memoryCached.modifiedAt)) {
        return memoryCached;
      }

      // Check registry content cache
      const registryCached = registry.getDocumentContent(docId);
      if (registryCached && isFresh(registryCached.modifiedAt)) {
        // Also update our in-memory cache
        set((state) => ({
          documentCache: {
            ...state.documentCache,
            [docId]: registryCached,
          },
        }));
        return registryCached;
      }

      // A real network outage counts as offline even while a provider is
      // configured: `docProvider` stays set on a mere disconnect, so it can't
      // be the offline signal on its own. `navigator.onLine === false` catches
      // the internet-disconnected case the provider misses.
      const offline =
        !docProvider || (typeof navigator !== 'undefined' && navigator.onLine === false);

      // Check persistent offline cache. Trust it whenever we're offline — a
      // possibly-stale local copy beats failing to open, and the CRDT layer
      // reconciles on reconnect. Online, still require freshness so we don't
      // serve a pre-server-update snapshot over a reachable newer one.
      const persistentCached = await RelayDocumentCache.get(workspaceId, docId);
      if (persistentCached && (offline || isFresh(persistentCached.modifiedAt))) {
        console.log('[relayDocumentStore] Loaded from offline cache:', docId);

        // Update in-memory caches
        set((state) => ({
          documentCache: {
            ...state.documentCache,
            [docId]: persistentCached,
          },
        }));
        registry.setDocumentContent(docId, persistentCached);

        return persistentCached;
      }

      // No usable cache. Offline → don't attempt a doomed network fetch (it
      // spews `net::ERR_INTERNET_DISCONNECTED` + a raw `TypeError: Failed to
      // fetch`); throw a clear, catchable signal the open path turns into a
      // friendly "not available offline" message instead of a silent no-op.
      if (offline || !docProvider) {
        throw new RelayDocumentUnavailableOfflineError(docId);
      }

      // Mark as loading
      set((state) => ({
        loadingDocs: new Set(state.loadingDocs).add(docId),
        error: null,
      }));
      registry.setDocumentLoading(docId, true);

      try {
        const result = await docProvider.getDocument(docId);
        // Signed out, or switched, meanwhile: it isn't this workspace's, and
        // nothing here would say whose it is (DSK-320).
        if (!docProvider || activeWorkspaceId() !== workspaceId) {
          throw new Error('The workspace was left while the document was loading');
        }

        // Handle both old format (DiagramDocument) and new format ({ document, serverVersion })
        let doc: DiagramDocument;
        let serverVersion: number | undefined;
        
        if ('document' in result && result.document) {
          doc = result.document;
          serverVersion = result.serverVersion;
        } else {
          doc = result as DiagramDocument;
        }

        // Store serverVersion on document for version tracking
        if (serverVersion !== undefined) {
          doc = { ...doc, serverVersion };
        }

        if (hasEmbeddedAssets(doc)) {
          // Legacy embedded doc: convert base64 data URLs to local blob://
          // references in IndexedDB. This is the lazy-migration read path —
          // the next saveToHost uploads these to the blob store and drops the
          // base64 (see JP-118).
          console.log('[relayDocumentStore] Extracting embedded assets from document:', docId);
          const assetResult = await extractAssetsFromBundle(doc);
          doc = assetResult.document;
          // Preserve serverVersion after extraction
          if (serverVersion !== undefined) {
            doc = { ...doc, serverVersion };
          }
          console.log(`[relayDocumentStore] Extracted ${assetResult.assetCount} assets`);
        }
        // Reference docs (JP-118) no longer eagerly pull every referenced blob
        // here (JP-129): that blocked doc-open on the network and — when a
        // presigned R2 GET is CORS-blocked in the browser — spun the
        // BlobSyncService retry loop on every blob, hanging the open entirely.
        // Blobs now load lazily on demand: the canvas self-fetches a thumbnail
        // when it renders, and the file viewer / rich-text images resolve
        // through blobResolver's download-on-miss when shown. The offline cache
        // warms with whatever the user actually views. `docProvider.downloadBlobs`
        // stays — the resolver's downloader seam calls it per-blob.

        sawWorkspaceCopy(doc);
        // The offline copy is the one that goes to Trash if the document is
        // deleted, so it has this device's notes as well.
        doc = withNotesFromHere(doc);
        sawCopy(doc);

        // Cache the document in memory
        set((state) => {
          const loadingDocs = new Set(state.loadingDocs);
          loadingDocs.delete(docId);
          return {
            loadingDocs,
            documentCache: {
              ...state.documentCache,
              [docId]: doc,
            },
          };
        });

        // Also cache in registry
        registry.setDocumentContent(docId, doc);

        // Persist to offline cache for future offline access
        const connection = useConnectionStore.getState();
        const relayId = connection.host?.address ?? 'unknown';
        await RelayDocumentCache.put(doc, relayId, workspaceId);

        return doc;
      } catch (e) {
        // Remove from loading
        set((state) => {
          const loadingDocs = new Set(state.loadingDocs);
          loadingDocs.delete(docId);
          return {
            loadingDocs,
            error: e instanceof Error ? e.message : 'Failed to load document',
          };
        });

        // JP-459: a 403 is not a transient failure — access to this document is
        // gone. Leaving the entry made it render as an offline/idle document
        // that could never load, which both misdescribes the state and leaves
        // the title on screen; a title is itself exposure.
        if (e instanceof RelayError && e.isForbidden) {
          await forgetDeniedDocument(docId);
          throw new RelayDocumentAccessRevokedError(docId);
        }

        if (opts?.orCopyHere && e instanceof RelayError && e.status === 404) {
          const stored = loadDocumentFromStorage(docId);
          const isNewer = stored?.isRelayDocument && stored.modifiedAt > (persistentCached?.modifiedAt ?? 0);
          const copy = isNewer ? stored : persistentCached;
          if (copy) {
            registry.setDocumentLoading(docId, false);
            return copy;
          }
        }

        registry.setDocumentLoading(docId, false, e instanceof Error ? e.message : 'Failed to load');
        throw e;
      }
    },

    saveToHost: async (doc, expectedVersion, opts) => {
      if (!docProvider) {
        throw new Error('Not connected to host');
      }
      // A whole document goes to its own workspace, not whichever is signed in
      // to (DSK-320).
      const workspaceId = tokenWorkspaceId();
      if (belongsToAnotherWorkspace(doc.id)) throw new Error('This document belongs to another workspace');

      const registry = useDocumentRegistry.getState();

      // Set sync state to syncing
      registry.setSyncState(doc.id, 'syncing');

      try {
        // Get referenced asset hashes (rich-text images + FileShape blobRefs +
        // the explicit GC list) via the canonical whole-doc walk.
        const blobHashes = collectBlobReferences(doc);

        let docToSave = doc;
        if (docProvider.uploadBlobs) {
          // JP-118: route assets to the relay blob store. Upload any blobs the
          // relay is missing *before* the doc save so collaborators never load
          // a doc that references blobs the relay doesn't have, and the doc
          // keeps lightweight blob:// refs (no base64 — the storage meter sees
          // real bytes). Keep the doc's GC list accurate at the same time.
          if (blobHashes.length > 0) {
            doc = { ...doc, blobReferences: blobHashes };
            console.log('[relayDocumentStore] Uploading assets to blob store for document:', doc.id);
            const uploadStatus = useUploadStatusStore.getState();
            let uploadResult: BlobSyncResult;
            try {
              uploadResult = await docProvider.uploadBlobs(blobHashes, uploadStatus.report, { allOrNone: true });
            } finally {
              uploadStatus.clear();
            }
            if (uploadResult.failed > 0) {
              const detail = Array.from(uploadResult.errors.values())[0] ?? 'unknown error';
              throw new AssetUploadError(
                `Failed to upload ${uploadResult.failed} of ${uploadResult.total} asset(s) to the relay: ${detail}`,
              );
            }
            if (uploadResult.skipped > 0) {
              // Pre-existing dangling references (bytes missing locally + not on
              // the relay). Don't block the save — a missing asset must not brick
              // the document; log it so the gap is visible.
              console.warn(
                `[relayDocumentStore] ${uploadResult.skipped} of ${uploadResult.total} asset(s) for ${doc.id} ` +
                  `are missing locally and not on the relay — saving without them`,
              );
            }
            const bundleResult = await bundleDocumentWithAssets(doc, { mode: 'reference' });
            docToSave = bundleResult.document;
            console.log(
              `[relayDocumentStore] Assets for ${doc.id}: ${uploadResult.total} referenced, ` +
                `${uploadResult.uploaded} uploaded (rest already present); saving with blob:// refs`,
            );
          }
        } else if (hasBlobReferences(doc)) {
          // Legacy fallback (provider without blob sync): embed assets as
          // base64 data URLs so other clients can access them.
          console.log('[relayDocumentStore] Bundling assets for document:', doc.id);
          const bundleResult = await bundleDocumentWithAssets(doc);
          docToSave = bundleResult.document;
          console.log(`[relayDocumentStore] Bundled ${bundleResult.assetCount} assets (${bundleResult.totalSize} bytes)`);
        }

        // Save with optional version check (+ JP-375 tombstone override).
        // serializeDocForRest applies at the wire ONLY (JP-423): the cache /
        // registry puts below must keep the full body.
        // The upload above can take minutes, and a personal document on its way
        // to a workspace belongs to none yet.
        if (tokenWorkspaceId() !== workspaceId) throw new Error('The workspace was switched during the save');
        const to = { relay: useConnectionStore.getState().host?.address ?? 'unknown', workspace: activeWorkspaceId() };
        sawCopy(doc);
        const saveResult = await docProvider.saveDocument(
          serializeDocForRest(docToSave, opts?.textFollows),
          expectedVersion,
          opts,
        );
        const newVersion = saveResult && typeof saveResult === 'object' && 'newVersion' in saveResult
          ? saveResult.newVersion
          : undefined;

        // Update cache with the original doc (with blob:// references)
        // The bundled version is only for transmission
        // Also update serverVersion if returned
        const updatedDoc = newVersion !== undefined
          ? { ...doc, serverVersion: newVersion }
          : doc;
        
        set((state) => ({
          documentCache: {
            ...state.documentCache,
            [doc.id]: updatedDoc,
          },
        }));

        // Update registry
        registry.setDocumentContent(doc.id, updatedDoc);
        registry.setSyncState(doc.id, 'synced');

        // Update persistent offline cache
        await RelayDocumentCache.put(updatedDoc, to.relay, to.workspace);

        // Return result with proper optional property handling
        const result: { newVersion?: number } = {};
        if (newVersion !== undefined) {
          result.newVersion = newVersion;
        }
        return result;
      } catch (e) {
        const error = e instanceof Error ? e.message : 'Failed to save document';
        set({ error });
        registry.setSyncState(doc.id, 'error');
        throw e;
      }
    },

    uploadCollabBlobs: async (doc) => {
      // No blob-store provider (filesystem/legacy backend) → nothing to do; the
      // legacy base64-embedding path only runs through `saveToHost`.
      if (!docProvider?.uploadBlobs) {
        console.log('[JP-234] uploadCollabBlobs: no uploadBlobs on provider — skip', {
          docId: doc.id,
          hasProvider: !!docProvider,
        });
        return undefined;
      }
      // Its files go to its own workspace, not whichever is signed in to (DSK-320).
      if (belongsToAnotherWorkspace(doc.id)) return undefined;
      const hashes = collectBlobReferences(doc);
      console.log('[JP-234] uploadCollabBlobs:', doc.id, 'referenced blobs:', hashes);
      if (hashes.length === 0) return undefined;
      // Reuse the upload-progress channel so the indicator works for collab
      // uploads too (JP-126/JP-234). `ensureBlobsUploaded` HEADs each hash first,
      // so already-present blobs are skipped — safe to call on the autosave tick.
      const uploadStatus = useUploadStatusStore.getState();
      try {
        const result = await docProvider.uploadBlobs(hashes, uploadStatus.report);
        console.log('[JP-234] uploadCollabBlobs result:', doc.id, result);
        return result;
      } catch (e) {
        console.error('[JP-234] uploadCollabBlobs error:', doc.id, e);
        throw e;
      } finally {
        uploadStatus.clear();
      }
    },

    deleteFromHost: async (docId, options) => {
      if (!docProvider) {
        throw new Error('Not connected to host');
      }
      // The workspace that's signed in to doesn't have it, which isn't to say it's gone.
      if (belongsToAnotherWorkspace(docId)) throw new Error('This document belongs to another workspace');

      // JP-470: darken the public link with the document. Row first (mirrors
      // unpublish — the URL must die even if the rest fails), swallowed on
      // failure: the relay's own teardown deletes the artifact with the doc,
      // so readers fail closed regardless; the row is the tidiness half.
      // This is the single choke point every delete path funnels through
      // (trash, browser, transfer), so no caller needs its own revoke.
      const turnLinkOff = async () => {
        try {
          await within(webClient.revokeShareLink(docId), SHARE_LINK_REVOKE_WAIT_MS);
        } catch {
          /* self-host without a control plane, or transient — teardown covers readers */
        }
      };
      if (!options?.movingToPersonal) await turnLinkOff();

      try {
        await docProvider.deleteDocument(docId);
      } catch (e) {
        if (!options?.movingToPersonal || !deletedAlready(e)) {
          const error = e instanceof Error ? e.message : 'Failed to delete document';
          set({ error });
          throw e;
        }
      }
      if (options?.movingToPersonal) void turnLinkOff();

      // The relay deleted it. What follows tidies this device, best-effort: a
      // failure here (an IndexedDB request refused) isn't a failed delete, and
      // reporting it as one also kept the Trash copy from being stashed.
      // First, while its stored copy is still there: a save after this would
      // write the document back as a personal one. Apart from the tidying, so
      // a failure here skips none of it.
      if (options?.leaveOpenDocument) {
        try {
          leaveDeletedDocument(docId);
        } catch (e) {
          console.error('Deleted on the relay, but leaving the open document failed:', docId, e);
        }
      }
      // Still open (leaving failed): its stored copy stays, so its next save
      // stays a workspace one, which the relay refuses and Trash takes.
      const stillOpen = options?.leaveOpenDocument === true && usePersistenceStore.getState().currentDocumentId === docId;

      try {
        // Remove from local state
        set((state) => {
          const relayDocuments = { ...state.relayDocuments };
          delete relayDocuments[docId];

          const documentCache = { ...state.documentCache };
          delete documentCache[docId];

          return { relayDocuments, documentCache };
        });

        // Remove from registry
        useDocumentRegistry.getState().removeDocument(docId);

        // Its stored copy, and what was kept for it, go too: nothing lists a
        // deleted document, so nothing else would ever remove them (DSK-315).
        // Unless it holds more than the copy Trash took (`kept`).
        if (!stillOpen) dropStoredCopy(docId, options?.kept);
        // Settled: a save sent before now carries nothing more, unless a stored
        // copy newer than Trash's stays. Before anything here waits, so no
        // answer comes in between.
        settleUnlessNewerStored(docId, options?.kept?.copy);
        forgetKeptFiles([docId]);

        // Delete succeeded on the relay — drop any pending-sync markers for
        // the doc (JP-423). Only on success: a failed delete keeps the doc,
        // so its markers must keep protecting queued saves.
        usePendingSyncPages.getState().clearDoc(docId);
        // And its queued saves: the relay refuses them now, and replayed, they
        // would bring the document back into Trash after it was emptied.
        getSyncStateManager().discardPending(docId);

        // Remove from persistent offline cache
        await RelayDocumentCache.remove(activeWorkspaceId(), docId);
      } catch (e) {
        console.error('Deleted on the relay, but tidying this device failed:', docId, e);
      }
    },

    trashRelayDocument: (docId) => {
      const onItsWay = movesToTrash.get(docId);
      if (onItsWay) return onItsWay;
      // Read-only until the move ends: Trash takes its copy first, and anything
      // typed after that would miss it, kept only in a stored copy nothing
      // lists. Leaving at once instead would close the document on a refused
      // delete, and lose an unsaved editor copy when Trash then let it go.
      setMovingToTrash(docId, true);
      const move = (async () => {
        const registry = useDocumentRegistry.getState();
        const connection = useConnectionStore.getState();
        const meta = get().relayDocuments[docId];

        // The copy Trash keeps: a refused save is in the stored copy alone
        // (DSK-315); otherwise the newer of memory and the stored copy; otherwise
        // the relay's, read before the delete. An open document is saved first:
        // until then its latest work is in the editor alone, as when a document
        // is deleted elsewhere (DSK-320). When that save didn't go through, the
        // editor's own copy is the one: no stored copy has its work.
        const isOpen = usePersistenceStore.getState().currentDocumentId === docId;
        if (isOpen) flushAutoSaveNow();
        const unsaved = isOpen && usePersistenceStore.getState().isDirty ? editorCopy(docId) : null;
        const loaded = get().documentCache[docId] ?? registry.getDocumentContent(docId);
        const stored = loadDocumentFromStorage(docId);
        let copy =
          unsaved ??
          refusedCopyOf(docId, stored) ??
          (stored?.isRelayDocument && stored.modifiedAt > (loaded?.modifiedAt ?? 0) ? stored : loaded);
        if (!copy) {
          try {
            copy = await get().loadRelayDocument(docId);
          } catch {
            // No copy reachable — proceed with the delete anyway; we just can't
            // offer a local recovery copy.
          }
        }

        const origin: TrashOrigin = { relayId: connection.host?.address ?? 'unknown' };
        if (meta?.ownerId) origin.ownerId = meta.ownerId;
        if (meta?.modifiedAt) origin.lastSyncedAt = meta.modifiedAt;

        // Trash takes the copy before the relay deletes the document: with no
        // room in Trash nothing is deleted, as for a personal document, and the
        // caller says so. Deleting first lost the only copy when Trash then
        // refused it (DSK-315). The move stays pending until the delete: no older
        // item leaves Trash to make room, and the document keeps its collection.
        const inTrash = getTrashItems().length;
        if (copy && !strandCopy(copy, origin, { pending: true })) {
          throw new NoRoomInTrashError(copy.name);
        }
        // An older copy of it there stays beside this one, or this one replaces it.
        const replacedOlder = getTrashItems().length === inTrash;
        // Which entry is this move's: a strand meanwhile replaces it.
        const ours = copy ? getTrashItem(docId)?.deletedAt : undefined;

        // Hard-delete on the relay (clears our relay maps + offline cache + the
        // Deleted broadcast), leaving the document if it's open. The
        // self-broadcast back here is skipped by the self-initiated guard in
        // strandOrDemoteDeletedDoc.
        try {
          await get().deleteFromHost(docId, {
            ...(copy ? { kept: { copy, holdsStored: copy === stored || copy === unsaved } } : {}),
            leaveOpenDocument: true,
          });
        } catch (error) {
          if (copy) {
            const ownEntry = getTrashItem(docId)?.deletedAt === ours;
            if (deletedAlready(error)) {
              // Deleted elsewhere meanwhile: gone either way, so the copy stays
              // in Trash, as a strand would keep it.
              void useTrashStore.getState().settle(docId);
            } else if (ownEntry && !replacedOlder) {
              // Not deleted: the document stays, so its copy leaves Trash again.
              void useTrashStore.getState().purge(docId);
            } else if (ownEntry) {
              // It replaced an older copy there: it stays, and counts again.
              void useTrashStore.getState().release(docId);
            }
            // Otherwise a strand, or another tab's move, replaced it meanwhile:
            // that entry is its own to end.
          }
          throw error;
        }

        // Deleted: Trash keeps to its limit again, and the document leaves its
        // collection.
        if (copy) void useTrashStore.getState().settle(docId);
      })();
      movesToTrash.set(docId, move);
      const done = () => {
        if (movesToTrash.get(docId) === move) movesToTrash.delete(docId);
        setMovingToTrash(docId, false);
      };
      void move.then(done, done);
      return move;
    },

    updateDocumentShares: async (docId, shares) => {
      if (!docProvider) {
        throw new Error('Not connected to host');
      }

      if (!docProvider.updateDocumentShares) {
        throw new Error('Provider does not support share updates');
      }

      try {
        await docProvider.updateDocumentShares(docId, shares);
        // Reflect the saved shares in local metadata so the share dialog (which
        // derives its list from relayDocuments[docId].sharedWith) updates
        // immediately — without this, a revoke/add persists on the relay but the
        // UI keeps showing the pre-save list (looks like it did nothing). The
        // relay is canonical; a later DocEvent::Updated reconciles sharedAt.
        set((state) => {
          const meta = state.relayDocuments[docId];
          if (!meta) return {};
          const now = Date.now();
          const relayDocuments = { ...state.relayDocuments };
          relayDocuments[docId] = {
            ...meta,
            sharedWith: shares.map((s) => ({
              userId: s.userId,
              userName: s.userName,
              permission: s.permission as 'view' | 'edit',
              sharedAt: now,
            })),
          };
          return { relayDocuments };
        });
      } catch (e) {
        const error = e instanceof Error ? e.message : 'Failed to update shares';
        set({ error });
        throw e;
      }
    },

    transferDocumentOwnership: async (docId, newOwnerId, newOwnerName) => {
      if (!docProvider) {
        throw new Error('Not connected to host');
      }

      if (!docProvider.transferDocumentOwnership) {
        throw new Error('Provider does not support ownership transfer');
      }

      try {
        await docProvider.transferDocumentOwnership(docId, newOwnerId, newOwnerName);
      } catch (e) {
        const error = e instanceof Error ? e.message : 'Failed to transfer ownership';
        set({ error });
        throw e;
      }

      // As the server left it, until the list is read again.
      const before = get().relayDocuments[docId];
      const me = useUserStore.getState().currentUser;
      if (!before || !me) return;
      const after = handedOver(before, { id: newOwnerId, name: newOwnerName }, me.id);
      set((state) => ({ relayDocuments: { ...state.relayDocuments, [docId]: after } }));
      useDocumentRegistry.getState().updateRecord(docId, {
        ownerId: newOwnerId,
        ownerName: newOwnerName,
        sharedWith: after.sharedWith ?? [],
        permission: getEffectivePermission(after, me.id, me.role),
      });
    },

    handleDocumentEvent: (event) => {
      const registry = useDocumentRegistry.getState();
      const connection = useConnectionStore.getState();
      const userState = useUserStore.getState();
      const relayId = connection.host?.address ?? 'unknown';
      const userId = userState.currentUser?.id;
      const userRole = userState.currentUser?.role;

      // A deletion isn't a silent drop — preserve the user's copy (JP-175).
      if (event.eventType === 'deleted') {
        get().strandOrDemoteDeletedDoc(event.docId, event.userId);
        return;
      }

      // It can be what a move did that has been taken back since. If the workspace
      // still has the document, the next list says so.
      if (isPersonalHere(event.docId)) return;

      set((state) => {
        const relayDocuments = { ...state.relayDocuments };
        const documentCache = { ...state.documentCache };

        switch (event.eventType) {
          case 'created':
          case 'updated':
            if (event.metadata) {
              const metadata = asNamedHere(event.metadata);
              relayDocuments[event.docId] = metadata;
              // Calculate proper permission for this user
              const permission = getEffectivePermission(metadata, userId, userRole);
              // Update registry
              registry.registerRemote(metadata, relayId, permission, 'synced');
            }
            // Invalidate cache on update (will be refetched when needed)
            if (event.eventType === 'updated') {
              delete documentCache[event.docId];
              registry.invalidateContent(event.docId);
            }
            break;
        }

        return { relayDocuments, documentCache };
      });
    },

    strandOrDemoteDeletedDoc: (docId, deletedByUserId, reason = 'deleted') => {
      const registry = useDocumentRegistry.getState();
      const connection = useConnectionStore.getState();
      const persistence = usePersistenceStore.getState();
      const userId = useUserStore.getState().currentUser?.id;

      const meta = get().relayDocuments[docId];
      const origin: TrashOrigin = { relayId: connection.host?.address ?? 'unknown' };
      if (meta?.ownerId) origin.ownerId = meta.ownerId;
      if (meta?.modifiedAt) origin.lastSyncedAt = meta.modifiedAt;

      // A self-initiated delete (we asked for it) is intentional — nothing to
      // preserve, just drop our bookkeeping below.
      const selfInitiated =
        deletedByUserId != null && userId != null && deletedByUserId === userId;
      const isOpen = persistence.currentDocumentId === docId;
      // Reading the offline cache takes a moment, and another document can be open by then.
      const isStillOpen = () => usePersistenceStore.getState().currentDocumentId === docId;

      // Clear the in-memory relay maps for this doc (the registry + offline
      // cache are handled per-branch below).
      const clearRelayMaps = () => {
        set((state) => {
          const relayDocuments = { ...state.relayDocuments };
          const documentCache = { ...state.documentCache };
          delete relayDocuments[docId];
          delete documentCache[docId];
          return { relayDocuments, documentCache };
        });
      };

      // Capture a recoverable copy (in-memory) BEFORE we drop any bookkeeping.
      // Work that hasn't synced is only in the copy stored when the document was
      // last saved here, so an open one is saved first (DSK-320).
      if (isOpen && !selfInitiated) flushAutoSaveNow();
      // When that save didn't reach storage, the editor's own copy is the one
      // (DSK-315): no stored copy has its work.
      const afterFlush = usePersistenceStore.getState();
      const unsaved = isOpen && !selfInitiated && afterFlush.isDirty ? editorCopy(docId) : null;
      const saved = isOpen && !selfInitiated && !afterFlush.isDirty && !afterFlush.relayDocContentPending;
      const loaded = get().documentCache[docId] ?? registry.getDocumentContent(docId);
      const stored = loadDocumentFromStorage(docId);
      // A refused save is in the stored copy alone, whatever a copy from
      // elsewhere's time (DSK-315).
      const refused = refusedCopyOf(docId, stored);
      const copy =
        unsaved ??
        refused ??
        (stored?.isRelayDocument && stored.modifiedAt > (loaded?.modifiedAt ?? 0) ? stored : loaded);
      // An open document's own copy holds all this device saved of it, so its
      // queued saves and offline copy, which it saved, add nothing (DSK-315):
      // the editor's, or the stored copy its save just wrote.
      const ownCopy = unsaved ?? (saved && copy === stored ? stored : null);
      // Saves still queued for it can only be refused from now on, and every
      // reconnect would replay them (DSK-282). They go once their work is kept.
      const sync = getSyncStateManager();
      const queued = !selfInitiated && sync.hasPendingChanges(docId);

      // Viewing the deleted doc → stop relay sync now; the editor is reset off it
      // below once we've preserved a copy.
      if (isOpen) useCollaborationStore.getState().leaveDocument();
      clearRelayMaps();

      // Files a copy left behind when it went to make room are no longer needed
      // here once the document has gone: whatever copy is kept counts its own
      // (DSK-315).
      const leave = () => forgetKeptFiles([docId]);

      // We deleted it on purpose — nothing to preserve, just drop bookkeeping.
      if (selfInitiated) {
        leave();
        void RelayDocumentCache.remove(activeWorkspaceId(), docId);
        sync.discardPending(docId);
        // A personal document stays, and stays open. The workspace had it for a
        // moment, when a move there was taken back.
        if (stored && !stored.isRelayDocument) {
          registry.registerLocal(getDocumentMetadata(stored));
          return;
        }
        registry.removeDocument(docId);
        // Without saving it on the way out: a save would write the deleted
        // document back as a local one (DSK-292).
        if (isOpen) persistence.newDocument(undefined, { discardOpen: true });
        return;
      }

      // Stranded relay docs go to Trash (recoverable), whether or not they're the
      // open doc — demotion to local is only the edge-case fallback below when
      // there's genuinely no copy to snapshot. trashStranded captures the bytes,
      // so the offline cache entry is then safe to drop.
      const strandToTrash = (doc: DiagramDocument): void => {
        if (!strandCopy(doc, origin)) {
          keepWithoutTrash(doc);
          return;
        }
        // Trash holds the copy now, so the stored one goes, unless it holds more.
        dropStoredCopy(docId, { copy: doc, holdsStored: doc === stored || doc === unsaved });
        // A save sent before now (the flush above) carries nothing more, unless
        // the stored copy left holds more.
        settleUnlessNewerStored(docId, doc);
        leave();
        sync.discardPending(docId);
        registry.removeDocument(docId);
        void RelayDocumentCache.remove(activeWorkspaceId(), docId);
        useNotificationStore
          .getState()
          .info(
            reason === 'access-revoked'
              ? `You no longer have access to “${doc.name}”. Your local copy was moved to Trash.`
              : // A delete and a restore elsewhere look alike here (the restored copy
                // arrives as a new document), so the message covers both (DSK-274).
                `“${doc.name}” was deleted, or replaced by a restored version. Your copy is in Trash.`,
          );
        // Leave the now-trashed doc — the editor resets to a blank document (the
        // copy is recoverable from Trash) — without saving it again (DSK-292).
        if (isStillOpen()) persistence.newDocument(undefined, { discardOpen: true });
      };

      // Trash has no room for the copy (DSK-315). The open document becomes a
      // personal one, as when there's no copy at all (below), keeping what's on
      // screen. Any other stays listed and stored as it is, with its saves; the
      // next listing finds it gone and tries Trash again.
      const keepWithoutTrash = (doc: DiagramDocument): void => {
        if (isStillOpen()) {
          try {
            persistence.demoteCurrentDocumentToLocal();
            // It returns quietly when there's no stored copy to turn personal.
            if (loadDocumentFromStorage(docId)?.isRelayDocument !== false) throw new Error('not demoted');
            sync.discardPending(docId);
            leave();
            void RelayDocumentCache.remove(activeWorkspaceId(), docId);
            useNotificationStore
              .getState()
              .warning(
                `“${doc.name}” is no longer in the workspace, and there’s no room on this device to keep it in Trash. Your copy is now a personal document.`,
              );
            return;
          } catch (error) {
            console.error('[relayDocumentStore] Could not keep the open document as a personal one:', error);
          }
        }
        reportNoRoomInTrash(doc.name);
      };

      // With saves queued, the offline cache holds edits the in-memory copy may
      // predate, so it's read first (`keepableCopy`), unless the copy is the
      // open document's own.
      if (copy && (!queued || copy === ownCopy)) {
        strandToTrash(copy);
        return;
      }

      // Try the persistent offline cache (read BEFORE remove).
      void RelayDocumentCache.get(activeWorkspaceId(), docId)
        .catch(() => null)
        .then((cached) => {
          const queuedBody = queued ? (sync.pendingDocument(docId) ?? null) : null;
          const kept = refused ?? keepableCopy(cached, copy ?? null, queuedBody);
          if (kept) {
            strandToTrash(kept);
            return;
          }
          // EDGE-CASE FALLBACK: the relay genuinely has no record AND we have no
          // snapshot to preserve in Trash. If it's the open doc, demote the loaded
          // copy to a local document so the user keeps their work; otherwise just
          // drop the stale bookkeeping.
          if (isStillOpen()) {
            persistence.demoteCurrentDocumentToLocal();
            // The local document holds what its queued saves carried.
            sync.discardPending(docId);
            useNotificationStore
              .getState()
              .warning(
                'This document is no longer on the relay. Your copy is now a local document.',
              );
          } else {
            registry.removeDocument(docId);
          }
          leave();
          void RelayDocumentCache.remove(activeWorkspaceId(), docId);
        });
    },

    setHostConnected: (connected) => {
      set({ hostConnected: connected });

      if (!connected) {
        // Clear state on disconnect
        set({
          authenticated: false,
          error: null,
        });
      }
    },

    setAuthenticated: (authenticated, opts) => {
      set({ authenticated });

      // Fetch document list when authenticated, then refresh any stale cached
      // docs — unless the caller opts out (relay-doc boot, where the WS handshake
      // fetches once on its own).
      if (authenticated && docProvider && !opts?.skipFetch) {
        get().fetchDocumentList()
          .then((listed) => (listed ? get().refreshStaleCachedDocuments() : undefined))
          .catch(console.error);
      }
    },

    refreshDocumentList: () => {
      // Guard: nothing to refresh when signed out or without a live provider.
      // Keeps focus/visibility/online listeners cheap and side-effect-free in
      // the common signed-out / local-only-doc case.
      if (!docProvider || !get().authenticated) return;
      get()
        .fetchDocumentList()
        .then((listed) => (listed ? get().refreshStaleCachedDocuments() : undefined))
        .catch((e) => console.error('[relayDocumentStore] auto-refresh failed:', e));
    },

    clearRelayDocuments: () => {
      // Clear this host's relay docs from the registry, but keep the
      // offline-available ones visible (as cached) so a hard-disconnect doesn't
      // make cached relay docs disappear (JP-324). Their durable copies in
      // RelayDocumentCache outlive this clear; reconnect re-promotes them to
      // live. Scoped by host so other workspaces are untouched.
      const connection = useConnectionStore.getState();
      const host = connection.host?.address;
      if (host) {
        const offlineIds = new Set(RelayDocumentCache.getCachedIds(activeWorkspaceId()));
        useDocumentRegistry.getState().clearRemoteDocuments(host, offlineIds);
      }

      set({
        relayDocuments: {},
        loadingDocs: new Set(),
        documentCache: {},
        hostConnected: false,
        authenticated: false,
        lastSyncAt: null,
        error: null,
        isLoadingList: false,
      });
    },

    setError: (error) => {
      set({ error });
    },

    isRelayDocument: (docId) => {
      return docId in get().relayDocuments;
    },

    getMetadata: (docId) => {
      return get().relayDocuments[docId];
    },

    getCachedDocument: (docId) => {
      return get().documentCache[docId];
    },
    
    isAvailableOffline: (docId) => {
      // Check in-memory cache first
      if (get().documentCache[docId]) return true;
      // Check registry cache
      if (useDocumentRegistry.getState().getDocumentContent(docId)) return true;
      // Check persistent cache
      return RelayDocumentCache.has(activeWorkspaceId(), docId);
    },
    
    getOfflineDocumentIds: () => {
      return RelayDocumentCache.getCachedIds(activeWorkspaceId());
    },
    
    refreshStaleCachedDocuments: async () => {
      if (!docProvider) {
        console.log('[relayDocumentStore] Cannot refresh: not connected');
        return;
      }

      // Only consider docs cached *from the currently connected relay*.
      // Cached entries from a different host are left alone so switching
      // relays doesn't wipe their offline copies.
      const workspaceId = activeWorkspaceId();
      const cachedIds = RelayDocumentCache.getCachedIds(workspaceId);
      if (cachedIds.length === 0) {
        return;
      }

      console.log(
        `[relayDocumentStore] Checking ${cachedIds.length} cached documents for staleness`,
      );

      // Get document list to check versions
      const relayDocs = get().relayDocuments;
      let refreshed = 0;
      let asked = 0;
      let stranded = 0;

      // A copy's sync data is refreshed with it: opened offline, the document
      // follows that, and older sync data would replace the newer copy
      // (DSK-318). Once for every copy, since earlier builds didn't, and again
      // at the next start if some of it failed.
      const { prefetchYdoc } = await import('../collaboration/prefetchYdoc');
      const caughtUpKey = `docushark-sync-data-caught-up:${activeWorkspaceId()}`;
      const catchUp = !catchUpTried.has(caughtUpKey) && localStorage.getItem(caughtUpKey) === null;
      if (catchUp) catchUpTried.add(caughtUpKey);
      let complete = true;

      for (const docId of cachedIds) {
        // A switch of workspace makes the rest someone else's business: these
        // aren't gone for not being in the list read above (DSK-320).
        if (activeWorkspaceId() !== workspaceId) return;

        // JP-108: never stale-refresh the doc in an active collab session — its
        // content is owned by the live CRDT (relay-mediated + relay-persisted).
        // Invalidating/re-fetching its REST body would race the merge.
        if (isCollabContentDoc(docId)) continue;

        const remoteMeta = relayDocs[docId];
        if (!remoteMeta) {
          // The cache entry was recorded under this host, but the server
          // no longer lists it — deleted, wiped, or share revoked. The
          // offline copy is unreachable through the normal UX, so drop
          // it rather than logging on every reconnect forever.
          //
          // EXCEPT when the cached copy has offline edits still queued for
          // replay (JP-106). Evicting it here would destroy unsynced work
          // before the sync queue gets a chance to push it — and a doc
          // that diverged to a relay-unknown id is exactly the case the
          // server "doesn't list." Preserve it; the queue will reconcile.
          if (getSyncStateManager().hasPendingChanges(docId)) {
            console.warn(
              `[relayDocumentStore] Keeping cached doc ${docId} not listed by relay: ` +
                'it has unsynced offline edits queued for replay.',
            );
            continue;
          }
          // The list can be from just before it was made or shared, and a relay
          // that has only started lists nothing at first (JP-395). So only what
          // the workspace says of the document itself counts.
          if (++asked > MAX_DELETION_PROBES) continue;
          const isGone = await docProvider.getDocument(docId).then(
            () => false,
            (e: unknown) => e instanceof RelayError && [403, 404, 410].includes(e.status),
          );
          if (!isGone || isCollabContentDoc(docId) || activeWorkspaceId() !== workspaceId) continue;
          // The relay lists it no longer, but we hold a cached copy — it was
          // deleted (or access revoked) while we were away. Don't silently drop
          // it: route through the same reaction as a live Deleted event (JP-175)
          // so the copy is preserved in Trash (or, if it's the open doc, demoted
          // to local) instead of vanishing on reconnect. strandOrDemoteDeletedDoc
          // reads the cached/in-memory copy, trashes it, and clears the relay
          // bookkeeping + offline cache. No deleter id → treated as foreign.
          try {
            get().strandOrDemoteDeletedDoc(docId);
            stranded++;
          } catch (error) {
            console.warn(
              `[relayDocumentStore] Failed to strand orphaned cache entry ${docId}:`,
              error,
            );
          }
          continue;
        }

        const cachedMeta = RelayDocumentCache.getMeta(activeWorkspaceId(), docId);
        if (!cachedMeta) continue;

        // Check if cache is stale (compare modifiedAt timestamps)
        const isStale = remoteMeta.modifiedAt > cachedMeta.cachedAt;

        if (isStale) {
          console.log(`[relayDocumentStore] Refreshing stale cached document: ${docId}`);
          try {
            // Its sync data first: if that fails, the copy stays stale, and both
            // are tried again. The other way round it would stay behind for good.
            if ((await prefetchYdoc(docId, { refresh: true })) === 'failed') continue;
            // Clear memory cache to force re-fetch
            set((state) => {
              const documentCache = { ...state.documentCache };
              delete documentCache[docId];
              return { documentCache };
            });
            useDocumentRegistry.getState().invalidateContent(docId);

            // Re-fetch from server (this will update the cache)
            await get().loadRelayDocument(docId);
            refreshed++;
          } catch (error) {
            console.warn(`[relayDocumentStore] Failed to refresh ${docId}:`, error);
          }
        } else if (catchUp && (await prefetchYdoc(docId, { refresh: true })) === 'failed') {
          complete = false;
        }
      }
      if (catchUp && complete) localStorage.setItem(caughtUpKey, '1');

      if (refreshed > 0) {
        console.log(`[relayDocumentStore] Refreshed ${refreshed} stale cached documents`);
      }
      if (stranded > 0) {
        console.log(
          `[relayDocumentStore] Stranded ${stranded} cached document(s) no longer on the relay into Trash`,
        );
      }
    },
    
    warmupCache: async () => {
      console.log('[relayDocumentStore] Warming up cache from IndexedDB...');
      
      try {
        // Preload all cached documents into memory
        const preloaded = await RelayDocumentCache.preloadAll(activeWorkspaceId());
        
        if (preloaded.size === 0) {
          console.log('[relayDocumentStore] No cached documents to warm up');
          return;
        }
        
        // Add to in-memory cache and registry
        const registry = useDocumentRegistry.getState();
        const documentCache: Record<string, DiagramDocument> = {};
        
        for (const [docId, doc] of preloaded) {
          documentCache[docId] = doc;
          registry.setDocumentContent(docId, doc);
        }
        
        set((state) => ({
          documentCache: {
            ...state.documentCache,
            ...documentCache,
          },
        }));
        
        console.log(`[relayDocumentStore] Warmed up ${preloaded.size} documents`);
      } catch (error) {
        console.error('[relayDocumentStore] Cache warmup failed:', error);
      }
    },
  })
);

/** Get the current document provider */
export function getDocProvider(): DocumentProvider | null {
  return docProvider;
}

/**
 * True when there's a usable Cloud session: a REST/live-authenticated provider
 * AND a present, unexpired relay token. This is the single "signed in to cloud"
 * gate for list / refresh / transfer / connected-UI — it counts a REST-only
 * (cached) session as well as a live WS one, unlike `isRelayAuthenticated()`
 * (`connectionStore.status`, WS-only). Mirrors the gate `refreshDocumentList`
 * already uses (`docProvider && authenticated`), now shared so the manual
 * refresh, the transfer execution gate, and the connect menu agree.
 *
 * Imperative variant for closures (e.g. the transfer-service `isAuthenticated`).
 */
export function isCloudSignedIn(): boolean {
  if (!useRelayDocumentStore.getState().authenticated) return false;
  const conn = useConnectionStore.getState();
  return conn.token !== null && (conn.tokenExpiresAt === null || Date.now() < conn.tokenExpiresAt);
}

/**
 * Reactive hook for `isCloudSignedIn` — subscribes to BOTH the relay-doc auth
 * flag and the connection token/expiry so components re-render on change.
 * It renders again when the token lapses, though nothing else changes then
 * (DSK-94).
 */
export function useIsCloudSignedIn(): boolean {
  const authed = useRelayDocumentStore((s) => s.authenticated);
  const tokenUsable = useRelaySessionUsable();
  return authed && tokenUsable;
}

export default useRelayDocumentStore;
