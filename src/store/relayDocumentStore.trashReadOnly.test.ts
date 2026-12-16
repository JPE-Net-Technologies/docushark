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
import { useRelayDocumentStore } from './relayDocumentStore';
import {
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

/** The open workspace document, owned by this user, with the workspace's delete given. */
function openWorkspaceDocument(deleteDocument: () => Promise<void>): void {
  const d = doc(100);
  const meta = { id: ID, name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 100 };
  useRelayDocumentStore.setState({ documentCache: { [ID]: d as never }, relayDocuments: { [ID]: meta as never } });
  useDocumentRegistry.getState().registerRemote(meta as never, 'relay-1', 'owner' as never);
  usePersistenceStore.getState().loadRemoteDocument(d as never);
  useDocumentRegistry.getState().setActiveDocument(ID);
  expect(usePersistenceStore.getState().currentDocumentId).toBe(ID);
  useRelayDocumentStore.getState().setProvider({ deleteDocument } as never);
}

beforeEach(() => {
  localStorage.clear();
  usePersistenceStore.setState({ currentDocumentId: null, documents: {}, isDirty: false });
  useMovingToTrashStore.setState({ moving: {} });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Move to Trash of the open workspace document', () => {
  it('is read-only from the start of the move until the workspace has deleted it', async () => {
    let deleting = false;
    let finish = () => {};
    openWorkspaceDocument(
      () =>
        new Promise<void>((resolve) => {
          deleting = true;
          finish = resolve;
        }),
    );
    expect(isActiveDocReadOnly()).toBe(false);

    const move = useRelayDocumentStore.getState().trashRelayDocument(ID);
    // At once, before Trash takes its copy.
    expect(isActiveDocReadOnly()).toBe(true);
    await vi.waitFor(() => expect(deleting).toBe(true));
    // Still, while the workspace deletes it.
    expect(isActiveDocReadOnly()).toBe(true);

    finish();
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
  });

  it('marks only the document moving: another one opened meanwhile is editable', async () => {
    let deleting = false;
    let finish = () => {};
    openWorkspaceDocument(
      () =>
        new Promise<void>((resolve) => {
          deleting = true;
          finish = resolve;
        }),
    );
    const move = useRelayDocumentStore.getState().trashRelayDocument(ID);
    expect(isActiveDocReadOnly()).toBe(true);

    useDocumentRegistry.getState().registerLocal({ id: 'mine', name: 'Mine', pageCount: 1, createdAt: 1, modifiedAt: 1 } as never);
    useDocumentRegistry.getState().setActiveDocument('mine');
    expect(isActiveDocReadOnly()).toBe(false);

    await vi.waitFor(() => expect(deleting).toBe(true));
    finish();
    await move.catch(() => {});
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
    // grows it and is refused too.
    const other = { id: 'other', name: 'Other document', pageCount: 1, createdAt: 1, modifiedAt: 1 };
    expect(() => useDocumentRegistry.getState().registerRemote(other as never, 'relay-1', 'owner' as never)).toThrow();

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
