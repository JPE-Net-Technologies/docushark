/**
 * The open workspace document is read-only while it moves to Trash (DSK-315).
 * Trash takes its copy at the start of the move; anything typed while the
 * workspace deleted the document missed that copy, and stayed only in a
 * stored copy nothing lists.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

const ID = 'doc-x';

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
  useDocumentRegistry.setState({ movingToTrash: {} });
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
    expect(useDocumentRegistry.getState().movingToTrash[ID]).toBeUndefined();
  });

  it('a refused delete ends the mark: the document stays open, editable, with its content', async () => {
    openWorkspaceDocument(async () => {
      throw new Error('relay down');
    });

    await expect(useRelayDocumentStore.getState().trashRelayDocument(ID)).rejects.toThrow();

    expect(usePersistenceStore.getState().currentDocumentId).toBe(ID);
    expect(isActiveDocReadOnly()).toBe(false);
    expect(useDocumentRegistry.getState().movingToTrash[ID]).toBeUndefined();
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

    act(() => useDocumentRegistry.getState().setMovingToTrash(ID, true));
    expect([readOnly.result.current, moving.result.current]).toEqual([true, true]);

    act(() => useDocumentRegistry.getState().setMovingToTrash(ID, false));
    expect([readOnly.result.current, moving.result.current]).toEqual([false, false]);
  });

  it('the mark is never stored', () => {
    useDocumentRegistry.getState().setMovingToTrash(ID, true);
    // Any change to the registry writes its stored state.
    useDocumentRegistry.getState().setActiveDocument(null);
    expect(localStorage.getItem('docushark-document-registry') ?? '').not.toContain('movingToTrash');
    useDocumentRegistry.getState().setMovingToTrash(ID, false);
  });
});
