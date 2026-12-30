/**
 * CollectionStore
 *
 * Client-side document organisation into **collections** — "workspaces inside
 * your workspace". Each document belongs to at most one collection (a single,
 * flat membership; absence means "Unassigned"). Collections are user-defined
 * with a name, optional accent colour, and a user-controlled order. Membership
 * is keyed by document id so it works uniformly for local, remote, and cached
 * document records — no changes to the document JSON schema are needed.
 *
 * This is the **canonical client-side collections model**. Membership lives
 * locally today; giving it a server-readable home (so docushark-web can render
 * a collection's document-members) is later work that builds on this exact
 * shape — the stable `id` + `documentId → collectionId` map are deliberately
 * kept portable so future server/web layers can mirror them without a reshape.
 * Keep additions forward-compatible: prefer optional fields with sensible
 * defaults.
 *
 * Membership authority (resolved in the relay slice, not here): this store is
 * authoritative for **local-only** documents; once collections gain a
 * server-readable home, the relay becomes authoritative for **relay-hosted**
 * documents and the client write-through reconciles into this store on load.
 *
 * Stale assignments (referencing documents that no longer exist) are harmless;
 * the browser UI prunes them lazily when rendering.
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { nanoid } from 'nanoid';
import type { RelayCollectionDef } from '../api/relayClient';
import { mergeChanges } from './mergeChanges';
import { sharedBetweenTabs } from './sharedBetweenTabs';

/**
 * Where a collection lives:
 * - `local` — a personal, client-only collection; applies to local documents,
 *   never pushed to a relay, and survives signing out of / removing a workspace.
 * - `workspace` — belongs to the connected relay workspace (reconciled from its
 *   per-workspace registry); applies to that workspace's documents and is
 *   dropped from the client when you leave the workspace.
 *
 * A document and its collection must share scope (enforced in the assign path):
 * a workspace doc can only join a workspace collection and a local doc only a
 * local collection. Absence is treated as `local` (forward-compatible default).
 */
export type CollectionScope = 'local' | 'workspace';

export interface Collection {
  id: string;
  name: string;
  color?: string;
  order: number;
  createdAt: number;
  /** Local (personal) vs workspace (relay-backed). Absent = local. */
  scope?: CollectionScope;
}

export interface CollectionState {
  /** Collection definitions keyed by collection id. */
  collections: Record<string, Collection>;
  /** documentId -> collectionId. Absence means "Unassigned". */
  assignments: Record<string, string>;
  /**
   * The workspace whose collections the `workspace` ones here are, once they've
   * been read from it. Null until then, and in what an earlier version stored.
   * The screen compares it with the workspace signed in to, so that one's are
   * never shown under another's name.
   */
  workspaceId: string | null;
}

export interface CollectionActions {
  createCollection: (name: string, color?: string, scope?: CollectionScope) => string;
  renameCollection: (id: string, name: string) => void;
  recolorCollection: (id: string, color: string | undefined) => void;
  reorderCollections: (orderedIds: string[]) => void;
  deleteCollection: (id: string) => void;
  assignDocument: (documentId: string, collectionId: string | null) => void;
  assignMany: (documentIds: string[], collectionId: string | null) => void;
  getCollectionForDocument: (documentId: string) => Collection | undefined;
  /** Returns collections sorted by order asc. */
  listCollections: () => Collection[];
  /**
   * Show these as the workspace's collections, and these of its documents in
   * them (JP-159), or in none (null), in place of whatever was here of a
   * workspace. Personal collections stay as they are, with what's in them that
   * isn't the workspace's. `workspaceId` is null for as long as the workspace's
   * own haven't been read. The single atomic entry point the sync layer uses;
   * this store stays network-free.
   */
  hydrateFromRelay: (input: {
    workspaceId: string | null;
    definitions: readonly RelayCollectionDef[];
    memberships: Readonly<Record<string, string | null>>;
  }) => void;
  /**
   * Drop every `workspace`-scoped collection and prune assignments that point at
   * a removed one. Local (personal) collections + their memberships are kept.
   * Called when leaving a workspace (a switch, a full sign-out, Remove
   * Workspace) so a workspace's collections don't bleed into the next session or
   * local-only use.
   */
  dropWorkspaceCollections: () => void;
  reset: () => void;
}

/** A collection is workspace-scoped only when explicitly tagged; absent = local. */
export function isWorkspaceCollection(c: Collection): boolean {
  return c.scope === 'workspace';
}

/**
 * Persist migration. v2 adds `Collection.scope` — stamp existing defs `local`
 * (the safe default: a workspace collection mislabelled local is re-tagged on
 * the next relay reconcile, whereas the reverse could wrongly drop a personal
 * collection on sign-out). Pure + exported so it's unit-testable.
 */
export function migrateCollections(persisted: unknown, version: number): CollectionState {
  const state = persisted as Partial<CollectionState> | undefined;
  if (!state?.collections) return initialState;
  if (version < 2) {
    const collections: Record<string, Collection> = {};
    for (const [id, col] of Object.entries(state.collections)) {
      collections[id] = col.scope ? col : { ...col, scope: 'local' };
    }
    return { collections, assignments: state.assignments ?? {}, workspaceId: null };
  }
  return {
    collections: state.collections,
    assignments: state.assignments ?? {},
    workspaceId: state.workspaceId ?? null,
  };
}

const initialState: CollectionState = {
  collections: {},
  assignments: {},
  workspaceId: null,
};

/** The collections `belongs` picks, with what's in them. */
function only(belongs: (c: Collection) => boolean, { collections = {}, assignments = {} }: Partial<CollectionState>) {
  const picked = Object.fromEntries(Object.entries(collections).filter(([, c]) => belongs(c)));
  return {
    collections: picked,
    assignments: Object.fromEntries(Object.entries(assignments).filter(([, id]) => id in picked)),
  };
}

const personalOf = (state: Partial<CollectionState>) => only((c) => !isWorkspaceCollection(c), state);

/** These personal collections beside our workspace's, which are each tab's own: another can be in another workspace. */
function withOurWorkspace(personal: Pick<CollectionState, 'collections' | 'assignments'>, ours: CollectionState): CollectionState {
  const workspace = only(isWorkspaceCollection, ours);
  return {
    collections: { ...personal.collections, ...workspace.collections },
    assignments: { ...personal.assignments, ...workspace.assignments },
    workspaceId: ours.workspaceId,
  };
}

const sharedCollections = sharedBetweenTabs<CollectionState>('docushark-collections', {
  // Once more, since one tab can have put a document into a collection that the other deleted.
  merge: (base, theirs, ours) =>
    withOurWorkspace(personalOf(mergeChanges<Partial<CollectionState>>(personalOf(base), personalOf(theirs), personalOf(ours))), ours),
});

export const useCollectionStore = create<CollectionState & CollectionActions>()(
  persist(
    (set, get) => ({
      ...initialState,

      createCollection: (name, color, scope = 'local') => {
        const trimmed = name.trim();
        if (!trimmed) return '';
        const id = nanoid();
        const { collections } = get();
        // Personal ones and the workspace's are two lists, each in its own order.
        const maxOrder = Object.values(collections)
          .filter((c) => isWorkspaceCollection(c) === (scope === 'workspace'))
          .reduce((m, c) => Math.max(m, c.order), -1);
        const collection: Collection = {
          id,
          name: trimmed,
          order: maxOrder + 1,
          createdAt: Date.now(),
          scope,
          ...(color !== undefined ? { color } : {}),
        };
        set({ collections: { ...collections, [id]: collection } });
        return id;
      },

      renameCollection: (id, name) => {
        const trimmed = name.trim();
        if (!trimmed) return;
        const { collections } = get();
        const existing = collections[id];
        if (!existing) return;
        set({ collections: { ...collections, [id]: { ...existing, name: trimmed } } });
      },

      recolorCollection: (id, color) => {
        const { collections } = get();
        const existing = collections[id];
        if (!existing) return;
        const next: Collection =
          color === undefined
            ? (() => {
                const { color: _drop, ...rest } = existing;
                return rest as Collection;
              })()
            : { ...existing, color };
        set({ collections: { ...collections, [id]: next } });
      },

      reorderCollections: (orderedIds) => {
        const { collections } = get();
        const next: Record<string, Collection> = { ...collections };
        orderedIds.forEach((id, index) => {
          const existing = next[id];
          if (existing) {
            next[id] = { ...existing, order: index };
          }
        });
        set({ collections: next });
      },

      deleteCollection: (id) => {
        const { collections, assignments } = get();
        if (!collections[id]) return;
        const nextCollections = { ...collections };
        delete nextCollections[id];
        const nextAssignments: Record<string, string> = {};
        for (const [docId, cid] of Object.entries(assignments)) {
          if (cid !== id) nextAssignments[docId] = cid;
        }
        set({ collections: nextCollections, assignments: nextAssignments });
      },

      assignDocument: (documentId, collectionId) => {
        const { assignments, collections } = get();
        if (collectionId === null) {
          if (!(documentId in assignments)) return;
          const next = { ...assignments };
          delete next[documentId];
          set({ assignments: next });
          return;
        }
        if (!collections[collectionId]) return;
        if (assignments[documentId] === collectionId) return;
        set({ assignments: { ...assignments, [documentId]: collectionId } });
      },

      assignMany: (documentIds, collectionId) => {
        const { assignments, collections } = get();
        if (collectionId !== null && !collections[collectionId]) return;
        const next = { ...assignments };
        for (const docId of documentIds) {
          if (collectionId === null) {
            delete next[docId];
          } else {
            next[docId] = collectionId;
          }
        }
        set({ assignments: next });
      },

      getCollectionForDocument: (documentId) => {
        const { assignments, collections } = get();
        const cid = assignments[documentId];
        if (!cid) return undefined;
        return collections[cid];
      },

      listCollections: () => {
        const { collections } = get();
        return Object.values(collections).sort((a, b) => a.order - b.order);
      },

      hydrateFromRelay: ({ workspaceId, definitions, memberships }) => {
        const { collections, assignments } = get();
        const personal = Object.values(collections).filter((c) => !isWorkspaceCollection(c));
        const nextCollections = Object.fromEntries(personal.map((c) => [c.id, c]));
        for (const def of definitions) {
          nextCollections[def.id] = {
            ...def,
            createdAt: collections[def.id]?.createdAt ?? Date.now(),
            scope: 'workspace',
          };
        }

        const nextAssignments: Record<string, string> = {};
        for (const [documentId, collectionId] of Object.entries(assignments)) {
          const collection = collections[collectionId];
          if (collection && !isWorkspaceCollection(collection)) nextAssignments[documentId] = collectionId;
        }
        for (const [documentId, collectionId] of Object.entries(memberships)) {
          // One that has been deleted holds nothing.
          if (collectionId !== null && nextCollections[collectionId]) nextAssignments[documentId] = collectionId;
          else delete nextAssignments[documentId];
        }
        set({ collections: nextCollections, assignments: nextAssignments, workspaceId });
      },

      dropWorkspaceCollections: () => {
        const { collections, workspaceId, hydrateFromRelay } = get();
        if (workspaceId === null && !Object.values(collections).some(isWorkspaceCollection)) return;
        hydrateFromRelay({ workspaceId: null, definitions: [], memberships: {} });
      },

      reset: () => set(initialState),
    }),
    {
      name: 'docushark-collections',
      version: 2,
      storage: sharedCollections.storage,
      migrate: (persisted, version) => migrateCollections(persisted, version),
      // `workspaceId` came later, without a new version: a build that doesn't
      // know it leaves it out, and then the workspace's are read again.
      partialize: (state) => ({
        collections: state.collections,
        assignments: state.assignments,
        workspaceId: state.workspaceId,
      }),
    }
  )
);

sharedCollections.follow(useCollectionStore, (stored, state) => withOurWorkspace(personalOf(stored), state));

/** The longest name a workspace takes for a collection, in characters. */
export const MAX_COLLECTION_NAME_LENGTH = 120;

/** Preset swatches for the collection recolor picker. */
export const COLLECTION_SWATCHES: readonly string[] = [
  '#ef4444', // red
  '#f59e0b', // amber
  '#10b981', // emerald
  '#3b82f6', // blue
  '#8b5cf6', // violet
  '#ec4899', // pink
];

/** Names for the swatches, for their accessible labels. */
export const COLLECTION_SWATCH_NAMES: Readonly<Record<string, string>> = {
  '#ef4444': 'Red',
  '#f59e0b': 'Amber',
  '#10b981': 'Emerald',
  '#3b82f6': 'Blue',
  '#8b5cf6': 'Violet',
  '#ec4899': 'Pink',
};
