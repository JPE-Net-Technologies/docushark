/**
 * collectionSync — the seam between the client `collectionStore` (what's on the
 * screen, network-free) and the relay's per-workspace collection registry
 * (JP-159).
 *
 * Two directions:
 *  - **Changes** (`syncedActions`): shown at once, then sent. Definitions use
 *    **read-modify-write** against the relay's current set (`GET` → change →
 *    `PUT`), so only that change is made and whatever else is there stays: the
 *    client store is never PUT wholesale (all Cloud workspaces share a relay
 *    origin, so that would corrupt other workspaces' registries). Membership
 *    uses the per-doc endpoint. A change that isn't saved is undone on the
 *    screen, and said.
 *  - **Reconcile** (`reconcileFromRelay`): on doc-list fetch, pull the relay's
 *    definitions + each relay doc's `collectionId` and show them. The relay is
 *    authoritative for relay-hosted docs; personal documents and collections
 *    are untouched.
 *
 * What the workspace has, and what's on its way there, is kept in
 * `workspaceCollections.ts`. The screen always shows the two together.
 */

import { nanoid } from 'nanoid';
import { RelayError, VersionConflictError, type RelayCollectionDef } from '../api/relayClient';
import { whatWentWrongWithDocument } from '../api/whatWentWrong';
import type { DocumentMetadata } from '../types/Document';
import { isSyncedDocument, type DocumentRecord } from '../types/DocumentRegistry';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import {
  useCollectionStore,
  isWorkspaceCollection,
  type Collection,
  type CollectionScope,
} from './collectionStore';
import { useNotificationStore } from './notificationStore';
import { getDocProvider, useRelayDocumentStore } from './relayDocumentStore';
import { useDocumentRegistry } from './documentRegistry';
import {
  collectionsHere,
  collectionsNotRead,
  knownHere,
  tick,
  type CollectionChange,
  type CollectionsRead,
  type KnownCollections,
  type Move,
} from './workspaceCollections';
import { mayAddToWorkspace, mayChangeCollections } from './workspaceRole';

/** A change can't be saved, for a reason that's known here, in words for people. */
class NotSaved extends Error {}

const left = () => new NotSaved('You left its workspace before it was saved.');
/** It was to go into a collection that couldn't be created, which has been said. */
const NEVER_CREATED = new NotSaved();

/** How many collections the relay lets a workspace have. Used only to explain a refusal. */
const MAX_COLLECTIONS = 200;

/** Put on the screen what the workspace has, with the changes on their way made to it. */
function show(mine: KnownCollections): void {
  if (mine !== knownHere()) return; // the screen is another workspace's by now
  const memberships: Record<string, string | null> = Object.fromEntries(mine.members);
  for (const [id, { to }] of mine.moves) memberships[id] = to;
  // One made personal since the workspace was last read has a place of its own here.
  for (const id of Object.keys(memberships)) if (docScopeOf(id) === 'local') delete memberships[id];
  try {
    useCollectionStore.getState().hydrateFromRelay({
      workspaceId: mine.read ? mine.workspaceId : null,
      definitions: mine.changes.reduce((defs, change) => change.make(defs) ?? defs, mine.defs),
      memberships,
    });
  } catch (e) {
    // This device's storage is full. The screen has them all the same, and the workspace's are read again.
    console.warn('[collectionSync] the collections couldn’t be stored on this device:', e);
  }
}

/** Do something with a workspace's collections once what came before it is done (`KnownCollections.turns`). */
function inTurn(mine: KnownCollections, run: () => Promise<void>): Promise<void> {
  const done = mine.turns.then(run);
  mine.turns = done.catch(() => undefined);
  return done;
}

/**
 * Whether there's a way to the workspace, which there is for as long as the
 * session lasts. `isCloudSignedIn` also says no while the socket is down, and
 * nothing here goes over that.
 */
export const reachesWorkspace = (): boolean => getDocProvider() !== null;

/** What the relay answers a request without a session, and one for what isn't theirs to change. */
const signedOut = () => new RelayError(401, '', 'signed out');
const notTheirs = () => new RelayError(403, '', 'view only');

/** The way to the workspace this is of. Never to another: what waits its turn can do so through a switch. */
function wayTo(mine: KnownCollections) {
  if (mine !== knownHere()) throw left();
  const provider = getDocProvider();
  if (!provider) throw signedOut();
  return provider;
}

/**
 * Send something, and once more if the connection failed or somebody else's
 * change came between. The first may have arrived and only its answer been
 * lost, so what's sent must come to the same when it's sent twice.
 */
async function sendTwice(send: () => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (error) {
    // Not after waiting for an answer that never came (504).
    const isPassing = error instanceof RelayError ? error.status >= 500 && error.status !== 504 : error instanceof TypeError;
    if (!isPassing && !(error instanceof VersionConflictError)) throw error;
    await send();
  }
}

/** Why a change wasn't saved, in words. `refused` is for one that isn't theirs to make. */
function why(error: unknown, refused: string): string {
  return error instanceof NotSaved ? error.message : whatWentWrongWithDocument(error, 'Try again in a moment.', refused);
}

/**
 * Make a change to the workspace's collections: on the screen now, and there in
 * its turn. If it isn't saved, that's said.
 */
function changeCollections(change: CollectionChange): void {
  const mine = knownHere();
  mine.changes.push(change);
  show(mine);
  void inTurn(mine, async () => {
    if (!mine.changes.includes(change)) return; // it was about one that couldn't be created
    try {
      await sendTwice(async () => {
        const provider = wayTo(mine);
        if (!provider.getCollections || !provider.setCollections) throw new Error('This relay has no collections');
        const { collections, version } = await provider.getCollections();
        if (mine !== knownHere()) throw left();
        // Which documents are in them isn't known by this: they've been read only with the list of those.
        mine.defs = collections;
        const next = change.make(collections);
        if (next === null) throw new NotSaved('It’s no longer in this workspace.');
        if (next === collections) return;
        // `version` is absent against a pre-JP-424 relay ⇒ legacy blind write.
        await provider.setCollections(next, version);
        mine.defs = next;
      });
      mine.changes = mine.changes.filter((other) => other !== change);
      // It answers again, so what couldn't be read may be read now. If not, that's said where they'd be.
      if (mine === knownHere() && collectionsHere() === 'failed') {
        void useRelayDocumentStore.getState().fetchDocumentList().catch(() => undefined);
      }
    } catch (error) {
      // What else was to be done to a collection that isn't there can't be done either.
      const isThere = mine.defs.some((def) => def.id === change.id);
      mine.changes = mine.changes.filter((other) => other !== change && (isThere || other.id !== change.id));
      const isFull = error instanceof RelayError && error.status === 400 && mine.defs.length >= MAX_COLLECTIONS;
      const reason = isFull
        ? 'This workspace has as many collections as it can hold.'
        : why(error, 'You can’t change this workspace’s collections.');
      const message = `${change.failed} ${reason}`;
      // In place of the same one, as when one colour after the other is tried.
      const { notifications, dismiss, error: say } = useNotificationStore.getState();
      for (const { id, message: before } of notifications) if (before === message) dismiss(id);
      say(message);
    }
    show(mine);
  });
}

/**
 * Save where a document goes. Answers what went wrong, or null when it's saved,
 * when a later move took its place, and when it waits: a document with changes
 * that aren't sent yet keeps its place, since its next save carries it.
 */
async function sendMove(mine: KnownCollections, id: string, move: Move, before: Move | undefined): Promise<unknown> {
  await before?.sending; // one at a time, so that the last place arrives last
  const isLast = () => mine.moves.get(id) === move;
  if (!isLast()) return null;
  try {
    const isThere = () => move.to === null || mine.defs.some((def) => def.id === move.to);
    if (!isThere()) await mine.turns; // it's still being created
    if (!isThere()) throw NEVER_CREATED;
    await sendTwice(async () => {
      const provider = wayTo(mine);
      if (!provider.setDocumentCollection) throw new Error('This relay has no collections');
      await provider.setDocumentCollection(id, move.to);
    });
    mine.members.set(id, move.to);
    mine.movedAt.set(id, tick());
    if (isLast()) mine.moves.delete(id);
    return null;
  } catch (error) {
    if (!isLast()) return null;
    const isRefused = error === NEVER_CREATED || (error instanceof RelayError && (error.isForbidden || error.status === 410));
    if (!isRefused && getSyncStateManager().hasPendingChanges(id)) return null;
    mine.moves.delete(id);
    return error;
  }
}

/**
 * What the workspace would answer to moving a document, or null if it would
 * take it. One with changes still to be sent needs no way there yet: its next
 * save carries its collection.
 */
function refusalToMove(record: DocumentRecord | undefined): RelayError | null {
  // One that isn't listed here, the relay has to say.
  if (!record || !isSyncedDocument(record)) return null;
  if (record.permission !== 'owner' && record.permission !== 'editor') return notTheirs();
  return reachesWorkspace() || getSyncStateManager().hasPendingChanges(record.id) ? null : signedOut();
}

/** Whether a document can be put in a collection, or taken out of one. What the menus go by. */
export const mayMoveDocument = (record: DocumentRecord): boolean => refusalToMove(record) === null;

/**
 * Send these documents to where they're on their way to, and say which didn't
 * get there, with those that were `refused` before they were sent.
 */
async function deliver(
  mine: KnownCollections,
  moves: Array<{ id: string; move: Move; before?: Move | undefined }>,
  refused: Array<{ id: string; to: string | null; error: unknown }> = [],
): Promise<void> {
  const answers = moves.map(({ id, move, before }) => {
    move.sending = sendMove(mine, id, move, before).finally(() => (move.sending = null));
    return move.sending;
  });
  const errors = await Promise.all(answers);
  const undone = moves.flatMap(({ id, move }, i) => (errors[i] === null ? [] : [{ id, to: move.to, error: errors[i] }]));
  if (undone.length > 0) show(mine);

  const told = [...undone.filter(({ error }) => error !== NEVER_CREATED), ...refused];
  const [first] = told;
  if (!first) return;
  const isOne = told.length === 1;
  const reasons = new Set(
    told.map(({ error }) =>
      error instanceof RelayError && error.status === 404
        ? `${isOne ? 'It’s' : 'They’re'} no longer in this workspace.`
        : why(error, `You can only view ${isOne ? 'it' : 'them'}.`),
    ),
  );
  const name = useDocumentRegistry.getState().getRecord(first.id)?.name;
  const all = moves.length + refused.length;
  const which = isOne
    ? name ? `“${name}”` : 'The document'
    : `${told.length === all ? '' : `${told.length} of `}${all} documents`;
  const what = first.to === null ? 'removed from ' + (isOne ? 'its collection' : 'their collections') : 'moved';
  useNotificationStore
    .getState()
    .error(`${which} ${isOne ? 'wasn’t' : 'weren’t'} ${what}. ${reasons.size === 1 ? [...reasons][0] : 'Try again in a moment.'}`);
}

/** Move documents of the workspace to one of its collections, or out of theirs: on the screen now, and there. */
function moveDocuments(documentIds: string[], to: string | null): void {
  const mine = knownHere();
  const { getRecord } = useDocumentRegistry.getState();
  const refused = documentIds.flatMap((id) => {
    const error = refusalToMove(getRecord(id));
    return error ? [{ id, to, error }] : [];
  });
  const moves = documentIds
    .filter((id) => !refused.some((other) => other.id === id))
    .map((id) => {
      const before = mine.moves.get(id);
      const move: Move = { to, sending: null };
      mine.moves.set(id, move);
      return { id, move, before };
    });
  show(mine);
  void deliver(mine, moves, refused);
}

/** The collection to change. None if it isn't there any more, or, having said why, if it isn't theirs to change. */
function toChange(id: string): Collection | undefined {
  const collection = useCollectionStore.getState().collections[id];
  return collection && isWorkspaceCollection(collection) && !mayChangeCollections() ? undefined : collection;
}

/** A collection by the name the workspace has for it. On the screen it can have one that isn't saved yet. */
const called = ({ id, name }: Collection): string => `“${knownHere().defs.find((def) => def.id === id)?.name ?? name}”`;

/** A change to one collection's definition. */
const edit =
  (id: string, change: (def: RelayCollectionDef) => RelayCollectionDef): CollectionChange['make'] =>
  (defs) =>
    defs.some((def) => def.id === id) ? defs.map((def) => (def.id === id ? change(def) : def)) : null;

/**
 * Sync-wrapped collection actions. UI should call these instead of the raw
 * store so every mutation writes through to the relay.
 */
export const syncedActions = {
  /**
   * Create a collection. Scope follows where it's born: connected to a workspace
   * → `workspace` (pushed to the relay registry); otherwise `local` (personal,
   * client-only). Pass an explicit `scope` to override (e.g. a per-card create
   * that must match the document's scope). Somebody who only views the workspace
   * makes theirs on the device.
   */
  createCollection(name: string, color?: string, scope?: CollectionScope): string {
    const resolvedScope: CollectionScope = scope ?? (reachesWorkspace() && mayAddToWorkspace() ? 'workspace' : 'local');
    if (resolvedScope === 'local') return useCollectionStore.getState().createCollection(name, color, 'local');
    const trimmed = name.trim();
    if (!trimmed || !mayChangeCollections()) return '';
    const id = nanoid();
    changeCollections({
      id,
      make: (defs) => {
        if (defs.some((def) => def.id === id)) return defs;
        const order = Math.max(-1, ...defs.map((def) => def.order)) + 1;
        return [...defs, { id, name: trimmed, order, ...(color !== undefined ? { color } : {}) }];
      },
      failed: `“${trimmed}” wasn’t created.`,
    });
    return id;
  },

  renameCollection(id: string, name: string): void {
    const collection = toChange(id);
    const trimmed = name.trim();
    if (!collection || !trimmed) return;
    if (!isWorkspaceCollection(collection)) useCollectionStore.getState().renameCollection(id, trimmed);
    else changeCollections({ id, make: edit(id, (def) => ({ ...def, name: trimmed })), failed: `${called(collection)} wasn’t renamed.` });
  },

  recolorCollection(id: string, color: string | undefined): void {
    const collection = toChange(id);
    if (!collection) return;
    if (!isWorkspaceCollection(collection)) {
      useCollectionStore.getState().recolorCollection(id, color);
      return;
    }
    const recolored = ({ color: _before, ...def }: RelayCollectionDef) => (color === undefined ? def : { ...def, color });
    changeCollections({ id, make: edit(id, recolored), failed: `The colour of ${called(collection)} wasn’t changed.` });
  },

  reorderCollections(orderedIds: string[]): void {
    const { collections, reorderCollections } = useCollectionStore.getState();
    const theirs = orderedIds.filter((id) => collections[id]?.scope === 'workspace');
    reorderCollections(orderedIds.filter((id) => !theirs.includes(id)));
    if (theirs.length === 0 || !mayAddToWorkspace()) return;
    // Those this client doesn't know (another client's) keep the order they have.
    const reordered = (def: RelayCollectionDef) => (theirs.includes(def.id) ? { ...def, order: theirs.indexOf(def.id) } : def);
    changeCollections({ id: null, make: (defs) => defs.map(reordered), failed: 'The order of the collections wasn’t saved.' });
  },

  deleteCollection(id: string): void {
    const collection = toChange(id);
    if (!collection) return;
    if (!isWorkspaceCollection(collection)) useCollectionStore.getState().deleteCollection(id);
    else {
      const without = (defs: RelayCollectionDef[]) => (defs.some((def) => def.id === id) ? defs.filter((def) => def.id !== id) : defs);
      changeCollections({ id, make: without, failed: `${called(collection)} wasn’t deleted.` });
    }
  },

  /** Assign/unassign documents. The workspace's are moved there too; a personal one's place is only here. */
  assignDocuments(documentIds: string[], collectionId: string | null): void {
    const theirs = documentIds.filter((id) => docScopeOf(id) === 'workspace');
    const personal = documentIds.filter((id) => !theirs.includes(id));
    if (personal.length > 0) useCollectionStore.getState().assignMany(personal, collectionId);
    if (theirs.length > 0) moveDocuments(theirs, collectionId);
  },
};

/**
 * A document's scope from its registry record: `local` for personal docs,
 * `workspace` for relay docs (remote *or* cached-offline — a cached doc is still
 * a workspace doc). Falls back to live relay membership when the record is
 * unknown. Kept in lockstep with the per-card menu's `record.type` derivation.
 */
export function docScopeOf(documentId: string): CollectionScope {
  const rec = useDocumentRegistry.getState().getRecord(documentId);
  if (rec) return rec.type === 'local' ? 'local' : 'workspace';
  return useRelayDocumentStore.getState().isRelayDocument(documentId) ? 'workspace' : 'local';
}

/**
 * The single choke point for assigning documents to a collection. Enforces that
 * a document and its collection share scope — a workspace document can only join
 * a workspace collection and a local document only a local collection. Matching
 * documents are assigned (and synced); mismatched ones are skipped with a
 * warning toast. Removal (`null`) is scope-agnostic, and for those that are in
 * a collection.
 *
 * Every assign entry point (per-card, bulk, new-collection-for-doc) must go
 * through here — calling `syncedActions.assignDocuments` with a non-null target
 * directly would bypass the guard.
 */
export function assignDocumentsScoped(documentIds: string[], collectionId: string | null): void {
  const { collections, assignments } = useCollectionStore.getState();
  if (collectionId === null) {
    syncedActions.assignDocuments(documentIds.filter((id) => assignments[id] !== undefined), null);
    return;
  }
  const collection = collections[collectionId];
  if (!collection) return;
  const target: CollectionScope = isWorkspaceCollection(collection) ? 'workspace' : 'local';

  const matched: string[] = [];
  let skipped = 0;
  for (const id of documentIds) {
    if (docScopeOf(id) === target) matched.push(id);
    else skipped += 1;
  }

  if (matched.length > 0) syncedActions.assignDocuments(matched, collectionId);

  if (skipped > 0) {
    useNotificationStore
      .getState()
      .warning(
        target === 'workspace'
          ? 'Documents on this device can’t go in a workspace’s collection.'
          : 'A workspace’s documents can’t go in a collection on this device.',
      );
  }
}

/** Take over which collection each document is in, from the workspace's list of them. */
function takeMembers(mine: KnownCollections, relayDocs: DocumentMetadata[], asked: number): void {
  const sync = getSyncStateManager();
  const members = new Map<string, string | null>();
  /** Moved since the list was asked for, so it may not say. */
  const isNewer = (id: string) => (mine.movedAt.get(id) ?? 0) > asked;
  for (const { id, collectionId = null } of relayDocs) {
    const before = mine.members.get(id);
    // Clear an absent membership only when there's no pending queued save for
    // that doc — an offline assign that reconnects before its content-save
    // replays would otherwise be reverted by a stale reconcile.
    const keeps = isNewer(id) || (collectionId === null && before !== undefined && sync.hasPendingChanges(id));
    members.set(id, keeps ? (before ?? null) : collectionId);
  }
  // Nor does it say anything of one that isn't there yet.
  for (const [id, before] of mine.members) if (!members.has(id) && (isNewer(id) || sync.hasPendingChanges(id))) members.set(id, before);
  mine.members = members;
}

/**
 * Pull the workspace's collections + relay-doc memberships and show them. Called
 * from `fetchDocumentList`, with the documents it listed. A failure here must
 * not fail the doc-list fetch.
 *
 * Waits its turn (JP-424): a change to the collections that was on its way
 * before this has landed by the time our GET runs, and is in what it fetches.
 */
export async function reconcileFromRelay(relayDocs: DocumentMetadata[], read: CollectionsRead): Promise<void> {
  const mine = knownHere();
  if (mine.workspaceId !== read.workspaceId) return; // another workspace's list, by now
  return inTurn(mine, async () => {
    takeMembers(mine, relayDocs, read.asked);
    try {
      const provider = wayTo(mine);
      if (!provider.getCollections) throw new Error('This relay has no collections');
      mine.defs = (await provider.getCollections()).collections;
      mine.read = true;
    } catch (e) {
      console.warn('[collectionSync] reconcile getCollections failed:', e);
      collectionsNotRead(read);
      show(mine);
      return;
    }
    show(mine);
    // Those that waited for their document's changes can go now.
    const waiting = [...mine.moves].filter(([, move]) => move.sending === null).map(([id, move]) => ({ id, move }));
    for (const move of waiting) void deliver(mine, [move]);
  });
}
