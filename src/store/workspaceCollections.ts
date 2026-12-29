/**
 * What this device knows of the collections of the workspace it's in, besides
 * what's on the screen: what the workspace itself has, which changes are still
 * on their way there, and how the last read went.
 *
 * `collectionStore` has what's on the screen, and is stored. That's always this:
 * what the workspace has, with the changes on their way made to it. So a change
 * that isn't saved is undone by forgetting it.
 *
 * This lasts for as long as the app runs. It imports neither the workspace's
 * documents nor the queue of unsent saves, so that both can ask it.
 */

import { create } from 'zustand';
import type { RelayCollectionDef } from '../api/relayClient';
import type { DocumentMetadata } from '../types/Document';
import { activeWorkspaceId } from './activeWorkspace';
import { isWorkspaceCollection, useCollectionStore, type Collection } from './collectionStore';
import { useConnectionStore } from './connectionStore';

/** A change to the workspace's collections that it doesn't have yet. */
export interface CollectionChange {
  /** The collection it's about. Null for their order. */
  id: string | null;
  /**
   * The collections with it made: the same list if there's nothing left to do,
   * and null if the collection it's about isn't there.
   */
  make: (defs: RelayCollectionDef[]) => RelayCollectionDef[] | null;
  /** What to say if it isn't saved (“Specs” wasn’t renamed.), before why. */
  failed: string;
}

/** A document on its way to a collection, or out of its own (`null`). */
export interface Move {
  readonly to: string | null;
  /** Until it's sent. One that isn't being sent waits for the document's own changes. */
  sending: Promise<unknown> | null;
}

/** One workspace's collections, as this device knows them. */
export interface KnownCollections {
  readonly workspaceId: string;
  /** Whether they've been read, in this run of the app or an earlier one. */
  read: boolean;
  /** Its collections, as last read or saved. */
  defs: RelayCollectionDef[];
  /** Changes to them on their way, the oldest first. */
  changes: CollectionChange[];
  /** documentId -> the collection the workspace has it in, or null for none. One that isn't here isn't known. */
  members: Map<string, string | null>;
  /** documentId -> where it's on its way to. */
  moves: Map<string, Move>;
  /** documentId -> when its last move arrived. A list asked for before that doesn't know. */
  movedAt: Map<string, number>;
  /**
   * The last of the reads and changes. They take turns, so that none puts back
   * what another took away. A workspace that doesn't answer holds up only its own.
   */
  turns: Promise<unknown>;
}

/** Counts up, so of two moments the later one is always more. */
let clock = 0;
export const tick = (): number => ++clock;

export function toRelayDef({ id, name, order, color }: Collection): RelayCollectionDef {
  return { id, name, order, ...(color !== undefined ? { color } : {}) };
}

let known: KnownCollections | null = null;

/**
 * What's known of the workspace this device is in now. After a switch, or a
 * sign-in by another tab, that's what the screen shows of it, and nothing if
 * that's another workspace's.
 */
export function knownHere(): KnownCollections {
  const workspaceId = activeWorkspaceId();
  if (known?.workspaceId === workspaceId) return known;

  const shown = useCollectionStore.getState();
  // One stored by an earlier version doesn't say whose it is. It isn't shown
  // until it's read, but says where a document is until then.
  const isAnothers = shown.workspaceId !== null && shown.workspaceId !== workspaceId;
  const theirs = isAnothers ? [] : Object.values(shown.collections).filter(isWorkspaceCollection);
  const ids = new Set(theirs.map((c) => c.id));
  known = {
    workspaceId,
    read: shown.workspaceId === workspaceId,
    defs: theirs.map(toRelayDef),
    changes: [],
    members: new Map(Object.entries(shown.assignments).filter(([, collectionId]) => ids.has(collectionId))),
    moves: new Map(),
    movedAt: new Map(),
    turns: Promise.resolve(),
  };
  return known;
}

/** Leaving a workspace: its collections go from the screen, and nothing that was known of them stays. */
export function leaveWorkspaceCollections(): void {
  known = null;
  useCollectionStore.getState().dropWorkspaceCollections();
}

/**
 * The collection a workspace's document is in, or is on its way to: null for
 * none, undefined when this device can't tell. The two must stay apart. A
 * document saved whole without a collection is taken out of the one it's in, and
 * after a switch nothing is known here of the last workspace's.
 *
 * `listed` is the workspace's own word on the document, if it has listed it.
 */
export function collectionOfDocument(documentId: string, listed: DocumentMetadata | undefined): string | null | undefined {
  const { moves, members } = knownHere();
  const move = moves.get(documentId);
  if (move) return move.to;
  const collectionId = members.get(documentId);
  if (collectionId !== undefined) return collectionId;
  return listed && (listed.collectionId ?? null);
}

// ============ How the last read went ============

/** One read of a workspace's documents and collections, and when it was asked for. */
export interface CollectionsRead {
  workspaceId: string;
  asked: number;
}

/** Session state, so in a store that isn't stored (see `movingToTrash.ts`). */
const useLastRead = create<{ last: CollectionsRead | null; failed: boolean }>(() => ({ last: null, failed: false }));

/** The workspace's documents and collections are being asked for. */
export function collectionsAsked(workspaceId: string): CollectionsRead {
  const last = { workspaceId, asked: tick() };
  useLastRead.setState({ last, failed: false });
  return last;
}

/** They couldn't be read. Not said of one that has been asked for again since. */
export function collectionsNotRead(read: CollectionsRead): void {
  if (useLastRead.getState().last === read) useLastRead.setState({ failed: true });
}

/**
 * Whether the workspace's collections are those on the screen (`known`), are
 * still to be read (`loading`), or couldn't be (`failed`). Those that were read
 * stay known when a later read fails.
 */
export type CollectionsStatus = 'known' | 'loading' | 'failed';

function statusOf(workspaceId: string, shown: string | null, { last, failed }: { last: CollectionsRead | null; failed: boolean }) {
  if (shown === workspaceId) return 'known';
  return failed && last?.workspaceId === workspaceId ? 'failed' : 'loading';
}

/** Whether the workspace's collections have been asked for in this run of the app. Nothing asks for them while the socket is down. */
export const areCollectionsAsked = (): boolean => useLastRead.getState().last?.workspaceId === activeWorkspaceId();

export function collectionsHere(): CollectionsStatus {
  return statusOf(activeWorkspaceId(), useCollectionStore.getState().workspaceId, useLastRead.getState());
}

/** Reactive form of {@link collectionsHere}. */
export function useCollectionsHere(): CollectionsStatus {
  const workspaceId = useConnectionStore(activeWorkspaceId);
  const shown = useCollectionStore((s) => s.workspaceId);
  const read = useLastRead();
  return statusOf(workspaceId, shown, read);
}
