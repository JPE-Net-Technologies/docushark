/**
 * Document Registry Store
 *
 * Unified store for managing all document types (local, remote, cached).
 * Replaces the separate document tracking in persistenceStore and relayDocumentStore.
 *
 * Phase 14.1.2 Collaboration Overhaul
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { DiagramDocument, DocumentMetadata } from '../types/Document';
import { tagsEqual } from '../types/DocumentTags';
import {
  type DocumentRecord,
  type LocalDocument,
  type RemoteDocument,
  type CachedDocument,
  type ExternalDocument,
  type DocumentRegistryEntry,
  type SyncState,
  type Permission,
  isLocalDocument,
  isSyncedDocument,
  isRemoteDocument,
  isCachedDocument,
  toLocalDocument,
  toRemoteDocument,
  toCachedDocument,
  toRemoteFromCached,
} from '../types/DocumentRegistry';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { activeWorkspaceId } from './activeWorkspace';
import { useConnectionStore } from './connectionStore';
import { isMovingToTrash, useMovingToTrash } from './movingToTrash';
import { useWhyNotLive, whyNotLive, type NotLiveReason } from './notLive';
import { isSameValue, mergeChanges } from './mergeChanges';
import { sharedBetweenTabs } from './sharedBetweenTabs';
import { useWhereMoving, whereMoving, type Moving } from './transferStore';

/**
 * JP-117: resolve the relay a doc belongs to, first-set and never clobbered.
 * A doc's origin is the relay it was first seen on; re-registering it from a
 * different connected relay (a list fetch or broadcast while connected
 * elsewhere) must not re-home it. Priority: an existing record's origin, then
 * the durable cache (cold boot, registry empty), then — only for a genuine
 * first sighting — the passed (connected) relay.
 *
 * `'unknown'` is the sentinel for "relay identity wasn't known at registration"
 * (e.g. a doc registered during a REST-only list fetch, before `connection.host`
 * was set). It must NOT be treated as a real origin — otherwise a stale 'unknown'
 * (in memory or in the durable cache) shadows the real connected relayId forever,
 * so the doc never matches the connected relay and its sync badge sticks on
 * 'idle'. Skip it and adopt the passed (connected) relay instead.
 */
function resolveOriginRelayId(
  existing: DocumentRegistryEntry | undefined,
  id: string,
  passedRelayId: string,
): string {
  const isReal = (r: string | undefined): r is string => !!r && r !== 'unknown';
  const existingId =
    existing && (isRemoteDocument(existing.record) || isCachedDocument(existing.record))
      ? existing.record.relayId
      : undefined;
  if (isReal(existingId)) return existingId;
  const cachedId = RelayDocumentCache.getMeta(activeWorkspaceId(), id)?.relayId;
  if (isReal(cachedId)) return cachedId;
  return passedRelayId;
}

// ============ Types ============

/** Document registry state */
interface DocumentRegistryState {
  /** All documents indexed by ID */
  entries: Record<string, DocumentRegistryEntry>;
  /** Currently active document ID */
  activeDocumentId: string | null;
  /** Last sync timestamp for remote documents */
  lastSyncAt: number | null;
  /** Whether currently fetching remote document list */
  isFetchingRemote: boolean;
  /** Error message if any */
  error: string | null;
}

/** Document registry actions */
interface DocumentRegistryActions {
  // ============ Document Management ============

  /** Register a local document */
  registerLocal: (metadata: DocumentMetadata) => void;

  /**
   * Register an external (guest) document record (JP-464) — read-only by
   * construction (`recordIsReadOnly`'s editable allowlist excludes it),
   * session-only (never persisted, never listed, never synced).
   */
  registerExternal: (record: ExternalDocument) => void;

  /**
   * Reconcile the registry's LOCAL entries against the authoritative local
   * index (`persistenceStore.getDocumentList()`), called when the browser opens
   * / on manual refresh. Upsert-and-refresh only: it picks up renames /
   * creations / metadata drift that an individual `registerLocal` path missed.
   * Never demotes a `remote`/`cached` entry (relay docs are owned by the remote
   * refetch); never removes (deletions go through `removeDocument`).
   */
  reconcileLocalDocuments: (localMetas: DocumentMetadata[]) => void;

  /** Register a remote document, of the workspace that's signed in to unless `workspaceId` says which. */
  registerRemote: (
    metadata: DocumentMetadata,
    relayId: string,
    permission: Permission,
    syncState?: SyncState,
    workspaceId?: string
  ) => void;

  /** Register multiple remote documents (batch) */
  registerRemoteBatch: (
    documents: DocumentMetadata[],
    relayId: string,
    permission: Permission
  ) => void;

  /** Update a document record */
  updateRecord: (id: string, updates: Partial<DocumentRecord>) => void;

  /** Remove a document from the registry */
  removeDocument: (id: string) => void;

  /**
   * Clear a host's relay documents from the registry. Entries listed in
   * `preserveOfflineIds` are kept as `cached` (a live `remote` entry is demoted)
   * so a hard-disconnect doesn't make offline-available relay docs vanish
   * (JP-324); everything else for that relay is dropped. Omitting
   * `preserveOfflineIds` drops them all (legacy behavior). Scoped by `relayId`,
   * so other workspaces are untouched.
   */
  clearRemoteDocuments: (relayId: string, preserveOfflineIds?: ReadonlySet<string>) => void;

  /** Clear all documents */
  clearAll: () => void;

  // ============ Document Content ============

  /** Set document content (after loading) */
  setDocumentContent: (id: string, document: DiagramDocument) => void;

  /** Set loading state for a document */
  setDocumentLoading: (id: string, isLoading: boolean, error?: string) => void;

  /** Get cached document content */
  getDocumentContent: (id: string) => DiagramDocument | undefined;

  /** Invalidate cached document content */
  invalidateContent: (id: string) => void;

  // ============ Sync State ============

  /** Update sync state for a remote document */
  setSyncState: (id: string, syncState: SyncState) => void;

  /** Convert remote to cached (for offline) */
  convertToCached: (id: string) => void;

  /** Promote cached back to remote (when reconnected) */
  promoteCachedToRemote: (id: string) => void;

  /** Increment pending changes for cached document */
  incrementPendingChanges: (id: string) => void;

  /** Reset pending changes after sync */
  resetPendingChanges: (id: string) => void;

  // ============ Active Document ============

  /** Set the active document */
  setActiveDocument: (id: string | null) => void;

  /** Get the active document record */
  getActiveRecord: () => DocumentRecord | null;

  /** Get the active document content */
  getActiveDocument: () => DiagramDocument | undefined;

  // ============ Filtering & Queries ============

  /**
   * The documents the browser lists: every local one, and the active
   * workspace's. What the sidebar narrows them to is the browser's own state
   * (`useDocumentBrowserModel`), never kept here: a saved choice outlived the
   * sidebar's and hid documents under "All documents".
   */
  getFilteredDocuments: () => DocumentRecord[];

  /** Get all local documents */
  getLocalDocuments: () => LocalDocument[];

  /** Get all remote documents for a host */
  getRemoteDocuments: (relayId: string) => RemoteDocument[];

  /** Get all cached documents */
  getCachedDocuments: () => CachedDocument[];

  /** Check if a document exists */
  hasDocument: (id: string) => boolean;

  /** Get a document record by ID */
  getRecord: (id: string) => DocumentRecord | undefined;

  /** Check if a document is local */
  isLocalDocument: (id: string) => boolean;

  /** Check if a document is remote */
  isRemoteDocument: (id: string) => boolean;

  // ============ Utility ============

  /** Set fetching state */
  setFetchingRemote: (isFetching: boolean) => void;

  /** Set error */
  setError: (error: string | null) => void;

  /** Set last sync timestamp */
  setLastSyncAt: (timestamp: number) => void;

  /** Reset to initial state */
  reset: () => void;

  // ============ Migration ============

  /** Migrate from legacy persistence store documents */
  migrateFromLegacy: (documents: Record<string, DocumentMetadata>) => void;
}

// ============ Initial State ============

const initialState: DocumentRegistryState = {
  entries: {},
  activeDocumentId: null,
  lastSyncAt: null,
  isFetchingRemote: false,
  error: null,
};

// ============ Store ============

type Entries = DocumentRegistryState['entries'];

const entriesWhere = (entries: Entries | undefined, isLocal: boolean): Entries =>
  Object.fromEntries(Object.entries(entries ?? {}).filter(([, { record }]) => (record.type === 'local') === isLocal));

/**
 * The stored list. The tabs share the documents on this device. A workspace's
 * are each tab's own: it lists them itself, and can be in another workspace.
 * An index of what is stored and listed elsewhere, so it may find no room.
 */
const sharedList = sharedBetweenTabs<Pick<DocumentRegistryState, 'entries'>>('docushark-document-registry', {
  canBeFull: true,
  merge: (base, theirs, ours) => ({
    entries: {
      ...mergeChanges(entriesWhere(base.entries, true), entriesWhere(theirs.entries, true), entriesWhere(ours.entries, true)),
      ...entriesWhere(ours.entries, false),
    },
  }),
});

/**
 * Document registry store for unified document management.
 */
export const useDocumentRegistry = create<DocumentRegistryState & DocumentRegistryActions>()(
  persist(
    (set, get) => ({
      ...initialState,

      // ============ Document Management ============

      registerLocal: (metadata) => {
        const record: LocalDocument = toLocalDocument(metadata);
        set((state) => ({
          entries: {
            ...state.entries,
            [metadata.id]: {
              record,
              isLoading: false,
            },
          },
        }));
      },

      registerExternal: (record) => {
        set((state) => ({
          entries: {
            ...state.entries,
            [record.id]: { record, isLoading: false },
          },
        }));
      },

      reconcileLocalDocuments: (localMetas) => {
        set((state) => {
          const next = { ...state.entries };
          let changed = false;
          for (const meta of localMetas) {
            // The index includes mirrored relay docs; those are owned by the
            // remote refetch (registerRemote) — skip them here so we never
            // demote a relay-backed doc to local in the UI (the JP-308 class).
            if (meta.isRelayDocument) continue;
            const existing = next[meta.id]?.record;
            if (existing && existing.type !== 'local') continue;
            const record = toLocalDocument(meta);
            // Cheap dirty-check: skip identical entries so we don't churn the
            // `entries` identity (which re-renders every card) when nothing drifted.
            if (
              existing &&
              existing.name === record.name &&
              existing.modifiedAt === record.modifiedAt &&
              existing.pageCount === record.pageCount &&
              existing.sizeBytes === record.sizeBytes &&
              tagsEqual(existing.tags, record.tags)
            ) {
              continue;
            }
            next[meta.id] = { record, isLoading: false };
            changed = true;
          }
          return changed ? { entries: next } : state;
        });
      },

      registerRemote: (metadata, relayId, permission, syncState = 'synced', workspaceId = activeWorkspaceId()) => {
        // JP-459: a document the caller holds no grant on must not enter the
        // registry at all. It would render as an offline/idle row that can never
        // load, and its title alone is exposure.
        //
        // This is safe only because `getEffectivePermission` never returns
        // 'none' when identity hasn't loaded — it falls back to a viewer /
        // editor floor. Identity now arrives with the session's token (DSK-19),
        // so the floor is a safety net, but if it ever became 'none' a list
        // registered without a user would silently empty the browser;
        // `getEffectivePermission.test.ts` pins the invariant.
        if (permission === 'none') return;
        set((state) => {
          const originRelayId = resolveOriginRelayId(state.entries[metadata.id], metadata.id, relayId);
          // JP-370: stamp the active workspace so the browser can scope the list
          // to it (two workspaces can share one relay host).
          const record: RemoteDocument = toRemoteDocument(
            metadata,
            originRelayId,
            workspaceId,
            permission,
            syncState,
          );
          return {
            entries: {
              ...state.entries,
              [metadata.id]: {
                record,
                isLoading: false,
              },
            },
          };
        });
      },

      registerRemoteBatch: (documents, relayId, permission) => {
        set((state) => {
          const newEntries = { ...state.entries };
          const ws = activeWorkspaceId();
          for (const doc of documents) {
            const originRelayId = resolveOriginRelayId(state.entries[doc.id], doc.id, relayId);
            const record: RemoteDocument = toRemoteDocument(doc, originRelayId, ws, permission, 'synced');
            newEntries[doc.id] = {
              record,
              isLoading: false,
            };
          }
          return { entries: newEntries, lastSyncAt: Date.now() };
        });
      },

      updateRecord: (id, updates) => {
        set((state) => {
          const entry = state.entries[id];
          if (!entry) return state;

          return {
            entries: {
              ...state.entries,
              [id]: {
                ...entry,
                record: { ...entry.record, ...updates } as DocumentRecord,
              },
            },
          };
        });
      },

      removeDocument: (id) => {
        set((state) => {
          const newEntries = { ...state.entries };
          delete newEntries[id];

          // Clear active document if we're removing it
          const activeDocumentId = state.activeDocumentId === id ? null : state.activeDocumentId;

          return { entries: newEntries, activeDocumentId };
        });
      },

      clearRemoteDocuments: (relayId, preserveOfflineIds) => {
        set((state) => {
          const newEntries: Record<string, DocumentRegistryEntry> = {};

          for (const [id, entry] of Object.entries(state.entries)) {
            const record = entry.record;
            const isRelayDoc = isRemoteDocument(record) || isCachedDocument(record);

            // Local docs, and relay docs from a different host, are untouched.
            if (!isRelayDoc || record.relayId !== relayId) {
              newEntries[id] = entry;
              continue;
            }

            // This relay's docs: keep the offline-available ones so a
            // hard-disconnect doesn't make cached relay docs disappear (JP-324).
            // A live `remote` entry is demoted to `cached` (still browsable, but
            // clearly offline); an already-`cached` entry is kept as-is. Entries
            // with no offline copy are dropped — nothing to show offline, and we
            // must not retain titles past a full sign-out.
            if (preserveOfflineIds?.has(id)) {
              newEntries[id] = isRemoteDocument(record)
                ? { ...entry, record: toCachedDocument(record) }
                : entry;
            }
            // else: drop (omit from newEntries)
          }

          return { entries: newEntries };
        });
      },

      clearAll: () => {
        set({ entries: {}, activeDocumentId: null });
      },

      // ============ Document Content ============

      setDocumentContent: (id, document) => {
        set((state) => {
          const entry = state.entries[id];
          if (!entry) return state;

          const newEntry: DocumentRegistryEntry = {
            record: entry.record,
            document,
            isLoading: false,
          };

          return {
            entries: {
              ...state.entries,
              [id]: newEntry,
            },
          };
        });
      },

      setDocumentLoading: (id, isLoading, error) => {
        set((state) => {
          const entry = state.entries[id];
          if (!entry) return state;

          const newEntry: DocumentRegistryEntry = {
            record: entry.record,
            isLoading,
          };
          // Only set document if it exists
          if (entry.document !== undefined) {
            newEntry.document = entry.document;
          }
          if (error !== undefined) {
            newEntry.loadError = error;
          }

          return {
            entries: {
              ...state.entries,
              [id]: newEntry,
            },
          };
        });
      },

      getDocumentContent: (id) => {
        return get().entries[id]?.document;
      },

      invalidateContent: (id) => {
        set((state) => {
          const entry = state.entries[id];
          if (!entry) return state;

          const newEntry: DocumentRegistryEntry = {
            record: entry.record,
            isLoading: entry.isLoading,
          };
          if (entry.loadError !== undefined) {
            newEntry.loadError = entry.loadError;
          }

          return {
            entries: {
              ...state.entries,
              [id]: newEntry,
            },
          };
        });
      },

      // ============ Sync State ============

      setSyncState: (id, syncState) => {
        set((state) => {
          const entry = state.entries[id];
          if (!entry || !isRemoteDocument(entry.record)) return state;

          return {
            entries: {
              ...state.entries,
              [id]: {
                ...entry,
                record: {
                  ...entry.record,
                  syncState,
                  lastSyncedAt: syncState === 'synced' ? Date.now() : entry.record.lastSyncedAt,
                },
              },
            },
          };
        });
      },

      convertToCached: (id) => {
        set((state) => {
          const entry = state.entries[id];
          if (!entry || !isRemoteDocument(entry.record)) return state;

          const cachedRecord = toCachedDocument(entry.record);

          return {
            entries: {
              ...state.entries,
              [id]: {
                ...entry,
                record: cachedRecord,
              },
            },
          };
        });
      },

      promoteCachedToRemote: (id) => {
        set((state) => {
          const entry = state.entries[id];
          if (!entry || !isCachedDocument(entry.record)) return state;

          const remoteRecord = toRemoteFromCached(entry.record, 'syncing');

          return {
            entries: {
              ...state.entries,
              [id]: {
                ...entry,
                record: remoteRecord,
              },
            },
          };
        });
      },

      incrementPendingChanges: (id) => {
        set((state) => {
          const entry = state.entries[id];
          if (!entry || !isCachedDocument(entry.record)) return state;

          return {
            entries: {
              ...state.entries,
              [id]: {
                ...entry,
                record: {
                  ...entry.record,
                  pendingChanges: entry.record.pendingChanges + 1,
                },
              },
            },
          };
        });
      },

      resetPendingChanges: (id) => {
        set((state) => {
          const entry = state.entries[id];
          if (!entry || !isCachedDocument(entry.record)) return state;

          return {
            entries: {
              ...state.entries,
              [id]: {
                ...entry,
                record: {
                  ...entry.record,
                  pendingChanges: 0,
                },
              },
            },
          };
        });
      },

      // ============ Active Document ============

      setActiveDocument: (id) => {
        set({ activeDocumentId: id });
      },

      getActiveRecord: () => {
        const state = get();
        if (!state.activeDocumentId) return null;
        return state.entries[state.activeDocumentId]?.record ?? null;
      },

      getActiveDocument: () => {
        const state = get();
        if (!state.activeDocumentId) return undefined;
        return state.entries[state.activeDocumentId]?.document;
      },

      // ============ Filtering & Queries ============

      getFilteredDocuments: () => {
        const { entries } = get();
        // JP-370: scope relay-backed docs to the ACTIVE workspace. Two
        // workspaces can be served by the same relay host, and the registry
        // persists every workspace's entries across switches/sessions, so
        // without this the browser would mix them. Local docs are unscoped.
        const ws = activeWorkspaceId();

        return Object.values(entries)
          .map((entry) => entry.record)
          .filter((record) => {
            // External (guest) records never appear in the browser — they are
            // session-only render state, not library membership (JP-464). Nor
            // does a type this build doesn't know, saved by a later one.
            if (!isLocalDocument(record) && !isSyncedDocument(record)) return false;

            // Workspace scope (remote/cached only).
            if (isRemoteDocument(record) && record.workspaceId !== ws) return false;
            if (isCachedDocument(record) && record.workspaceId !== ws) return false;

            return true;
          })
          .sort((a, b) => b.modifiedAt - a.modifiedAt);
      },

      getLocalDocuments: () => {
        const state = get();
        return Object.values(state.entries)
          .map((entry) => entry.record)
          .filter(isLocalDocument)
          .sort((a, b) => b.modifiedAt - a.modifiedAt);
      },

      getRemoteDocuments: (relayId) => {
        const state = get();
        return Object.values(state.entries)
          .map((entry) => entry.record)
          .filter((record): record is RemoteDocument =>
            isRemoteDocument(record) && record.relayId === relayId
          )
          .sort((a, b) => b.modifiedAt - a.modifiedAt);
      },

      getCachedDocuments: () => {
        const state = get();
        return Object.values(state.entries)
          .map((entry) => entry.record)
          .filter(isCachedDocument)
          .sort((a, b) => b.modifiedAt - a.modifiedAt);
      },

      hasDocument: (id) => {
        return id in get().entries;
      },

      getRecord: (id) => {
        return get().entries[id]?.record;
      },

      isLocalDocument: (id) => {
        const record = get().entries[id]?.record;
        return record ? isLocalDocument(record) : false;
      },

      isRemoteDocument: (id) => {
        const record = get().entries[id]?.record;
        return record ? isRemoteDocument(record) || isCachedDocument(record) : false;
      },

      // ============ Utility ============

      setFetchingRemote: (isFetching) => {
        set({ isFetchingRemote: isFetching });
      },

      setError: (error) => {
        set({ error });
      },

      setLastSyncAt: (timestamp) => {
        set({ lastSyncAt: timestamp });
      },

      reset: () => {
        set(initialState);
      },

      // ============ Migration ============

      migrateFromLegacy: (documents) => {
        set((state) => {
          const newEntries = { ...state.entries };

          for (const [id, metadata] of Object.entries(documents)) {
            // Skip if already exists
            if (newEntries[id]) continue;

            // Check if it's a relay document
            if (metadata.isRelayDocument) {
              // We don't know the relayId in migration, so we'll skip remote docs
              // They will be re-fetched from the host when connected
              continue;
            }

            // Register as local document
            const record: LocalDocument = toLocalDocument(metadata);
            newEntries[id] = {
              record,
              isLoading: false,
            };
          }

          return { entries: newEntries };
        });
      },
    }),
    {
      name: 'docushark-document-registry',
      storage: sharedList.storage,
      // v2 (JP-370): relay records gained `workspaceId`. Pre-v2 remote/cached
      // entries have none, so they'd be filtered out of the (now
      // workspace-scoped) browser anyway; drop them on merge so the registry
      // doesn't carry un-scoped ghosts. They re-register with a workspaceId on
      // the next fetch. Local entries are unaffected.
      version: 2,
      // No structural transform needed (the drop of pre-v2 relay ghosts happens
      // in `merge`, which runs on every rehydrate). Present only so a v1→v2 bump
      // doesn't log zustand's "no migrate function" warning. Matches the
      // version-bump pattern in uiPreferencesStore / settingsStore.
      migrate: (persisted) => persisted as DocumentRegistryState,
      partialize: (state) => ({
        // Persist entries (record metadata) — except external (guest) records:
        // a share-link snapshot is render state for one tab, and persisting it
        // would leave a "Shared with you" ghost in the visitor's storage across
        // sessions (JP-464).
        //
        // The record alone (DSK-315). The whole entry was written, so every
        // document opened here was stored a second time, in this one key, and
        // rewritten on every change to the registry — never read back, since
        // `merge` drops it. A large document filled localStorage, and then this
        // write threw.
        entries: Object.fromEntries(
          Object.entries(state.entries)
            .filter(([, e]) => e.record.type !== 'external')
            .map(([id, e]) => [id, { record: e.record, isLoading: false }]),
        ),
        // Don't persist: activeDocumentId, lastSyncAt, isFetchingRemote, error
      }),
      // Only persist the record, not the full document content
      merge: (persisted, current) => {
        const persistedState = persisted as Partial<DocumentRegistryState>;

        // Rebuild entries without document content (will be re-fetched), dropping
        // pre-v2 relay records that predate workspace scoping (JP-370).
        const cleanedEntries: Record<string, DocumentRegistryEntry> = {};
        for (const [id, entry] of Object.entries(persistedState.entries ?? {})) {
          const rec = entry.record;
          if (
            (rec.type === 'remote' || rec.type === 'cached') &&
            typeof (rec as { workspaceId?: unknown }).workspaceId !== 'string'
          ) {
            continue; // un-scoped relay ghost → drop; refetch re-registers it
          }
          if (rec.type === 'external') {
            // Guest snapshots are session-only; one persisted before the
            // partialize filter existed is a ghost — drop on load (JP-464).
            continue;
          }
          cleanedEntries[id] = {
            record: entry.record,
            isLoading: false,
          };
        }

        // Only the entries come back. Earlier versions also saved a `filter`.
        return {
          ...current,
          entries: cleanedEntries,
        };
      },
    }
  )
);

sharedList.follow(useDocumentRegistry, ({ entries }, { entries: here, activeDocumentId: open }) => {
  const next = entriesWhere(here, false);
  // As in the document index: the open one stays, whatever another tab did.
  const openHere = open ? here[open] : undefined;
  if (open && openHere) next[open] = openHere;
  for (const [id, { record }] of Object.entries(entriesWhere(entries, true))) {
    const mine = here[id];
    if (mine && mine.record.type !== 'local') continue;
    next[id] = mine && isSameValue(mine.record, record) ? mine : { record, isLoading: false };
  }
  return { entries: next };
});

// ============ Selectors ============

/**
 * JP-370: whether the active document is read-only for this user — a relay doc
 * (remote/cached) on which they hold less than editor. The relay is the
 * authority (it drops a non-editor's writes on the live path); this drives the
 * editor's read-only UX so a viewer doesn't make edits that just get reverted.
 * Local documents and owner/editor docs are editable.
 *
 * JP-458: the test is "not editable", not "equals viewer". `Permission` gained
 * a `'none'` member when the client stopped falling through to `'viewer'` for
 * documents you have no grant on — and an equality check against `'viewer'`
 * would have quietly made *those* documents editable, which is the opposite of
 * the intent. Anything below editor is read-only.
 *
 * Non-hook form for imperative call-sites (the canvas Engine, CommandRegistry
 * keyboard guards) that need the same answer outside React render. The hook
 * below delegates to the same predicate so there's a single source of truth.
 */
function recordIsReadOnly(rec: DocumentRecord | undefined): boolean {
  // JP-464: fails CLOSED. An absent record means nothing established the
  // right to write — every read-only guard in the app (Engine,
  // CommandRegistry, both prose editors, the toolbars) hangs off this one
  // predicate, so this is the line a guest document must not slip past.
  if (!rec) return true;
  switch (rec.type) {
    // Editable ALLOWLIST — the same fail-closed principle as the relay's
    // publish projection: a future record type is read-only until someone
    // decides otherwise here, not writable because a denylist never heard of
    // it. `external` (guest content, JP-464) is deliberately not listed.
    case 'local':
      return false;
    case 'remote':
    case 'cached':
      return rec.permission !== 'owner' && rec.permission !== 'editor';
    default:
      return true;
  }
}

/**
 * Why the open document can't be edited here:
 *
 * - `'view-only'`: this person holds less than edit rights on it (a viewer,
 *   no grant, a guest reading a published link), or nothing established them;
 * - `'moving-to-trash'`: it is on its way to Trash (`movingToTrash.ts`);
 * - `'moving-to-personal'`, `'moving-to-workspace'`: it is on its way there
 *   (`transferStore.ts`);
 * - `'not-here-yet'`: a workspace document this device doesn't have enough of,
 *   while the workspace can't give it the rest. It becomes editable by itself
 *   when it goes live;
 * - `'content-lost'`: the workspace lists it, but has lost its content. It
 *   becomes editable once somebody has put a copy back (both: `notLive.ts`).
 *
 * A writing page that mirrors an outside page is read-only as well, page by
 * page; the prose editors add that to this.
 */
export type ReadOnlyReason = 'view-only' | 'moving-to-trash' | Moving | NotLiveReason;

/**
 * The gate's one rule, shared by its imperative and reactive forms. A new
 * cause of read-only joins here, and every edit path follows. Moving to
 * Personal or to the workspace comes first, whatever else is true, then moving
 * to Trash: a move is over soon. A document that can't go live comes last: a
 * viewer's stays view only when it has.
 */
function readOnlyReason(
  moving: Moving | null,
  movingToTrash: boolean,
  viewOnly: boolean,
  notLive: NotLiveReason | null,
): ReadOnlyReason | null {
  if (moving) return moving;
  if (movingToTrash) return 'moving-to-trash';
  if (viewOnly) return 'view-only';
  return notLive;
}

/** Whether a document's content comes from a workspace. A personal one is all here, whatever a mark on its id says. */
function comesFromWorkspace(rec: DocumentRecord | undefined): boolean {
  return rec !== undefined && isSyncedDocument(rec);
}

/**
 * The read-only gate: why the open document can't be edited here, or null
 * when it can. Every way of changing the open document asks it, through this,
 * {@link isActiveDocReadOnly} or their hooks: the canvas engine (tools, the
 * arrow keys, paste), every command the registry marks `edits` (keys, the
 * palette, the Tools grid, the menus), the imports onto the canvas, the canvas
 * menu, the prose editors, the title and the Whiteboard.
 *
 * Two "nothing there" cases, deliberately opposite:
 *
 * - `activeDocumentId === null` — no registered document is active. This is
 *   the fresh scratch document (registered only on first save,
 *   `createNewDocument` → `registerLocal`), which must stay editable or new
 *   documents are born read-only.
 * - an id IS claimed but has no registry entry — something asserted a
 *   document without establishing it. Fails closed via
 *   `recordIsReadOnly(undefined)`; the guest path and any future
 *   partially-registered state land here.
 */
export function activeDocReadOnlyReason(): ReadOnlyReason | null {
  const state = useDocumentRegistry.getState();
  const id = state.activeDocumentId;
  if (id === null) return null;
  const record = state.entries[id]?.record;
  return readOnlyReason(
    whereMoving(id),
    isMovingToTrash(id),
    recordIsReadOnly(record),
    comesFromWorkspace(record) ? whyNotLive(id) : null,
  );
}

/** Whether the open document can't be edited here: the gate gives a reason. */
export function isActiveDocReadOnly(): boolean {
  return activeDocReadOnlyReason() !== null;
}

const READ_ONLY_WORDS: Readonly<Record<ReadOnlyReason, { label: string; notice: string }>> = {
  'view-only': { label: 'View only', notice: 'This document is view only' },
  'moving-to-trash': { label: 'Moving to Trash', notice: 'This document is moving to Trash' },
  'moving-to-personal': { label: 'Moving to Personal', notice: 'This document is moving to Personal' },
  'moving-to-workspace': { label: 'Moving to the workspace', notice: 'This document is moving to the workspace' },
  // "Fully", since a saved copy of it is on screen as a rule.
  'not-here-yet': { label: 'Can’t be edited yet', notice: 'This document isn’t fully on this device yet' },
  'content-lost': { label: 'Content lost', notice: 'The workspace has lost this document’s content' },
};

/** A reason in a few words, for a marker beside a title or in place of the tools. */
export function readOnlyLabel(reason: ReadOnlyReason): string {
  return READ_ONLY_WORDS[reason].label;
}

/** What a surface says for a reason: a clause, so it can go on ("…, so nothing was added."). */
export function readOnlyNotice(reason: ReadOnlyReason): string {
  return READ_ONLY_WORDS[reason].notice;
}

/** Whether the reason is that the document can't go live, which is no question of permission, and ends. */
export function isNotLive(reason: ReadOnlyReason | null): reason is NotLiveReason {
  return reason === 'not-here-yet' || reason === 'content-lost';
}

/** When a document that can't go live can be edited: what a person can do about it. */
function editableOnce(reason: NotLiveReason): string {
  if (reason === 'content-lost') return 'You can edit it once a copy has been put back.';
  const { token, workspaceFull } = useConnectionStore.getState();
  if (workspaceFull) return 'You can edit it once your workspace has room.';
  return `You can edit it once ${token !== null ? 'your workspace can be reached' : 'you’re signed in'}.`;
}

/** Why the document can't be edited, for a surface that says that and no more. */
export function readOnlyExplanation(reason: ReadOnlyReason): string {
  const notice = readOnlyNotice(reason);
  return isNotLive(reason) ? `${notice}. ${editableOnce(reason)}` : notice;
}

/** What every surface that adds to the document says when it can't. */
export function cannotAddNotice(reason: ReadOnlyReason): string {
  const notice = `${readOnlyNotice(reason)}, so nothing can be added to it.`;
  return isNotLive(reason) ? `${notice} ${editableOnce(reason)}` : notice;
}

/**
 * For what waited before it adds something, for a file to be stored, say: the
 * document can have begun to move meanwhile. Throws why nothing can be added now.
 */
export function mustStillBeEditable(): void {
  const reason = activeDocReadOnlyReason();
  if (reason !== null) throw new Error(cannotAddNotice(reason));
}

/**
 * The active document's record, imperatively. Mirrors `useActiveDocumentRecord`
 * for callers outside React (a command's `canExecute`).
 */
export function getActiveDocumentRecord() {
  const state = useDocumentRegistry.getState();
  return state.activeDocumentId === null
    ? undefined
    : state.entries[state.activeDocumentId]?.record;
}

/**
 * Reactive form of {@link activeDocReadOnlyReason}, for React components. Each
 * input is selected as a primitive, so a component re-renders only when the
 * answer can change.
 */
export function useActiveDocReadOnlyReason(): ReadOnlyReason | null {
  const movingToTrash = useActiveDocMovingToTrash();
  const moving = useWhereMoving(useDocumentRegistry((state) => state.activeDocumentId));
  const viewOnly = useDocumentRegistry((state) =>
    state.activeDocumentId === null
      ? false
      : recordIsReadOnly(state.entries[state.activeDocumentId]?.record),
  );
  const notLive = useWhyNotLive(
    useDocumentRegistry(({ activeDocumentId: id, entries }) =>
      id !== null && comesFromWorkspace(entries[id]?.record) ? id : null,
    ),
  );
  return readOnlyReason(moving, movingToTrash, viewOnly, notLive);
}

/** Reactive form of {@link isActiveDocReadOnly}, for React components. */
export function useActiveDocReadOnly(): boolean {
  return useActiveDocReadOnlyReason() !== null;
}

/** Whether the active document is on its way to Trash, read-only until the move ends. For React components. */
export function useActiveDocMovingToTrash(): boolean {
  return useMovingToTrash(useDocumentRegistry((state) => state.activeDocumentId));
}

/**
 * Get the active document ID.
 */
export function useActiveDocumentId(): string | null {
  return useDocumentRegistry((state) => state.activeDocumentId);
}

/**
 * Get the active document record.
 */
export function useActiveDocumentRecord(): DocumentRecord | null {
  return useDocumentRegistry((state) =>
    state.activeDocumentId ? state.entries[state.activeDocumentId]?.record ?? null : null
  );
}

/**
 * Get the count of local documents.
 */
export function useLocalDocumentCount(): number {
  return useDocumentRegistry((state) =>
    Object.values(state.entries).filter((e) => isLocalDocument(e.record)).length
  );
}

/**
 * Get the count of remote documents.
 */
export function useRemoteDocumentCount(): number {
  return useDocumentRegistry((state) =>
    Object.values(state.entries).filter((e) => isRemoteDocument(e.record) || isCachedDocument(e.record)).length
  );
}

/**
 * Get fetching state.
 */
export function useIsFetchingRemote(): boolean {
  return useDocumentRegistry((state) => state.isFetchingRemote);
}

/**
 * Get error state.
 */
export function useRegistryError(): string | null {
  return useDocumentRegistry((state) => state.error);
}

export default useDocumentRegistry;