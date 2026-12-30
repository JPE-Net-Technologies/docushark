/**
 * useDocumentBrowserModel — the headless engine behind the document browser.
 *
 * All the filtering / sorting / grouping / selection / transfer / collection
 * logic that used to live inside `DocumentBrowser.tsx` lives here, so it can be
 * driven by more than one chrome: the (legacy) Settings tab and the first-class
 * `DocumentsHome` surface (JP-218). The component(s) render the model; they own
 * no document logic of their own.
 *
 * Nothing here is presentational — it returns plain data + callbacks. The card
 * rendering lives in `DocumentList`, which consumes this model.
 */

import { useState, useCallback, useMemo, useEffect } from 'react';
import { maybeInWorkspaceText, notMovedText, transferErrorCode, transferErrorText, type TransferErrorCode } from '../../services/transferErrors';
import { activeDocReadOnlyReason, readOnlyNotice, useDocumentRegistry, type ReadOnlyReason } from '../../store/documentRegistry';
import { activeWorkspaceId } from '../../store/activeWorkspace';
import {
  usePersistenceStore,
  loadDocumentFromStorage,
  saveDocumentToStorage,
} from '../../store/persistenceStore';
import {
  useConnectionStore,
  useIsRelayAuthenticated,
  useRelaySessionUsable,
  relaySessionUsable,
  useWorkspaceFullLately,
  workspaceFullLately,
} from '../../store/connectionStore';
import {
  useRelayDocumentStore,
  useIsCloudSignedIn,
  getDocProvider,
  NoRoomInTrashError,
} from '../../store/relayDocumentStore';
import { mayAddToWorkspace } from '../../store/workspaceRole';
import { RelayError } from '../../api/relayClient';
import { ensureCollabSessionForDoc } from '../../collaboration/ensureCollabSession';
import {
  computeOfflineStatus,
  makeAvailableOffline,
  type OfflineProgress,
  type OfflineStatus,
} from '../../store/offlineAvailability';
import { useUserStore } from '../../store/userStore';
import {
  useUIPreferencesStore,
  type DocumentBrowserSort,
} from '../../store/uiPreferencesStore';
import {
  MAX_COLLECTION_NAME_LENGTH,
  isWorkspaceCollection,
  useCollectionStore,
  type Collection,
  type CollectionScope,
} from '../../store/collectionStore';
import {
  assignDocumentsScoped,
  docScopeOf,
  mayMoveDocument,
  reachesWorkspace,
  syncedActions,
} from '../../store/collectionSync';
import { areCollectionsAsked, useCollectionsHere, type CollectionsStatus } from '../../store/workspaceCollections';
import { exportAndDownloadDocumentArchive, importDocumentArchive } from '../../storage/DocumentArchiveService';
import { flushPendingPageDeletes } from '../../store/pendingPageDeleteStore';
import { getTransferService, type TransferState } from '../../services/DocumentTransferService';
import { useTransferStore, isMoveUnderWay, whereMoving } from '../../store/transferStore';
import { purgeLocalDocRoom } from '../../collaboration';
import { getDocumentMetadata } from '../../types/Document';
import { tagsMatch } from '../../types/DocumentTags';
import { isSyncedDocument, type DocumentRecord } from '../../types/DocumentRegistry';
import { useActiveWorkspaceName } from '../cloud/useSavedWorkspace';
import { confirmDialog, promptDialog, type PromptOptions } from '../confirm/confirmStore';
import { openDocumentById } from '../../services/openDocument';
import { peopleWith } from '../home/PeopleStack';
import { UNKNOWN_PERSON } from '../../store/workspaceDirectoryStore';

/** Document type axis the nav rail / filter row toggles. `'shared'` (JP-444)
 *  is relay-backed docs owned by someone other than the signed-in user. */
export type FilterMode = 'all' | 'local' | 'relay' | 'cached' | 'shared';

/**
 * A relay-backed doc someone else owns and this user can see (JP-444). Owner
 * identity comes from the relay listing; docs without owner metadata (older
 * relays, caches that never captured it) are excluded rather than guessed.
 */
export function isSharedWithMe(record: DocumentRecord, userId: string | undefined): boolean {
  if (!isSyncedDocument(record) || !userId) return false;
  return !!record.ownerId && record.ownerId !== userId;
}

/** What a new collection is asked for with, from the sidebar, a card or a selection. */
const NEW_COLLECTION: PromptOptions = {
  title: 'New collection',
  label: 'Collection name',
  placeholder: 'e.g. Q3 Planning',
  maxLength: MAX_COLLECTION_NAME_LENGTH,
  confirmLabel: 'Create',
};

/** Section key for documents that belong to no collection. */
export const UNASSIGNED_KEY = '__unassigned__';

/**
 * Bucket an already-filtered document list into collection sections.
 *
 * Sections describe what's IN the list, so a collection contributing nothing
 * gets no section (JP-477). Emitting one per collection regardless meant that
 * narrowing to a single collection still rendered every *other* collection as a
 * header over "No documents in this collection." — the list contradicting the
 * filter the user had just applied. An empty section has no job to do here
 * anyway: there's no drag-and-drop for it to be a drop target of, and the rail
 * already lists every collection with its count.
 *
 * Order follows `collections` (as in the rail) rather than the order documents
 * happen to appear in, with unassigned always last.
 */
export function buildGroupedSections(
  documentList: DocumentRecord[],
  assignments: Record<string, string | undefined>,
  collectionsMap: Record<string, Collection | undefined>,
  collections: Collection[],
): GroupedSection[] {
  const buckets = new Map<string, DocumentRecord[]>();
  for (const doc of documentList) {
    const cid = assignments[doc.id];
    // An assignment pointing at a collection that no longer exists falls back
    // to unassigned rather than minting a phantom section.
    const key = cid && collectionsMap[cid] ? cid : UNASSIGNED_KEY;
    const arr = buckets.get(key);
    if (arr) arr.push(doc);
    else buckets.set(key, [doc]);
  }

  const sections: GroupedSection[] = [];
  for (const c of collections) {
    const docs = buckets.get(c.id);
    if (docs && docs.length > 0) sections.push({ key: c.id, collection: c, docs });
  }
  const unassigned = buckets.get(UNASSIGNED_KEY);
  if (unassigned && unassigned.length > 0) {
    sections.push({ key: UNASSIGNED_KEY, collection: null, docs: unassigned });
  }
  return sections;
}

export function compareRecords(a: DocumentRecord, b: DocumentRecord, sort: DocumentBrowserSort): number {
  switch (sort) {
    case 'modified-desc':
      return b.modifiedAt - a.modifiedAt;
    case 'modified-asc':
      return a.modifiedAt - b.modifiedAt;
    case 'name-asc':
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    case 'name-desc':
      return b.name.localeCompare(a.name, undefined, { sensitivity: 'base' });
    case 'created-desc':
      return b.createdAt - a.createdAt;
    case 'size-desc':
    case 'size-asc': {
      // Docs without a recorded size (local docs, pre-JP-443 relay entries)
      // sort after every sized doc in either direction, then by recency.
      const av = a.sizeBytes;
      const bv = b.sizeBytes;
      if (av === undefined && bv === undefined) return b.modifiedAt - a.modifiedAt;
      if (av === undefined) return 1;
      if (bv === undefined) return -1;
      return sort === 'size-desc' ? bv - av : av - bv;
    }
  }
}

/**
 * What to tell the user about a failed transfer: the text for its cause
 * (`code`, DSK-33), or its own message when nothing classified it, so a useful
 * detail is never swallowed. The cause comes from the relay's status and error
 * code, not from words in the message, which the relay is free to reword.
 */
export function friendlyTransferError(raw: string | undefined, code?: TransferErrorCode): string {
  return transferErrorText(raw, code);
}

/**
 * JP-375 tombstone prompt: the relay refused the upload because the id is
 * deleted/tombstoned. The dialog layer is yes/no only, so this is two-step —
 * "Upload as a new copy" is the one-click, non-destructive default; "Restore
 * original" is a deliberate second confirm (it resurrects the doc for everyone
 * and is Owner/admin-gated server-side).
 */
async function promptTombstonedPublish(): Promise<'new-copy' | 'restore-original' | 'cancel'> {
  const uploadCopy = await confirmDialog({
    title: 'This document was deleted on the relay',
    message: 'Upload your copy as a new document?',
    details: 'Choose “Restore original” instead to bring the deleted document back for everyone.',
    confirmLabel: 'Upload as new copy',
    cancelLabel: 'Restore original…',
  });
  if (uploadCopy) return 'new-copy';
  const restore = await confirmDialog({
    title: 'Restore the original document?',
    message:
      'This brings the deleted document back for everyone, replacing the deleted version.',
    confirmLabel: 'Restore original',
    cancelLabel: 'Cancel',
    danger: true,
  });
  return restore ? 'restore-original' : 'cancel';
}

export const SORT_LABELS: Record<DocumentBrowserSort, string> = {
  'modified-desc': 'Recently modified',
  'modified-asc': 'Least recently modified',
  'name-asc': 'Name (A–Z)',
  'name-desc': 'Name (Z–A)',
  'created-desc': 'Recently created',
  'size-desc': 'Largest first',
  'size-asc': 'Smallest first',
};

/** A grouping bucket: a collection (or the synthetic "Unassigned") + its docs. */
export interface GroupedSection {
  key: string;
  collection: Collection | null;
  docs: DocumentRecord[];
}

export interface DocumentBrowserModel {
  // Filtered data
  documentList: DocumentRecord[];
  groupedSections: GroupedSection[] | null;
  documentCounts: { total: number; local: number; relay: number; cached: number; shared: number };
  // Collections
  /**
   * The collections there are to choose from: the workspace's in their order,
   * then this device's in theirs. None of the workspace's until it's known that
   * they're this workspace's.
   */
  collections: Collection[];
  /** Whether the workspace's are known, on their way, or couldn't be read. */
  collectionsStatus: CollectionsStatus;
  /** Read them again. */
  handleRetryCollections: () => void;
  /** How many of the listed documents each has. */
  collectionCounts: Record<string, number>;
  /** What the workspace is called, or null while that isn't known. */
  workspaceName: string | null;
  /** Signed in, with a way to the workspace. */
  canReachWorkspace: boolean;
  /** The workspace would take a change to its collections from them. */
  mayChangeWorkspaceCollections: boolean;
  assignments: Record<string, string>;
  accentByDoc: Map<string, { name: string; color?: string }>;
  // Tags (JP-388)
  /** Case-insensitive union of tags across the registry — editor suggestions. */
  allTags: string[];
  handleSetTags: (docId: string, tags: string[]) => Promise<void>;
  /** Append tags to every selected (editable) document; warns about skips. */
  handleBulkAddTags: (tags: string[]) => Promise<void>;
  // Axis / view state
  filterMode: FilterMode;
  setFilterMode: (mode: FilterMode) => void;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  /** Nav-rail single-collection filter (null = no collection filter). */
  collectionFilter: string | null;
  setCollectionFilter: (id: string | null) => void;
  /** The collection it's on. */
  chosenCollection: Collection | null;
  view: ReturnType<typeof useUIPreferencesStore.getState>['documentBrowserView'];
  sort: DocumentBrowserSort;
  groupBy: ReturnType<typeof useUIPreferencesStore.getState>['documentBrowserGroupBy'];
  setView: (v: ReturnType<typeof useUIPreferencesStore.getState>['documentBrowserView']) => void;
  setSort: (s: DocumentBrowserSort) => void;
  setGroupBy: (g: ReturnType<typeof useUIPreferencesStore.getState>['documentBrowserGroupBy']) => void;
  collapsedMap: Record<string, boolean>;
  toggleCollapsed: (key: string) => void;
  // Selection
  selectedIds: Set<string>;
  hasSelection: boolean;
  /** Those of the selection that they can put in a collection, or take out of one. */
  selectedToMove: DocumentRecord[];
  handleSelectToggle: (id: string, mods: { shift: boolean; meta: boolean }) => void;
  /** Select every document currently visible in the filtered list. */
  handleSelectAll: () => void;
  clearSelection: () => void;
  // Dialog state
  pdfExportOpen: boolean;
  setPdfExportOpen: (v: boolean) => void;
  // Offline cache surfacing (JP-281)
  offlineStatuses: Map<string, OfflineStatus>;
  offlineProgress: Map<string, OfflineProgress>;
  // Flags / identity
  isInRelayMode: boolean;
  /**
   * A usable session whose provider is up: sharing and the other REST actions
   * reach the workspace. A session that ended keeps its token until it lapses
   * (DSK-94).
   */
  cloudSignedIn: boolean;
  isConnectedToHost: boolean;
  isHost: boolean;
  relaySessionUsable: boolean;
  connectedRelayAddress: string | undefined;
  isAvailableOffline: (id: string) => boolean;
  currentDocumentId: string | null;
  currentUser: ReturnType<typeof useUserStore.getState>['currentUser'];
  error: string | null;
  isLoading: boolean;
  transferPhase: ReturnType<typeof useTransferStore.getState>['phase'];
  transferDirection: ReturnType<typeof useTransferStore.getState>['direction'];
  // Document-level actions
  /** Where New creates the document right now (DSK-195). */
  newDocumentTarget: 'workspace' | 'local';
  /** Signed in with a usable relay session: the workspace choice is available. */
  canCreateInWorkspace: boolean;
  /** Their role lets them only view the workspace: nothing is made in it. */
  viewsOnly: boolean;
  /** The workspace had no room for one more connection a moment ago, so nothing is made in it now. */
  workspaceFull: boolean;
  handleNewDocument: () => void;
  /** The New menu's explicit workspace choice; a no-op when unavailable. */
  handleNewWorkspaceDocument: () => void;
  /** Always a local document, whatever the context. */
  handleNewLocalDocument: () => void;
  handleSave: () => void;
  handleRefresh: () => void;
  handleImport: () => void;
  handleExport: () => void;
  handleOpen: (docId: string) => Promise<boolean>;
  handleDelete: (docId: string) => Promise<void>;
  handlePermanentDelete: (docId: string) => Promise<void>;
  handleRename: (docId: string, newName: string) => void;
  handlePublishToRelay: (docId: string) => Promise<void>;
  handleMoveToPersonal: (docId: string) => Promise<void>;
  handleMakeAvailableOffline: (id: string) => Promise<void>;
  // Bulk actions
  handleBulkAssign: (collectionId: string | null) => void;
  handleBulkAssignNewCollection: () => void;
  handleBulkDelete: () => Promise<void>;
  handleBulkExport: () => Promise<void>;
  // Collection management
  /** Ask for a new collection and make it. Answers its id, or null for none. */
  handleCreateCollection: () => Promise<string | null>;
  handleRenameCollection: (collection: Collection) => void;
  /** Whether it was deleted: it asks first. */
  handleDeleteCollection: (collection: Collection) => Promise<boolean>;
  handleRecolor: (collection: Collection, color: string | undefined) => void;
  handleAssignToCollection: (docId: string, collectionId: string | null) => void;
  handleAssignNewCollectionFor: (docId: string) => void;
}

export function useDocumentBrowserModel(): DocumentBrowserModel {
  // Registry store
  const entries = useDocumentRegistry((s) => s.entries);
  const isFetchingRemote = useDocumentRegistry((s) => s.isFetchingRemote);
  const registryError = useDocumentRegistry((s) => s.error);
  const getFilteredDocuments = useDocumentRegistry((s) => s.getFilteredDocuments);

  // Persistence store
  const currentDocumentId = usePersistenceStore((s) => s.currentDocumentId);
  const newDocument = usePersistenceStore((s) => s.newDocument);
  const newWorkspaceDocument = usePersistenceStore((s) => s.newWorkspaceDocument);
  const saveDocument = usePersistenceStore((s) => s.saveDocument);
  const deleteDocument = usePersistenceStore((s) => s.deleteDocument);
  const permanentlyDeleteDocument = usePersistenceStore((s) => s.permanentlyDeleteDocument);
  const renameDocument = usePersistenceStore((s) => s.renameDocument);

  // Relay stores
  const isRelayLive = useIsRelayAuthenticated();
  const authenticated = useRelayDocumentStore((s) => s.authenticated);
  // "Signed in to cloud" — a usable session (REST-only cached OR live WS). Gates
  // list/refresh/transfer, distinct from `isConnectedToHost` (live WS), which
  // stays the source for the "Connected" vs "Signed in" label in DocumentsHome.
  const signedIn = useIsCloudSignedIn();
  const isLoadingList = useRelayDocumentStore((s) => s.isLoadingList);
  const relayStoreError = useRelayDocumentStore((s) => s.error);
  const fetchDocumentList = useRelayDocumentStore((s) => s.fetchDocumentList);
  const deleteFromHost = useRelayDocumentStore((s) => s.deleteFromHost);
  const trashRelayDocument = useRelayDocumentStore((s) => s.trashRelayDocument);
  const isAvailableOffline = useRelayDocumentStore((s) => s.isAvailableOffline);

  // Whether we have a usable relay session for *transfers*: a valid cached
  // token, not the live WS (see useRelaySessionUsable — transfers run over the
  // REST provider, which survives the per-doc WS teardown; JP-211).
  const relaySessionUsable = useRelaySessionUsable();

  // Currently-connected relay address (host:port) — drives per-card relay
  // badges and the "By relay" section ordering. "Connected" must mean *actually
  // connected*, not merely that a relay address is configured: opening a doc
  // calls `connectionStore.setHost(address)` (engine start) even while offline,
  // so keying off `host?.address` alone falsely flips every card to
  // connected/synced. Gate on the real WS-connected signal (`hostConnected`,
  // which only goes true on an authenticated connection).
  const relayHostAddress = useConnectionStore((s) => s.host?.address);
  const hostConnected = useRelayDocumentStore((s) => s.hostConnected);
  const connectedRelayAddress = hostConnected ? relayHostAddress : undefined;

  // User store
  const currentUser = useUserStore((s) => s.currentUser);

  // Transfer progress (Local ↔ Cloud)
  const transferPhase = useTransferStore((s) => s.phase);
  const transferDirection = useTransferStore((s) => s.direction);

  // UI preferences
  const view = useUIPreferencesStore((s) => s.documentBrowserView);
  const sort = useUIPreferencesStore((s) => s.documentBrowserSort);
  const groupBy = useUIPreferencesStore((s) => s.documentBrowserGroupBy);
  const collapsedMap = useUIPreferencesStore((s) => s.documentBrowserCollapsed);
  const setView = useUIPreferencesStore((s) => s.setDocumentBrowserView);
  const setSort = useUIPreferencesStore((s) => s.setDocumentBrowserSort);
  const setGroupBy = useUIPreferencesStore((s) => s.setDocumentBrowserGroupBy);
  const toggleCollapsed = useUIPreferencesStore((s) => s.toggleDocumentBrowserGroupCollapsed);

  // What's listed and counted is this workspace's. Switching to one without
  // documents changes no entry, so it's watched too (DSK-320).
  const workspaceId = useConnectionStore(activeWorkspaceId);

  // Collection store
  const storedCollections = useCollectionStore((s) => s.collections);
  const storedOf = useCollectionStore((s) => s.workspaceId);
  // Another tab's sign-in can take this one to another workspace while the last
  // one's collections are still here (`ensureCollabSession`). They're none of this one's.
  const isAnothers = storedOf !== null && storedOf !== workspaceId;
  const collectionsMap = useMemo(
    () =>
      isAnothers
        ? Object.fromEntries(Object.entries(storedCollections).filter(([, c]) => !isWorkspaceCollection(c)))
        : storedCollections,
    [storedCollections, isAnothers],
  );
  const assignments = useCollectionStore((s) => s.assignments);
  // Mutations route through `syncedActions` (collectionSync) so each change
  // writes through to the relay for relay-hosted docs (JP-159). The store stays
  // network-free; `syncedActions` is a stable module import (no dep needed).

  const collectionsStatus = useCollectionsHere();
  const workspaceName = useActiveWorkspaceName();

  // The workspace's, then this device's. Each has an order of its own, so the
  // numbers of the two say nothing of each other.
  const allCollections = useMemo<Collection[]>(
    () =>
      Object.values(collectionsMap).sort(
        (a, b) => Number(isWorkspaceCollection(b)) - Number(isWorkspaceCollection(a)) || a.order - b.order,
      ),
    [collectionsMap]
  );
  const collections = useMemo(
    () => (collectionsStatus === 'known' ? allCollections : allCollections.filter((c) => !isWorkspaceCollection(c))),
    [allCollections, collectionsStatus],
  );

  // Local state
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [collectionChosen, setCollectionFilter] = useState<string | null>(null);
  // One that goes away stops filtering the list with the same render, and for
  // good: it doesn't take the list back if it comes back.
  const chosenCollection = (collectionChosen !== null && collectionsMap[collectionChosen]) || null;
  const collectionFilter = chosenCollection?.id ?? null;
  useEffect(() => {
    if (collectionChosen !== collectionFilter) setCollectionFilter(null);
  }, [collectionChosen, collectionFilter]);
  const [pdfExportOpen, setPdfExportOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastSelectedId, setLastSelectedId] = useState<string | null>(null);
  // Offline-cache surfacing (JP-281): passive per-doc status + in-flight prefetch progress.
  const [offlineStatuses, setOfflineStatuses] = useState<Map<string, OfflineStatus>>(new Map());
  const [offlineProgress, setOfflineProgress] = useState<Map<string, OfflineProgress>>(new Map());

  // The workspace's views (Cloud, Shared with me, Offline) and sharing follow a
  // usable session, not the live socket. The socket is connected only while a
  // workspace document is open, and drops with the network, while the list is
  // the registry's either way (DSK-94). Sharing goes through the REST provider,
  // as transfers do (JP-211).
  const isInRelayMode = relaySessionUsable;
  const isConnectedToHost = isRelayLive && authenticated;
  const isHost = false;

  // Filtered + sorted documents (flat list — the same list used to drive grouping).
  const documentList = useMemo(() => {
    const allDocs = getFilteredDocuments();
    let filtered = allDocs;
    if (filterMode === 'local') {
      filtered = allDocs.filter((d) => d.type === 'local');
    } else if (filterMode === 'relay') {
      // The workspace's documents, in offline mode too: a dropped connection
      // makes each a cached record, and they're the same documents (DSK-94).
      filtered = allDocs.filter(isSyncedDocument);
    } else if (filterMode === 'cached') {
      filtered = allDocs.filter((d) => d.type === 'cached');
    } else if (filterMode === 'shared') {
      filtered = allDocs.filter((d) => isSharedWithMe(d, currentUser?.id));
    }

    // Nav-rail single-collection filter (DocumentsHome). Independent of the
    // type axis above so "Local + Collection X" composes naturally.
    if (collectionFilter !== null) {
      filtered = filtered.filter((d) => assignments[d.id] === collectionFilter);
    }

    // Search (JP-387): plain query matches name OR tags; a `#` prefix targets
    // tags only (chips fill `#tag` in, so tag filtering IS the search). A bare
    // `#` lists every tagged document. Case-insensitive substring throughout.
    if (searchQuery.trim()) {
      const query = searchQuery.trim().toLowerCase();
      const tagOnly = query.startsWith('#');
      const needle = tagOnly ? query.slice(1) : query;
      filtered = filtered.filter((d) => {
        const tagHit = tagsMatch(d.tags, needle);
        return tagOnly ? tagHit : d.name.toLowerCase().includes(needle) || tagHit;
      });
    }

    return [...filtered].sort((a, b) => compareRecords(a, b, sort));
  }, [entries, workspaceId, getFilteredDocuments, filterMode, collectionFilter, assignments, searchQuery, sort, currentUser?.id]);

  // Case-insensitive union of tags across the whole registry — NOT the
  // filtered documentList, so an active search doesn't starve the tag editor's
  // suggestions. First-seen casing wins, sorted for stable menus.
  const allTags = useMemo(() => {
    const seen = new Map<string, string>();
    for (const entry of Object.values(entries)) {
      for (const tag of entry.record.tags ?? []) {
        const key = tag.toLowerCase();
        if (!seen.has(key)) seen.set(key, tag);
      }
    }
    return Array.from(seen.values()).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' }),
    );
  }, [entries]);

  // JP-281: compute each relay-backed doc's offline-ready status from local
  // caches (network-free). Recomputes when the list or registry changes so the
  // badge reflects view-driven caching that lands in the background.
  useEffect(() => {
    let cancelled = false;
    const records = documentList.filter((d) => d.type !== 'local');
    if (records.length === 0) {
      setOfflineStatuses((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    // allSettled (not all): one doc whose status can't be computed must not wipe
    // every other doc's badge. Merge results so unaffected entries keep their
    // refs, and prune statuses for docs that left the list.
    const liveIds = new Set(records.map((r) => r.id));
    void Promise.allSettled(records.map((r) => computeOfflineStatus(r))).then((results) => {
      if (cancelled) return;
      setOfflineStatuses((prev) => {
        const next = new Map(prev);
        results.forEach((res, i) => {
          if (res.status === 'fulfilled') next.set(records[i]!.id, res.value);
        });
        for (const id of next.keys()) {
          if (!liveIds.has(id)) next.delete(id);
        }
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [documentList]);

  // JP-281: proactively cache a doc's body + all referenced blobs for offline use.
  const handleMakeAvailableOffline = useCallback(async (id: string) => {
    const record = useDocumentRegistry.getState().getRecord(id);
    if (!record) return;
    setOfflineProgress((m) => new Map(m).set(id, { done: 0, total: 0 }));
    try {
      const status = await makeAvailableOffline(record, (p) => {
        setOfflineProgress((m) => new Map(m).set(id, p));
      });
      setOfflineStatuses((m) => new Map(m).set(id, status));
    } catch (e) {
      console.warn('[DocumentBrowser] Make available offline failed:', id, e);
    } finally {
      setOfflineProgress((m) => {
        const next = new Map(m);
        next.delete(id);
        return next;
      });
    }
  }, []);

  // Bucket documents by collection when grouping is enabled.
  const groupedSections = useMemo<GroupedSection[] | null>(
    () =>
      groupBy === 'collection'
        ? buildGroupedSections(documentList, assignments, collectionsMap, allCollections)
        : null,
    [groupBy, documentList, assignments, collectionsMap, allCollections],
  );

  // Counted over what the list shows, which leaves out what's in the
  // assignments of other workspaces' documents and of ones that are gone.
  const collectionCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const { id } of getFilteredDocuments()) {
      const collectionId = assignments[id];
      if (collectionId) counts[collectionId] = (counts[collectionId] ?? 0) + 1;
    }
    return counts;
  }, [entries, workspaceId, getFilteredDocuments, assignments]);

  // Count documents by type. JP-370: relay-backed docs (remote/cached) are
  // scoped to the ACTIVE workspace — same as the list (getFilteredDocuments) —
  // so the nav-rail badges don't sum across every workspace still resident in
  // the registry (a count/list mismatch + a minor cross-workspace count leak).
  // Local docs are workspace-agnostic.
  const documentCounts = useMemo(() => {
    const inActiveWs = (d: DocumentRecord): boolean =>
      d.type === 'local' || (isSyncedDocument(d) && d.workspaceId === workspaceId);
    const allDocs = Object.values(entries)
      .map((e) => e.record)
      .filter(inActiveWs);
    return {
      total: allDocs.length,
      local: allDocs.filter((d) => d.type === 'local').length,
      relay: allDocs.filter(isSyncedDocument).length,
      cached: allDocs.filter((d) => d.type === 'cached').length,
      shared: allDocs.filter((d) => isSharedWithMe(d, currentUser?.id)).length,
    };
  }, [entries, workspaceId, currentUser?.id]);

  // Clear selection when the visible list changes meaningfully.
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(documentList.map((d) => d.id));
      const next = new Set<string>();
      for (const id of prev) if (visible.has(id)) next.add(id);
      return next.size === prev.size ? prev : next;
    });
  }, [documentList]);

  // Handlers
  // New creates where you are working (DSK-195): a workspace document when
  // signed in with a usable relay session, unless the Local filter is on, and a
  // local document otherwise. "New local document" stays an explicit choice.
  // A full workspace has no live connection to give, and a new document has no
  // copy here to work on without one.
  const viewsOnly = !mayAddToWorkspace(currentUser?.role);
  const workspaceFull = useWorkspaceFullLately();
  const canCreateInWorkspace = signedIn && relaySessionUsable && !viewsOnly && !workspaceFull;
  // Read again with each render: a session that ends clears `signedIn` too.
  // Collections need no live connection, so a full workspace takes them all the same.
  const canReachWorkspace = relaySessionUsable && reachesWorkspace();
  const mayChangeWorkspaceCollections = canReachWorkspace && !viewsOnly;
  const newDocumentTarget: 'workspace' | 'local' =
    canCreateInWorkspace && filterMode !== 'local' ? 'workspace' : 'local';

  const createInWorkspace = useCallback(() => {
    void newWorkspaceDocument().then((result) => {
      if (result.ok) return;
      void import('../../store/notificationStore').then(({ useNotificationStore }) => {
        useNotificationStore
          .getState()
          .warning(
            `Couldn't create the document in your workspace (${result.error}). It's a local document instead; you can move it to your workspace later.`,
          );
      });
    });
  }, [newWorkspaceDocument]);

  const handleNewDocument = useCallback(() => {
    if (newDocumentTarget === 'local') {
      newDocument();
      // Signed in, but not able to make it there: say why, once per
      // New. Signed out, local is simply what New means, so stay quiet.
      if (signedIn && filterMode !== 'local') {
        void import('../../store/notificationStore').then(({ useNotificationStore }) => {
          useNotificationStore
            .getState()
            .info(
              viewsOnly
                ? 'You can only view this workspace, so this is a local document.'
                : workspaceFull
                  ? "Your workspace is full right now, so this is a local document. Move it to your workspace when there's room."
                  : "You're offline, so this is a local document. Move it to your workspace when you're back online.",
            );
        });
      }
      return;
    }
    createInWorkspace();
  }, [newDocumentTarget, newDocument, createInWorkspace, signedIn, filterMode, viewsOnly, workspaceFull]);

  /** The New menu's explicit choices: workspace (when available) and local. */
  const handleNewWorkspaceDocument = useCallback(() => {
    if (canCreateInWorkspace) createInWorkspace();
  }, [canCreateInWorkspace, createInWorkspace]);
  const handleNewLocalDocument = useCallback(() => newDocument(), [newDocument]);
  const handleSave = useCallback(() => saveDocument(), [saveDocument]);

  // Single shared refresh path — used by the on-open mount effect AND the manual
  // Refresh button. Reconcile LOCAL docs from the authoritative index every time
  // (unconditional; local docs drift even offline — renames/creates that an
  // individual registerLocal path missed), then refetch REMOTE when connected.
  const handleRefresh = useCallback(() => {
    useDocumentRegistry
      .getState()
      .reconcileLocalDocuments(usePersistenceStore.getState().getDocumentList());
    // A failure is in the list's own `error`.
    if (signedIn || isHost) void fetchDocumentList().catch(() => undefined);
  }, [fetchDocumentList, signedIn, isHost]);

  /** The workspace's collections are read with its documents. */
  const handleRetryCollections = useCallback(
    () => void fetchDocumentList().catch(() => undefined),
    [fetchDocumentList],
  );
  useEffect(() => {
    if (collectionsStatus === 'loading' && canReachWorkspace && !areCollectionsAsked()) handleRetryCollections();
  }, [collectionsStatus, canReachWorkspace, handleRetryCollections]);

  // Delegates: the palette's quick-open needs the same behaviour and cannot
  // call a hook, so the implementation moved to services/openDocument and this
  // is the browser's binding to it. See that module for why it is worth sharing
  // rather than writing twice.
  const handleOpen = useCallback((docId: string) => openDocumentById(docId), []);

  // Soft delete → Trash, no confirm/toast — shared by the per-card and bulk
  // paths (which own their own confirmation policy). Relay docs hard-delete on
  // the relay (no relay-side soft-delete yet — JP-294) but the deleter keeps a
  // recoverable stranded copy in their own Trash. Local docs move to the local
  // Trash. Returns whether the document was deleted, so callers report only
  // what happened.
  //
  // A workspace document, live or an offline copy, is deleted on the relay or
  // not at all: an offline copy dropped from this device came back with the
  // next list. Callers check `workspaceDeleteBlocked` first, with a message. A
  // delete that fails says why (`DeleteRefusal`): nothing is reported as done
  // that wasn't.
  //
  // Returns why the document wasn't deleted, or null when it was.
  const performDelete = useCallback(
    async (docId: string): Promise<DeleteRefusal | null> => {
      const entry = entries[docId];
      if (!entry) return 'failed';
      if (whereMoving(docId) !== null) return 'moving';
      const record = entry.record;
      if (isSyncedDocument(record)) {
        try {
          await trashRelayDocument(docId);
        } catch (error) {
          console.error('Failed to delete relay document:', error);
          // The document is still there: keep its local writing cache, which
          // may hold edits not yet synced.
          return refusalOf(error);
        }
        // Purge the doc's local prose CRDT room so its y-indexeddb DB doesn't
        // linger forever (leaveDocument keeps room data on disk; nothing else
        // cleans it on delete) and can't stale-merge if the id is ever reused.
        // Best-effort: a no-op if the doc is currently open (its room is locked).
        await purgeLocalDocRoom(docId);
        return null;
      }
      // The Trash had no room to keep it (storage full): nothing was deleted.
      return deleteDocument(docId) ? null : 'no-room';
    },
    [entries, trashRelayDocument, deleteDocument]
  );

  // Per-card soft delete. Local docs are one click — recoverable, so the
  // guard is an Undo toast instead of a confirm. Workspace (remote) docs keep
  // a styled confirm: the delete affects every member, and Undo can't
  // round-trip (Trash restore always produces a *local* copy).
  const handleDelete = useCallback(
    async (docId: string) => {
      const entry = entries[docId];
      if (!entry) return;
      const record = entry.record;
      const { useNotificationStore } = await import('../../store/notificationStore');
      if (isSyncedDocument(record)) {
        const blocked = workspaceDeleteBlocked();
        if (blocked) {
          reportRefusal(record.name, blocked);
          return;
        }
        const ok = await confirmDialog({
          title: `Delete “${record.name}”?`,
          message: 'It’s removed from the workspace for everyone.',
          details: 'A recoverable copy is kept in your Trash.',
          confirmLabel: 'Delete',
          danger: true,
        });
        if (!ok) return;
      }
      const refusal = await performDelete(docId);
      if (refusal) {
        reportRefusal(record.name, refusal);
        // Deleted, or not found, elsewhere: the list catches up.
        if (refusal === 'gone' || refusal === 'not-found') refreshAfterRefusal(fetchDocumentList);
        return;
      }
      if (record.type === 'local') {
        useNotificationStore.getState().success(`“${record.name}” moved to Trash`, {
          actionLabel: 'Undo',
          onAction: () => {
            void (async () => {
              const { useTrashStore, notRestored } = await import('../../store/trashStore');
              const restored = await useTrashStore.getState().restore(docId);
              if (!restored) useNotificationStore.getState().error(notRestored(docId, record.name));
            })();
          },
          duration: 8000,
        });
      } else {
        useNotificationStore
          .getState()
          .success(`“${record.name}” removed — a recoverable copy is in your Trash`);
      }
    },
    [entries, performDelete, fetchDocumentList]
  );

  // Permanent delete → bypass the Trash. Relay docs hard-delete on the relay
  // and keep NO local copy (other editors still strand it). Local docs are
  // hard-removed and their blobs released; the card asked first. A workspace
  // document, live or an offline copy, is checked as for the Trash before
  // anything is asked, and asked about here.
  const handlePermanentDelete = useCallback(
    async (docId: string) => {
      const entry = entries[docId];
      if (!entry) return;
      const record = entry.record;
      if (whereMoving(docId) !== null) {
        reportRefusal(record.name, 'moving');
        return;
      }
      if (isSyncedDocument(record)) {
        const blocked = workspaceDeleteBlocked();
        if (blocked) {
          reportRefusal(record.name, blocked);
          return;
        }
        const ok = await confirmDialog({
          title: `Delete “${record.name}” permanently?`,
          message: 'It’s removed from the workspace for everyone, and no copy is kept in your Trash. This cannot be undone.',
          confirmLabel: 'Delete permanently',
          danger: true,
        });
        if (!ok) return;
        try {
          // Its stored copy goes with it: the open document is left first,
          // or its next save would bring it back as a personal one.
          await deleteFromHost(docId, { leaveOpenDocument: true });
        } catch (error) {
          console.error('Failed to permanently delete relay document:', error);
          const refusal = refusalOf(error);
          reportRefusal(record.name, refusal);
          if (refusal === 'gone' || refusal === 'not-found') refreshAfterRefusal(fetchDocumentList);
          return;
        }
        await purgeLocalDocRoom(docId);
      } else {
        permanentlyDeleteDocument(docId);
      }
      // The doc is gone from the active set — drop its collection enrollment so
      // the collection stops counting it as a member (JP-418). Network-free;
      // the relay copy is already deleted above.
      useCollectionStore.getState().assignDocument(docId, null);
    },
    [entries, deleteFromHost, permanentlyDeleteDocument, fetchDocumentList]
  );

  // Rename any listed document. The open doc renames through the live editor
  // path; every other doc goes through `renameDocumentById`, which handles
  // local + relay — previously non-open renames silently no-oped here.
  const handleRename = useCallback(
    (docId: string, newName: string) => {
      if (docId === currentDocumentId) {
        // The live editor path refuses a read-only document (a rename can be
        // under way when the switch comes): say why, as for any other document.
        const readOnly = activeDocReadOnlyReason();
        if (readOnly === null) {
          renameDocument(newName);
          return;
        }
        void (async () => {
          const { useNotificationStore } = await import('../../store/notificationStore');
          useNotificationStore.getState().error(`Couldn’t rename — ${readOnlyNote(readOnly)}.`);
        })();
        return;
      }
      void (async () => {
        const res = await usePersistenceStore.getState().renameDocumentById(docId, newName);
        if (!res.ok) {
          const { useNotificationStore } = await import('../../store/notificationStore');
          const note = cantChangeNote(res.reason);
          useNotificationStore
            .getState()
            .error(
              note
                ? `Couldn’t rename — ${note}.`
                : res.reason === 'not-found'
                  ? 'Couldn’t rename — the document wasn’t found.'
                  : 'Couldn’t rename — check your connection and try again.',
            );
        }
      })();
    },
    [currentDocumentId, renameDocument]
  );

  // Persist one document's tags (JP-388), surfacing failures as toasts.
  const handleSetTags = useCallback(async (docId: string, tags: string[]) => {
    const res = await usePersistenceStore.getState().setDocumentTags(docId, tags);
    if (!res.ok) {
      const { useNotificationStore } = await import('../../store/notificationStore');
      const note = cantChangeNote(res.reason);
      useNotificationStore
        .getState()
        .error(
          note
            ? `Couldn’t update tags — ${note}.`
            : res.reason === 'version-conflict'
              ? 'The workspace copy changed since you opened the list — refresh and try tagging again.'
              : res.reason === 'not-found'
                ? 'Couldn’t update tags — the document wasn’t found.'
                : 'Couldn’t update tags — check your connection and try again.',
        );
    }
  }, []);

  // Bulk tagging (JP-388): APPEND the given tags to every selected editable
  // document (never removes). Offline/cached and permission-blocked docs are
  // skipped with one summary toast — the strongest lever for organizing an
  // existing archive.
  const handleBulkAddTags = useCallback(
    async (tags: string[]) => {
      if (tags.length === 0) return;
      const ids = Array.from(selectedIds);
      let applied = 0;
      let skipped = 0;
      for (const id of ids) {
        const record = entries[id]?.record;
        if (!record) continue;
        const editable =
          canEdit(record, currentUser?.id, currentUser?.role) &&
          (record.type === 'local' || (record.type === 'remote' && relaySessionUsable));
        if (!editable) {
          skipped += 1;
          continue;
        }
        const res = await usePersistenceStore
          .getState()
          .setDocumentTags(id, [...(record.tags ?? []), ...tags]);
        if (res.ok) applied += 1;
        else skipped += 1;
      }
      if (skipped > 0) {
        const { useNotificationStore } = await import('../../store/notificationStore');
        useNotificationStore
          .getState()
          .warning(`Tagged ${applied} of ${ids.length} — ${skipped} couldn’t be updated`);
      }
    },
    [selectedIds, entries, currentUser, relaySessionUsable],
  );

  const handlePublishToRelay = useCallback(
    async (docId: string) => {
      if (!currentUser?.id) return;
      // Moved now, it couldn't be edited until there's room: there it needs a live connection first.
      if (workspaceFullLately()) {
        const { useNotificationStore } = await import('../../store/notificationStore');
        useNotificationStore.getState().warning("Your workspace is full right now. Move the document when there's room.");
        return;
      }
      if (isMoveUnderWay()) {
        const { useNotificationStore } = await import('../../store/notificationStore');
        useNotificationStore.getState().warning('A document transfer is already in progress.');
        return;
      }
      const service = getTransferService();
      if (!service) {
        const { useNotificationStore } = await import('../../store/notificationStore');
        useNotificationStore.getState().error('Transfer service not ready');
        return;
      }

      // Persist any unsaved edits before snapshotting for transfer. A page
      // deleted moments ago waits out its Undo; delete it before the copy (DSK-260).
      if (docId === currentDocumentId) {
        flushPendingPageDeletes();
        try {
          saveDocument();
        } catch (error) {
          console.error('[documents] a document could not be saved before a move:', error);
          const { useNotificationStore } = await import('../../store/notificationStore');
          useNotificationStore.getState().error('There’s no room on this device to save this document first, so it wasn’t moved.');
        }
        // What's moved is the stored copy, which isn't what's on the screen now.
        if (usePersistenceStore.getState().isDirty) return;
      }

      useTransferStore.getState().begin(docId, 'to-relay');
      // What was moved is listed by then. A new list can take long, or never come, so nothing waits for it.
      const listAgain = () => void fetchDocumentList().catch((error) => console.warn('[documents] no new list after a move:', error));
      try {
        const to = { relay: useConnectionStore.getState().host?.address ?? 'unknown', workspace: activeWorkspaceId() };
        const onProgress = (phase: TransferState) =>
          useTransferStore.getState().setPhase(phase);
        let result = await service.transferToRelay(docId, { onProgress });

        // JP-375: the relay tombstoned this id (deleted, or restored under a new
        // id) and refused the blind re-create. Offer the two safe paths instead of
        // dead-ending: upload the local copy as a NEW document (non-destructive
        // default), or deliberately restore the original for everyone.
        if (result.tombstoned) {
          const choice = await promptTombstonedPublish();
          if (choice === 'cancel') return;
          const { useNotificationStore } = await import('../../store/notificationStore');
          if (choice === 'new-copy') {
            const original = loadDocumentFromStorage(docId);
            if (!original) {
              useTransferStore.getState().fail('Document not found locally');
              useNotificationStore.getState().error('Move to Relay failed: document not found locally.');
              return;
            }
            const copy = {
              ...original,
              id: crypto.randomUUID(),
              name: `${original.name} (Copy)`,
              isRelayDocument: false,
            };
            delete copy.ownerId;
            delete copy.ownerName;
            delete copy.collectionId;
            try {
              saveDocumentToStorage(copy);
            } catch (error) {
              console.error('[documents] no room for a second copy:', error);
              useNotificationStore.getState().error('There’s no room on this device for a second copy, so nothing was moved.');
              return;
            }
            useDocumentRegistry.getState().registerLocal(getDocumentMetadata(copy));
            useTransferStore.getState().begin(copy.id, 'to-relay');
            const copyResult = await service.transferToRelay(copy.id, { onProgress });
            if (!copyResult.success) {
              useTransferStore.getState().fail(friendlyTransferError(copyResult.error, copyResult.code));
              useNotificationStore
                .getState()
                .error(`Move to Relay failed: ${friendlyTransferError(copyResult.error, copyResult.code)}`);
              return;
            }
            useDocumentRegistry.getState().registerRemote(getDocumentMetadata(copyResult.document ?? copy), to.relay, 'owner', 'synced', to.workspace);
            useNotificationStore.getState().success('Uploaded as a new document on the relay.');
            listAgain();
            return;
          }
          // 'restore-original' — deliberate, Owner/admin-gated resurrection of the
          // same id; falls through to the normal in-place post-promotion steps.
          useTransferStore.getState().begin(docId, 'to-relay');
          result = await service.transferToRelay(docId, { onProgress, overrideTombstone: true });
        }

        if (!result.success) {
          useTransferStore.getState().fail(friendlyTransferError(result.error, result.code));
          const { useNotificationStore } = await import('../../store/notificationStore');
          useNotificationStore
            .getState()
            .error(`Move to Relay failed: ${friendlyTransferError(result.error, result.code)}`);
          return;
        }
        // The workspace's entry takes the place of the local one. In one step: open,
        // it stays the active document, for whatever asks which one that is
        // (DSK-308), and read-only until it's open from there. Another workspace can
        // be signed in to by now.
        const moved = result.document ?? loadDocumentFromStorage(docId);
        if (moved) useDocumentRegistry.getState().registerRemote(getDocumentMetadata(moved), to.relay, 'owner', 'synced', to.workspace);

        // The doc is now a workspace doc; drop any LOCAL collection membership so it
        // lands Unassigned in the workspace (a local collection can't hold a
        // workspace doc — JP-366) instead of leaving a dangling `collectionId` the
        // workspace doesn't know. The user re-files it into a workspace collection.
        useCollectionStore.getState().assignDocument(docId, null);

        // Purge any stale local prose CRDT room BEFORE the doc re-joins as a relay
        // doc. A doc previously moved Cloud→Personal keeps its `host:docId`
        // y-indexeddb room on disk; without this, re-promote reloads that stale
        // prose and merges it with the relay's fresh re-seed from richTextPages —
        // duplicating every page (JP-282). richTextPages (just saved to the relay)
        // is the source of truth, so the client adopts the relay copy cleanly.
        await purgeLocalDocRoom(docId);

        listAgain();

        // If the promoted doc is the one open in the editor, join it on the relay so
        // edits sync immediately (convert-in-place keeps the same id). This is what
        // turns the post-sign-in "JOIN_DOC for unknown doc" rejection into a real
        // synced session. Another one opened meanwhile keeps its own. Without a live
        // connection, too: what's done next has to go there once there is one.
        // `ensureCollabSessionForDoc` handles both a REST-only sign-in (cold start →
        // `startSession`) and an already-active session (→ `switchDocument`); calling
        // `switchDocument` directly assumes an active session config, which a
        // REST-only sign-in doesn't have.
        await ensureCollabSessionForDoc(docId);
      } catch (error) {
        console.error('[documents] a move to the workspace ended in an error:', error);
        const { useNotificationStore } = await import('../../store/notificationStore');
        const why = transferErrorText(error instanceof Error ? error.message : undefined, transferErrorCode(error));
        useNotificationStore.getState().error(`Move to Relay failed: ${why}`);
      } finally {
        // The end of the move, however that went: it can be edited again.
        if (isMoveUnderWay()) useTransferStore.getState().reset();
      }
    },
    [currentDocumentId, saveDocument, fetchDocumentList, currentUser]
  );

  const handleMoveToPersonal = useCallback(
    async (docId: string) => {
      const entry = entries[docId];
      if (!entry) return;
      const record = entry.record;
      if (record.type !== 'remote') return;
      if (isMoveUnderWay()) {
        const { useNotificationStore } = await import('../../store/notificationStore');
        useNotificationStore.getState().warning('A document transfer is already in progress.');
        return;
      }
      const service = getTransferService();
      if (!service) {
        const { useNotificationStore } = await import('../../store/notificationStore');
        useNotificationStore.getState().error('Transfer service not ready');
        return;
      }
      const isAgreed = await confirmDialog({
        title: `Move “${record.name}” to Personal?`,
        message: `${whoLosesIt(record, currentUser?.id)} It stays on this device only.`,
        details: 'Its earlier versions are deleted, and a link you published stops working.',
        confirmLabel: 'Move to personal',
        danger: true,
      });
      // Another transfer can have started while the question was open.
      if (!isAgreed || isMoveUnderWay()) return;

      useTransferStore.getState().begin(docId, 'to-personal');
      const result = await service.transferToPersonal(docId, {
        onProgress: (phase) => useTransferStore.getState().setPhase(phase),
      });
      const personal = result.document;
      const isMaybeThere = result.unsettled === true;
      if (personal && (result.success || isMaybeThere)) {
        // The list only ever registers *remote* docs, so this is what shows it.
        useDocumentRegistry.getState().registerLocal(getDocumentMetadata(personal));
        // It takes the place of the document, which was left if it was deleted,
        // unless something else was opened meanwhile.
        const { currentDocumentId: open, isDirty, loadDocument } = usePersistenceStore.getState();
        if (open === docId || (open === null && !isDirty)) loadDocument(personal.id);
      }
      if (!result.success) {
        const isListed = useDocumentRegistry.getState().hasDocument(docId);
        const text = isMaybeThere ? maybeInWorkspaceText(record.name) : notMovedText(record.name, result.code, isListed);
        useTransferStore.getState().fail(text);
        const { useNotificationStore } = await import('../../store/notificationStore');
        useNotificationStore.getState().error(text, isMaybeThere ? { category: 'permanent' } : {});
        return;
      }
      // The doc is now personal; a workspace collection can't hold it (JP-366).
      // The body's `collectionId` is stripped by the transfer service — clear
      // the client-side assignment too so the store doesn't keep counting it
      // as a member (mirrors handlePublishToRelay's clear in the other direction).
      useCollectionStore.getState().assignDocument(docId, null);
      useTransferStore.getState().reset();
      // As for any deleted document: nothing else ever removes its sync data.
      await purgeLocalDocRoom(docId);
      await fetchDocumentList();
    },
    [entries, currentUser, fetchDocumentList]
  );

  const handleExport = useCallback(() => {
    if (!currentDocumentId) return;
    // A page deleted moments ago waits out its Undo; delete it before the copy (DSK-260).
    flushPendingPageDeletes();
    saveDocument();
    exportAndDownloadDocumentArchive(currentDocumentId).catch((err) => {
      console.error('Failed to export document archive:', err);
    });
  }, [currentDocumentId, saveDocument]);

  const handleImport = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.docushark';
    input.onchange = (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (file) {
        importDocumentArchive(file).catch((err) => {
          console.error('Failed to import document archive:', err);
        });
      }
    };
    input.click();
  }, []);

  // Multi-select handlers
  const handleSelectToggle = useCallback(
    (id: string, mods: { shift: boolean; meta: boolean }) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (mods.shift && lastSelectedId && lastSelectedId !== id) {
          const ids = documentList.map((d) => d.id);
          const a = ids.indexOf(lastSelectedId);
          const b = ids.indexOf(id);
          if (a !== -1 && b !== -1) {
            const [start, end] = a < b ? [a, b] : [b, a];
            for (let i = start; i <= end; i++) {
              const v = ids[i];
              if (v !== undefined) next.add(v);
            }
            return next;
          }
        }
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      setLastSelectedId(id);
    },
    [documentList, lastSelectedId]
  );

  const handleSelectAll = useCallback(() => {
    setSelectedIds(new Set(documentList.map((d) => d.id)));
  }, [documentList]);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
    setLastSelectedId(null);
  }, []);

  // Clear selection when filters / sort / grouping change.
  useEffect(() => {
    clearSelection();
  }, [filterMode, collectionFilter, sort, groupBy, clearSelection]);

  const selectedToMove = documentList.filter((d) => selectedIds.has(d.id) && mayMoveDocument(d));

  const handleBulkAssign = useCallback(
    (collectionId: string | null) => {
      assignDocumentsScoped(Array.from(selectedIds), collectionId);
    },
    [selectedIds]
  );

  const handleBulkAssignNewCollection = useCallback(async () => {
    const name = await promptDialog(NEW_COLLECTION);
    if (!name) return;
    // In the documents' own place, as for a single one, so that it can hold
    // them: that of those that can go in it, if any can.
    const ids = selectedToMove.length > 0 ? selectedToMove.map((d) => d.id) : Array.from(selectedIds);
    const scopes = new Set(ids.map(docScopeOf));
    const id = syncedActions.createCollection(name, undefined, scopes.size === 1 ? [...scopes][0] : undefined);
    if (id) assignDocumentsScoped(Array.from(selectedIds), id);
  }, [selectedIds, selectedToMove]);

  const handleBulkDelete = useCallback(async () => {
    const ids = Array.from(selectedIds);
    const deletable = ids.filter((id) => {
      const entry = entries[id];
      if (!entry) return false;
      return canDelete(entry.record, currentUser?.id, currentUser?.role);
    });
    if (deletable.length === 0) return;
    const { useNotificationStore } = await import('../../store/notificationStore');
    // Workspace documents that can't be deleted from here now stay, and the
    // dialog says why; the rest go.
    const inWorkspace = deletable.filter((id) => isSyncedDocument(entries[id]!.record));
    const blocked = inWorkspace.length > 0 ? workspaceDeleteBlocked() : null;
    const toDelete = blocked ? deletable.filter((id) => !inWorkspace.includes(id)) : deletable;
    if (blocked && toDelete.length === 0) {
      if (inWorkspace.length === 1) reportRefusal(entries[inWorkspace[0]!]!.record.name, blocked);
      else useNotificationStore.getState().warning(selectionBlockedMessage(blocked));
      return;
    }
    const detail = blocked
      ? stayingMessage(inWorkspace.length, blocked)
      : inWorkspace.length > 0
        ? 'Cloud documents are removed from the workspace for everyone; a recoverable copy is kept in your Trash.'
        : undefined;
    const n = toDelete.length;
    const ok = await confirmDialog({
      title: `Delete ${n} document${n === 1 ? '' : 's'}?`,
      message: 'They’ll be moved to Trash and removed after 7 days.',
      ...(detail ? { details: detail } : {}),
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    // performDelete, not handleDelete — this dialog already confirmed the
    // whole batch (no per-doc re-confirm) and one summary toast beats N.
    const failed: string[] = [];
    const causes = new Set<DeleteRefusal>();
    let gone = 0;
    let refresh = false;
    for (const id of toDelete) {
      const refusal = await performDelete(id);
      if (!refusal) continue;
      if (refusal === 'gone' || refusal === 'not-found') refresh = true;
      // Deleted elsewhere already: not a failure, and nothing to keep selected.
      if (refusal === 'gone') {
        gone++;
        continue;
      }
      failed.push(id);
      causes.add(refusal);
    }
    const deleted = n - failed.length - gone;
    if (deleted > 0) {
      useNotificationStore
        .getState()
        .success(`${deleted} document${deleted === 1 ? '' : 's'} moved to Trash`);
    }
    if (gone > 0) {
      useNotificationStore
        .getState()
        .info(`${gone} document${gone === 1 ? ' had' : 's had'} already been deleted from the workspace.`);
    }
    if (failed.length > 0) {
      const one = failed.length === 1;
      const cause = causes.size === 1 ? selectionFailureCause([...causes][0]!, one) : null;
      useNotificationStore
        .getState()
        .error(
          `${failed.length} document${one ? ' wasn’t' : 's weren’t'} deleted${cause ? `: ${cause}` : ''}. ${one ? 'It’s' : 'They’re'} still selected.`,
        );
    }
    if (refresh) refreshAfterRefusal(fetchDocumentList);
    // What wasn't deleted stays selected, to try again or look at.
    if (failed.length > 0) setSelectedIds(new Set(failed));
    else clearSelection();
  }, [selectedIds, entries, currentUser, performDelete, clearSelection, fetchDocumentList]);

  const handleBulkExport = useCallback(async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;

    // Warn before a multi-file export (JP-480). There's no archive-of-archives
    // format here — each document downloads as its own `.docushark` file — so
    // picking ten documents means ten downloads, and browsers commonly prompt
    // for permission partway through. A single selection needs no warning:
    // one file is what pressing Export obviously does.
    if (ids.length > 1) {
      const ok = await confirmDialog({
        title: `Export ${ids.length} documents?`,
        message: `Each one downloads as its own .docushark file — ${ids.length} downloads in total.`,
        details: 'Your browser may ask permission to download multiple files.',
        confirmLabel: `Export ${ids.length} files`,
      });
      if (!ok) return;
    }

    let failed = 0;
    for (const id of ids) {
      try {
        await exportAndDownloadDocumentArchive(id);
      } catch (err) {
        failed += 1;
        console.error('Failed to export', id, err);
      }
    }

    // Previously a failure was only logged to the console, so a bulk export
    // could quietly deliver four files out of five and look like it worked.
    // Imported lazily to match the other notify sites in this file.
    const { useNotificationStore } = await import('../../store/notificationStore');
    const notifications = useNotificationStore.getState();
    if (failed === 0) {
      if (ids.length > 1) {
        notifications.success(`Exported ${ids.length} documents.`);
      }
    } else if (failed === ids.length) {
      notifications.error(
        ids.length === 1 ? 'Export failed.' : `All ${ids.length} exports failed.`,
      );
    } else {
      notifications.warning(
        `Exported ${ids.length - failed} of ${ids.length} documents — ${failed} failed.`,
      );
    }
  }, [selectedIds]);

  // Collection management
  const handleCreateCollection = useCallback(async (): Promise<string | null> => {
    let name: string | null;
    let scope: CollectionScope = 'local';
    // Where to save it is a question only for somebody who may add to the
    // workspace they're signed in to. Otherwise it can only be on this device.
    if (mayChangeWorkspaceCollections) {
      const res = await promptDialog({
        ...NEW_COLLECTION,
        choice: {
          label: 'Save in',
          initialValue: 'workspace',
          options: [
            { value: 'workspace', label: workspaceName ?? 'Cloud workspace' },
            { value: 'local', label: 'This device' },
          ],
        },
      });
      name = res?.value ?? null;
      if (res?.choice === 'workspace') scope = 'workspace';
    } else {
      name = await promptDialog(NEW_COLLECTION);
    }
    return name ? syncedActions.createCollection(name, undefined, scope) || null : null;
  }, [mayChangeWorkspaceCollections, workspaceName]);

  const handleRenameCollection = useCallback(
    async (collection: Collection) => {
      const name = await promptDialog({
        title: 'Rename collection',
        label: 'Collection name',
        initialValue: collection.name,
        maxLength: MAX_COLLECTION_NAME_LENGTH,
        confirmLabel: 'Rename',
      });
      if (name) syncedActions.renameCollection(collection.id, name);
    },
    []
  );

  const handleDeleteCollection = useCallback(
    async (collection: Collection) => {
      const forWhom = isWorkspaceCollection(collection) ? `It goes for everyone in ${workspaceName ?? 'the workspace'}. ` : '';
      const ok = await confirmDialog({
        title: `Delete collection “${collection.name}”?`,
        message: `${forWhom}The documents in it stay.`,
        confirmLabel: 'Delete collection',
        danger: true,
      });
      if (ok) syncedActions.deleteCollection(collection.id);
      return ok;
    },
    [workspaceName]
  );

  const handleRecolor = useCallback(
    (collection: Collection, color: string | undefined) => {
      syncedActions.recolorCollection(collection.id, color);
    },
    []
  );

  // Per-card collection move (single doc) — assignment was previously bulk-only.
  const handleAssignToCollection = useCallback(
    (docId: string, collectionId: string | null) => {
      assignDocumentsScoped([docId], collectionId);
    },
    []
  );

  const handleAssignNewCollectionFor = useCallback(async (docId: string) => {
    const name = await promptDialog(NEW_COLLECTION);
    if (!name) return;
    // Create the collection in the document's own scope so it can hold it
    // (a workspace doc → workspace collection, a local doc → local collection).
    const id = syncedActions.createCollection(name, undefined, docScopeOf(docId));
    if (id) assignDocumentsScoped([docId], id);
  }, []);

  const error = registryError || relayStoreError;
  const isLoading = isFetchingRemote || isLoadingList;
  const hasSelection = selectedIds.size > 0;

  // Stable per-doc collection accent so DocumentCard's memo can skip cards
  // unaffected by an action elsewhere (e.g. an offline-prefetch progress tick on
  // another card no longer re-renders the whole list).
  const accentByDoc = useMemo(() => {
    const map = new Map<string, { name: string; color?: string }>();
    if (groupBy === 'collection') return map; // membership shown via section headers instead
    for (const docId of Object.keys(assignments)) {
      const cid = assignments[docId];
      const collection = cid ? collectionsMap[cid] : undefined;
      if (!collection) continue;
      map.set(
        docId,
        collection.color !== undefined
          ? { name: collection.name, color: collection.color }
          : { name: collection.name },
      );
    }
    return map;
  }, [assignments, collectionsMap, groupBy]);

  return {
    documentList,
    groupedSections,
    documentCounts,
    collections,
    collectionsStatus,
    handleRetryCollections,
    collectionCounts,
    workspaceName,
    canReachWorkspace,
    mayChangeWorkspaceCollections,
    assignments,
    accentByDoc,
    allTags,
    handleSetTags,
    handleBulkAddTags,
    filterMode,
    setFilterMode,
    searchQuery,
    setSearchQuery,
    collectionFilter,
    setCollectionFilter,
    chosenCollection,
    view,
    sort,
    groupBy,
    setView,
    setSort,
    setGroupBy,
    collapsedMap,
    toggleCollapsed,
    selectedIds,
    hasSelection,
    selectedToMove,
    handleSelectToggle,
    handleSelectAll,
    clearSelection,
    pdfExportOpen,
    setPdfExportOpen,
    offlineStatuses,
    offlineProgress,
    isInRelayMode,
    cloudSignedIn: signedIn,
    isConnectedToHost,
    isHost,
    relaySessionUsable,
    connectedRelayAddress,
    isAvailableOffline,
    currentDocumentId,
    currentUser,
    error,
    isLoading,
    transferPhase,
    transferDirection,
    newDocumentTarget,
    canCreateInWorkspace,
    viewsOnly,
    workspaceFull,
    handleNewDocument,
    handleNewWorkspaceDocument,
    handleNewLocalDocument,
    handleSave,
    handleRefresh,
    handleImport,
    handleExport,
    handleOpen,
    handleDelete,
    handlePermanentDelete,
    handleRename,
    handlePublishToRelay,
    handleMoveToPersonal,
    handleMakeAvailableOffline,
    handleBulkAssign,
    handleBulkAssignNewCollection,
    handleBulkDelete,
    handleBulkExport,
    handleCreateCollection,
    handleAssignToCollection,
    handleAssignNewCollectionFor,
    handleRenameCollection,
    handleDeleteCollection,
    handleRecolor,
  };
}

/* ── Permission helpers (pure; shared by the list renderer) ─────────────────── */

/**
 * Whether the workspace role grants management of every document in it.
 *
 * JP-458: these helpers tested `userRole === 'admin'`, a value the relay has
 * never sent (it sends `owner | member | viewer`), so the branch was dead and a
 * workspace owner saw a member's affordances. `'admin'` stays accepted as a
 * legacy alias so this is also correct against an older relay.
 */
function managesWorkspace(userRole?: string): boolean {
  return userRole === 'owner' || userRole === 'admin';
}

/**
 * Why a document wasn't deleted. Before trying: no session (`signed-out`), no
 * network (`offline`), or a session with nothing yet to reach the workspace
 * with (`not-connected`). From the relay: the document's already gone (404),
 * not this person's to delete (403), or the session lapsed (401); anything
 * else is `failed`. Only a 410 says a document was deleted: the relay answers
 * 404 for one it can't find just now, such as a cold index after a restart
 * (`not-found`), and a client must not take that as deleted (DSK-269). A local document the Trash had no room to keep is
 * `no-room`, and one that's on its way to the workspace, or out of it, is `moving`.
 */
export type DeleteRefusal =
  | 'signed-out'
  | 'offline'
  | 'not-connected'
  | 'gone'
  | 'not-found'
  | 'forbidden'
  | 'session'
  | 'failed'
  | 'moving'
  | 'no-room';

/**
 * Why a workspace document can't be deleted from here now, before trying; null
 * when it can be tried. A delete is a REST call: it needs the session's token
 * and the provider, not the live socket, which a REST-only session lacks.
 */
export function workspaceDeleteBlocked(): DeleteRefusal | null {
  if (!relaySessionUsable()) return 'signed-out';
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
  // No provider: still being stood up, or dropped when the session ended (its
  // token is kept until it expires), which is signed out.
  if (!getDocProvider()) {
    return useRelayDocumentStore.getState().authenticated ? 'not-connected' : 'signed-out';
  }
  return null;
}

/** What a failed relay delete stands for. */
function refusalOf(error: unknown): DeleteRefusal {
  // Trash had no room for the copy, so the workspace document wasn't deleted.
  if (error instanceof NoRoomInTrashError) return 'no-room';
  if (error instanceof RelayError) {
    if (error.status === 410) return 'gone';
    if (error.status === 404) return 'not-found';
    if (error.status === 403) return 'forbidden';
    if (error.status === 401) return 'session';
  }
  return 'failed';
}

/** What to say about one document that wasn't deleted. */
export function refusalMessage(name: string, refusal: DeleteRefusal): string {
  switch (refusal) {
    case 'signed-out':
      return `“${name}” is in the workspace: sign in to delete it.`;
    case 'offline':
      return `“${name}” is in the workspace, so deleting it needs a connection. Try again once you’re back online.`;
    case 'not-connected':
      return `“${name}” is in the workspace, which isn’t connected yet. Try again in a moment.`;
    case 'gone':
      return `“${name}” was already deleted from the workspace.`;
    case 'not-found':
      return `“${name}” couldn’t be found in the workspace just now. Try again in a moment.`;
    case 'forbidden':
      return `The workspace refused to delete “${name}”: you may not have permission.`;
    case 'session':
      return `“${name}” wasn’t deleted: your session needed renewing. Try again.`;
    case 'no-room':
      return `“${name}” wasn’t deleted: there’s no room on this device to keep it in the Trash.`;
    case 'moving':
      return `“${name}” is moving. Delete it once it’s there.`;
    case 'failed':
      return `“${name}” wasn’t deleted. Check your connection and try again.`;
  }
}

/** Say why one document wasn't deleted: a warning when it wasn't tried, an error when it failed. */
function reportRefusal(name: string, refusal: DeleteRefusal): void {
  void import('../../store/notificationStore').then(({ useNotificationStore }) => {
    const notify = useNotificationStore.getState();
    const message = refusalMessage(name, refusal);
    if (refusal === 'gone') notify.info(message);
    else if (refusal === 'signed-out' || refusal === 'offline' || refusal === 'not-connected' || refusal === 'moving') notify.warning(message);
    else notify.error(message);
  });
}

/** Bring the list up to date after a refusal that says it may be stale; a failure here is the list's own to report. */
function refreshAfterRefusal(fetchDocumentList: () => Promise<unknown>): void {
  void fetchDocumentList().catch(() => undefined);
}

/** Why the documents of a selection weren't deleted, when they share one cause. */
function selectionFailureCause(refusal: DeleteRefusal, one: boolean): string | null {
  const them = one ? 'it' : 'them';
  switch (refusal) {
    case 'forbidden':
      return 'the workspace refused, and you may not have permission';
    case 'session':
      return 'your session needed renewing; try again';
    case 'no-room':
      return `there’s no room on this device to keep ${them} in the Trash`;
    case 'moving':
      return `${one ? 'it’s' : 'they’re'} moving; delete ${them} after that`;
    case 'not-found':
      return `${one ? 'it' : 'they'} couldn’t be found in the workspace just now; try again in a moment`;
    case 'failed':
      return 'check your connection and try again';
    default:
      return null;
  }
}

/** Why a selection of workspace documents can't be deleted from here now. */
function selectionBlockedMessage(blocked: DeleteRefusal): string {
  switch (blocked) {
    case 'signed-out':
      return 'The selected documents are in the workspace: sign in to delete them.';
    case 'offline':
      return 'The selected documents are in the workspace, so deleting them needs a connection. Try again once you’re back online.';
    default:
      return 'The selected documents are in the workspace, which isn’t connected yet. Try again in a moment.';
  }
}

/** The confirm's note on the workspace documents a selection leaves behind, and why. */
function stayingMessage(count: number, blocked: DeleteRefusal): string {
  const which = count === 1 ? 'The workspace document in the selection stays' : `The ${count} workspace documents in the selection stay`;
  const them = count === 1 ? 'it' : 'them';
  switch (blocked) {
    case 'signed-out':
      return `${which}: sign in to delete ${them}.`;
    case 'offline':
      return `${which} until you’re back online: deleting ${them} needs a connection.`;
    default:
      return `${which}: the workspace isn’t connected yet.`;
  }
}

/** Why a document's name or tags can't change now, for a toast; null for any other refusal. */
function cantChangeNote(reason: string): string | null {
  if (reason === 'moving-to-trash' || reason === 'moving-to-personal' || reason === 'moving-to-workspace') return readOnlyNote(reason);
  if (reason === 'not-here-yet' || reason === 'content-lost') return readOnlyNote(reason);
  if (reason === 'read-only') return readOnlyNote('view-only');
  return null;
}

/** Who loses a workspace document that is taken out of it, for the question before. */
function whoLosesIt(record: DocumentRecord, userId: string | undefined): string {
  const others = peopleWith(record).filter(({ id }) => id !== userId);
  if (others.length === 0) return 'It leaves the workspace for everyone who can open it there.';
  const named = others.filter(({ name }) => name !== UNKNOWN_PERSON).slice(0, 3).map(({ name }) => name);
  const rest = others.length - named.length;
  if (rest > 0) named.push(rest === 1 ? '1 other person' : `${rest} other people`);
  const last = named.pop();
  const names = named.length > 0 ? `${named.join(', ')} and ${last}` : last;
  return `It leaves the workspace for everyone: ${names} will lose it.`;
}

/** Why the read-only gate holds a document, as these toasts put it. */
function readOnlyNote(reason: ReadOnlyReason): string {
  return readOnlyNotice(reason).replace(/^(This|The)\b/, 'the');
}

/** Check if user can delete a document */
export function canDelete(record: DocumentRecord, _userId?: string, userRole?: string): boolean {
  if (record.type === 'local') return true;
  // An offline copy is the workspace document's: the same people may delete
  // it, and only with a session (`handleDelete`).
  if (isSyncedDocument(record) && record.permission === 'owner') return true;
  if (isSyncedDocument(record) && managesWorkspace(userRole)) return true;
  return false;
}

/**
 * Whether the user can restore a version of a cloud document (DSK-272): its
 * owner, or a workspace owner, as the relay allows. A local document has no
 * versions to restore.
 */
export function canRestoreVersions(record: DocumentRecord, userRole?: string): boolean {
  if (record.type !== 'remote' && record.type !== 'cached') return false;
  return record.permission === 'owner' || managesWorkspace(userRole);
}

/** Check if user can edit a document */
export function canEdit(record: DocumentRecord, _userId?: string, userRole?: string): boolean {
  if (record.type === 'local') return true;
  if (record.type === 'remote' && (record.permission === 'owner' || record.permission === 'editor')) return true;
  if (record.type === 'remote' && managesWorkspace(userRole)) return true;
  if (record.type === 'cached') return true;
  return false;
}

/**
 * Check if user can manage permissions on a document. `isInRelayMode` is
 * `cloudSignedIn`: a usable token, and the `authenticated` flag, which every
 * dropped socket connection clears while the REST provider stays up. So Edit
 * permissions hide while the connection is down, though sharing runs over the
 * REST provider. The Share menu reads the provider itself (`shareBlock`).
 */
export function canManagePermissions(
  record: DocumentRecord,
  isInRelayMode: boolean,
  _userId?: string,
  userRole?: string
): boolean {
  if (!isInRelayMode) return false;
  if (record.type !== 'remote') return false;
  if (record.permission === 'owner') return true;
  if (managesWorkspace(userRole)) return true;
  return false;
}

/**
 * Check if user can publish a document to the relay. Gated on a usable relay
 * session (valid cached token), NOT a live WS — transfers run over the REST
 * provider, which survives leaving a doc, so being on a local doc must not hide
 * the action (JP-211 transfer-gating bug). Somebody who only views the workspace
 * can't add to it.
 */
export function canPublishToRelay(record: DocumentRecord, relayUsable: boolean, userRole?: string): boolean {
  if (!relayUsable || !mayAddToWorkspace(userRole)) return false;
  return record.type === 'local';
}

/** Check if user can move a relay document back to personal. Gated on a usable
 *  relay session (valid cached token), not the live WS (see canPublishToRelay).
 *  The workspace deletes nothing for a Viewer, their own documents included. */
export function canMoveToPersonal(
  record: DocumentRecord,
  relayUsable: boolean,
  userId?: string,
  userRole?: string
): boolean {
  if (record.type !== 'remote') return false;
  if (!relayUsable || !mayAddToWorkspace(userRole)) return false;
  return record.permission === 'owner' || record.ownerId === userId || managesWorkspace(userRole);
}
