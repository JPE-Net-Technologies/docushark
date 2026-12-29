/**
 * The open workspace document is read-only while it moves to Trash (DSK-315).
 * Trash takes its copy at the start of the move; anything typed while the
 * workspace deleted the document missed that copy, and stayed only in a
 * stored copy nothing lists.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../collaboration/ensureCollabSession', () => ({
  ensureCollabSessionForDoc: vi.fn(async () => {}),
  purgeLocalDocRoom: vi.fn(async () => {}),
}));
const cache = vi.hoisted(() => ({
  get: vi.fn(async () => null),
  put: vi.fn(async () => {}),
  getMeta: vi.fn(() => null),
  list: vi.fn(() => []),
  getCachedIds: vi.fn(() => []),
  remove: vi.fn(async () => {}),
}));
vi.mock('../storage/RelayDocumentCache', () => ({ RelayDocumentCache: cache }));
const sync = vi.hoisted(() => ({
  queueSave: vi.fn(() => ({ id: 'op-1' })),
  hasPendingChanges: vi.fn(() => false),
  processQueueForHost: vi.fn(async () => []),
  discardPending: vi.fn(),
  pendingDocument: vi.fn(() => undefined),
}));
vi.mock('../collaboration/SyncStateManager', () => ({ getSyncStateManager: () => sync }));
vi.mock('../api/webClient', async (importOriginal) => {
  const original = await importOriginal<typeof import('../api/webClient')>();
  return { ...original, webClient: { ...original.webClient, revokeShareLink: async () => undefined } };
});

import { usePersistenceStore } from './persistenceStore';
import { NoRoomInTrashError, useRelayDocumentStore } from './relayDocumentStore';
import { useDocumentStore } from './documentStore';
import { useTrashStore } from './trashStore';
import {
  activeDocReadOnlyReason,
  isActiveDocReadOnly,
  useActiveDocMovingToTrash,
  useActiveDocReadOnly,
  useDocumentRegistry,
} from './documentRegistry';
import { isMovingToTrash, setMovingToTrash, useMovingToTrashStore } from './movingToTrash';

const ID = 'doc-x';
const REGISTRY_KEY = 'docushark-document-registry';

function doc(modifiedAt: number) {
  const shape = { id: 's1', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, text: 'plan' };
  return {
    id: ID, name: 'Plan', version: 2, createdAt: 1, modifiedAt, isRelayDocument: true,
    pages: { p1: { id: 'p1', name: 'P', shapes: { s1: shape }, shapeOrder: ['s1'], createdAt: 1, modifiedAt: 1 } },
    pageOrder: ['p1'], activePageId: 'p1',
  };
}

/** The workspace document, owned by this user, with the workspace's delete given. */
function workspaceDocument(deleteDocument: () => Promise<void>): void {
  const meta = { id: ID, name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 100 };
  useRelayDocumentStore.setState({ documentCache: { [ID]: doc(100) as never }, relayDocuments: { [ID]: meta as never } });
  useDocumentRegistry.getState().registerRemote(meta as never, 'relay-1', 'owner' as never);
  useRelayDocumentStore.getState().setProvider({ deleteDocument } as never);
}

/** Open it in the editor. */
function openIt(): void {
  usePersistenceStore.getState().loadRemoteDocument(doc(100) as never);
  useDocumentRegistry.getState().setActiveDocument(ID);
  expect(usePersistenceStore.getState().currentDocumentId).toBe(ID);
}

/** The open workspace document, owned by this user, with the workspace's delete given. */
function openWorkspaceDocument(deleteDocument: () => Promise<void>): void {
  workspaceDocument(deleteDocument);
  openIt();
}

/** Deletes not answered yet: a test that fails half-way leaves its move waiting. */
const unanswered = new Set<() => void>();

/** A delete the workspace answers only when the test says so. */
function slowDelete() {
  let started = false;
  const deleteDocument = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        started = true;
        unanswered.add(resolve);
      }),
  );
  const finish = () => {
    for (const answer of unanswered) answer();
    unanswered.clear();
  };
  return { deleteDocument, started: () => started, finish };
}

beforeEach(() => {
  localStorage.clear();
  usePersistenceStore.setState({ currentDocumentId: null, documents: {}, isDirty: false });
  useDocumentRegistry.setState({ activeDocumentId: null });
  useMovingToTrashStore.setState({ moving: {} });
});
afterEach(async () => {
  vi.restoreAllMocks();
  // Answer a delete a failed test left waiting, and let its move end: the next
  // test's Move to Trash would otherwise join that move.
  for (const answer of unanswered) answer();
  unanswered.clear();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

describe('Move to Trash of the open workspace document', () => {
  it('is read-only from the start of the move until the workspace has deleted it', async () => {
    const workspace = slowDelete();
    openWorkspaceDocument(workspace.deleteDocument);
    expect(isActiveDocReadOnly()).toBe(false);

    const move = useRelayDocumentStore.getState().trashRelayDocument(ID);
    // At once, before Trash takes its copy.
    expect(isActiveDocReadOnly()).toBe(true);
    await vi.waitFor(() => expect(workspace.started()).toBe(true));
    // Still, while the workspace deletes it.
    expect(isActiveDocReadOnly()).toBe(true);

    workspace.finish();
    await move;
    expect(isMovingToTrash(ID)).toBe(false);
  });

  it('a refused delete ends the mark: the document stays open, editable, with its content', async () => {
    openWorkspaceDocument(async () => {
      throw new Error('relay down');
    });

    await expect(useRelayDocumentStore.getState().trashRelayDocument(ID)).rejects.toThrow();

    expect(usePersistenceStore.getState().currentDocumentId).toBe(ID);
    expect(isActiveDocReadOnly()).toBe(false);
    expect(isMovingToTrash(ID)).toBe(false);
    expect(useDocumentStore.getState().shapeOrder).toEqual(['s1']);
    expect(useDocumentStore.getState().shapes['s1']).toMatchObject({ type: 'rectangle', text: 'plan' });
  });

  it('marks only the document moving: another one opened meanwhile is editable', async () => {
    const workspace = slowDelete();
    openWorkspaceDocument(workspace.deleteDocument);
    const move = useRelayDocumentStore.getState().trashRelayDocument(ID);
    const readOnly = renderHook(() => useActiveDocReadOnly());
    const moving = renderHook(() => useActiveDocMovingToTrash());
    expect(isActiveDocReadOnly()).toBe(true);
    expect([readOnly.result.current, moving.result.current, activeDocReadOnlyReason() === 'moving-to-trash']).toEqual([true, true, true]);

    act(() => {
      useDocumentRegistry.getState().registerLocal({ id: 'mine', name: 'Mine', pageCount: 1, createdAt: 1, modifiedAt: 1 } as never);
      useDocumentRegistry.getState().setActiveDocument('mine');
    });
    expect(isActiveDocReadOnly()).toBe(false);
    expect([readOnly.result.current, moving.result.current, activeDocReadOnlyReason() === 'moving-to-trash']).toEqual([false, false, false]);

    await vi.waitFor(() => expect(workspace.started()).toBe(true));
    workspace.finish();
    await move.catch(() => {});
  });

  it('a document opened while it moves is read-only too', async () => {
    const workspace = slowDelete();
    workspaceDocument(workspace.deleteDocument);
    // Moved from the Documents list, with nothing open.
    const move = useRelayDocumentStore.getState().trashRelayDocument(ID);
    await vi.waitFor(() => expect(workspace.started()).toBe(true));

    openIt();
    const readOnly = renderHook(() => useActiveDocReadOnly());
    expect(isActiveDocReadOnly()).toBe(true);
    expect(readOnly.result.current).toBe(true);

    workspace.finish();
    await move;
    expect(isMovingToTrash(ID)).toBe(false);
  });

  it('a second Move to Trash while the first runs joins it, and the document stays read-only', async () => {
    const workspace = slowDelete();
    openWorkspaceDocument(workspace.deleteDocument);
    const move = useRelayDocumentStore.getState().trashRelayDocument(ID);
    await vi.waitFor(() => expect(workspace.started()).toBe(true));

    expect(useRelayDocumentStore.getState().trashRelayDocument(ID)).toBe(move);
    await Promise.resolve();
    expect(isActiveDocReadOnly()).toBe(true);

    workspace.finish();
    await move;
    expect(workspace.deleteDocument).toHaveBeenCalledTimes(1);
    expect(isMovingToTrash(ID)).toBe(false);
  });

  it('no room in Trash: nothing is deleted, and the document is editable again', async () => {
    const deleteDocument = vi.fn(async () => undefined);
    openWorkspaceDocument(deleteDocument);
    const trashStranded = useTrashStore.getState().trashStranded;
    useTrashStore.setState({ trashStranded: () => false });
    try {
      await expect(useRelayDocumentStore.getState().trashRelayDocument(ID)).rejects.toBeInstanceOf(NoRoomInTrashError);
    } finally {
      useTrashStore.setState({ trashStranded });
    }

    expect(deleteDocument).not.toHaveBeenCalled();
    expect(usePersistenceStore.getState().currentDocumentId).toBe(ID);
    expect(isMovingToTrash(ID)).toBe(false);
    expect(isActiveDocReadOnly()).toBe(false);
  });

  it('the editing surfaces follow the mark: read-only, and the toolbar says why', () => {
    openWorkspaceDocument(async () => undefined);
    const readOnly = renderHook(() => useActiveDocReadOnly());
    const moving = renderHook(() => useActiveDocMovingToTrash());
    expect([readOnly.result.current, moving.result.current]).toEqual([false, false]);

    act(() => setMovingToTrash(ID, true));
    expect([readOnly.result.current, moving.result.current]).toEqual([true, true]);

    act(() => setMovingToTrash(ID, false));
    expect([readOnly.result.current, moving.result.current]).toEqual([false, false]);
  });

  it('the mark is never stored: setting and clearing it write nothing', () => {
    openWorkspaceDocument(async () => undefined);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');

    setMovingToTrash(ID, true);
    expect(isActiveDocReadOnly()).toBe(true);
    setMovingToTrash(ID, false);
    expect(isActiveDocReadOnly()).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('on a full storage, the move still runs, and the mark ends with it', async () => {
    const deleteDocument = vi.fn(async () => undefined);
    openWorkspaceDocument(deleteDocument);
    // Storage is full: a write that grows the registry's stored copy is refused,
    // as a browser refuses it.
    const realSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      const before = this.getItem(key);
      if (key === REGISTRY_KEY && before !== null && value.length > before.length) {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      realSetItem.call(this, key, value);
    });
    // A list refresh registers one more document, and its write is refused: the
    // stored registry is now behind the one in memory, so every registry write
    // grows it and is refused too. None of that is thrown.
    const other = { id: 'other', name: 'Other document', pageCount: 1, createdAt: 1, modifiedAt: 1 };
    useDocumentRegistry.getState().registerRemote(other as never, 'relay-1', 'owner' as never);
    expect(useDocumentRegistry.getState().getRecord('other')).toBeDefined();
    expect(localStorage.getItem(REGISTRY_KEY)).not.toContain('Other document');

    let move: Promise<void> | undefined;
    expect(() => {
      move = useRelayDocumentStore.getState().trashRelayDocument(ID);
    }).not.toThrow();
    expect(isActiveDocReadOnly()).toBe(true);
    await move;

    expect(deleteDocument).toHaveBeenCalledTimes(1);
    expect(isMovingToTrash(ID)).toBe(false);
  });
});
