/**
 * The Trash says only what happened. A workspace document, live or an offline
 * copy, can't be deleted without a session: the delete went nowhere, yet the
 * confirm promised it would "leave the workspace once you reconnect" (nothing
 * queued it), and the toast said "removed — a recoverable copy is in your
 * Trash". An offline copy was dropped from the list with "You can restore it
 * from the Trash later", and nothing reached the Trash. A delete the relay
 * refused was reported as done too, and the document's local writing cache was
 * purged all the same.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({ purge: vi.fn() }));

// The delete path purges the doc's local CRDT room (y-indexeddb), which jsdom
// lacks; the mock also shows whether it ran.
vi.mock('../../collaboration', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../collaboration')>();
  return { ...mod, purgeLocalDocRoom: h.purge };
});

import { canDelete, useDocumentBrowserModel } from './useDocumentBrowserModel';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { saveDocumentToStorage } from '../../store/persistenceStore';
import { useRelayDocumentStore } from '../../store/relayDocumentStore';
import { useConnectionStore } from '../../store/connectionStore';
import { useNotificationStore } from '../../store/notificationStore';
import { useConfirmStore, type ConfirmRequest } from '../confirm/confirmStore';
import { getDocumentMetadata, type DiagramDocument } from '../../types/Document';
import { toCachedDocument, type RemoteDocument } from '../../types/DocumentRegistry';

const HOUR = 60 * 60 * 1000;

function makeDoc(id: string, name: string): DiagramDocument {
  return {
    id,
    name,
    pages: {},
    pageOrder: [],
    activePageId: '',
    createdAt: 1,
    modifiedAt: 1,
    version: 2,
  } as unknown as DiagramDocument;
}

function seedLocal(id: string, name: string) {
  const doc = makeDoc(id, name);
  saveDocumentToStorage(doc);
  useDocumentRegistry.getState().registerLocal(getDocumentMetadata(doc));
}

function seedRemote(id: string, name: string) {
  useDocumentRegistry
    .getState()
    .registerRemote(getDocumentMetadata(makeDoc(id, name)), 'localhost:9876', 'owner');
}

/** A workspace document's offline copy, as the registry demotes it when the session drops. */
function seedCached(id: string, name: string, permission: RemoteDocument['permission'] = 'owner') {
  seedRemote(id, name);
  const remote = useDocumentRegistry.getState().getRecord(id) as RemoteDocument;
  useDocumentRegistry.setState((s) => ({
    entries: { ...s.entries, [id]: { ...s.entries[id]!, record: toCachedDocument({ ...remote, permission }) } },
  }));
}

function signIn() {
  useRelayDocumentStore.setState({ authenticated: true });
  useConnectionStore.getState().setToken('tok', Date.now() + HOUR);
}

const messages = (severity: string) =>
  useNotificationStore
    .getState()
    .notifications.filter((n) => n.severity === severity)
    .map((n) => n.message);

/** Run a model action that raises the app's confirm, answering it `answer`. */
async function answering(answer: boolean, action: () => Promise<void>) {
  let pending!: Promise<void>;
  act(() => {
    pending = action();
  });
  await waitFor(() => expect(useConfirmStore.getState().current?.kind).toBe('confirm'));
  const asked = useConfirmStore.getState().current as ConfirmRequest | null;
  act(() => useConfirmStore.getState()._resolve(answer));
  await act(async () => {
    await pending;
  });
  return asked;
}

/**
 * Run a model action that should ask nothing. Any confirm it raises is
 * answered No at once, so the test can't hang on it, and returned.
 */
async function askingNothing(action: () => Promise<void>) {
  const raised: unknown[] = [];
  const unsubscribe = useConfirmStore.subscribe((s) => {
    if (s.current && !raised.includes(s.current)) {
      raised.push(s.current);
      queueMicrotask(() => useConfirmStore.getState()._resolve(false));
    }
  });
  try {
    await act(async () => {
      await action();
    });
  } finally {
    unsubscribe();
  }
  return raised;
}

let trash: ReturnType<typeof vi.fn>;
let hardDelete: ReturnType<typeof vi.fn>;

beforeEach(() => {
  cleanup();
  localStorage.clear();
  useDocumentRegistry.setState({ entries: {} });
  useNotificationStore.getState().dismissAll();
  useConfirmStore.setState({ current: null, queue: [] });
  h.purge.mockReset();
  h.purge.mockResolvedValue(undefined);
  trash = vi.fn().mockResolvedValue(undefined);
  hardDelete = vi.fn().mockResolvedValue(undefined);
  useRelayDocumentStore.setState({ trashRelayDocument: trash, deleteFromHost: hardDelete, authenticated: false });
  useConnectionStore.getState().reset();
});

afterEach(() => {
  useRelayDocumentStore.setState({ authenticated: false });
  useConnectionStore.getState().reset();
});

describe('deleting a workspace document without a session', () => {
  it('is refused, and says why, rather than promising a delete nothing will make', async () => {
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());

    const raised = await askingNothing(() => result.current.handleDelete('r1'));

    expect(raised).toEqual([]);
    expect(trash).not.toHaveBeenCalled();
    expect(h.purge).not.toHaveBeenCalled();
    expect(messages('success')).toEqual([]);
    expect(messages('warning')).toEqual([
      '“Plan” is in the workspace, so deleting it needs a connection. Try again once you’re back online.',
    ]);
    expect(useDocumentRegistry.getState().getRecord('r1')).toBeTruthy();
  });

  it('is refused for an offline copy too, which used to vanish from the list and never reach the Trash', async () => {
    seedCached('c1', 'Notes');
    const { result } = renderHook(() => useDocumentBrowserModel());

    const raised = await askingNothing(() => result.current.handleDelete('c1'));

    expect(raised).toEqual([]);
    expect(trash).not.toHaveBeenCalled();
    expect(messages('warning')).toHaveLength(1);
    expect(useDocumentRegistry.getState().getRecord('c1')?.type).toBe('cached');
  });

  it('is refused for a permanent delete as well', async () => {
    seedCached('c1', 'Notes');
    const { result } = renderHook(() => useDocumentBrowserModel());

    const raised = await askingNothing(() => result.current.handlePermanentDelete('c1'));

    expect(raised).toEqual([]);
    expect(hardDelete).not.toHaveBeenCalled();
    expect(messages('warning')).toHaveLength(1);
    expect(useDocumentRegistry.getState().getRecord('c1')).toBeTruthy();
  });
});

describe('a delete the relay refuses', () => {
  it('says it failed, and keeps the local writing cache', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    trash.mockRejectedValueOnce(new Error('Not connected to host'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = renderHook(() => useDocumentBrowserModel());

    const asked = await answering(true, () => result.current.handleDelete('r1'));

    expect(asked?.details).toBe('A recoverable copy is kept in your Trash.');
    expect(trash).toHaveBeenCalledWith('r1');
    expect(h.purge).not.toHaveBeenCalled();
    expect(messages('success')).toEqual([]);
    expect(messages('error')).toEqual(['“Plan” wasn’t deleted. Check your connection and try again.']);
  });

  it('says so for a permanent delete, and keeps the cache and the collection', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    hardDelete.mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = renderHook(() => useDocumentBrowserModel());

    await askingNothing(() => result.current.handlePermanentDelete('r1'));

    expect(h.purge).not.toHaveBeenCalled();
    expect(messages('error')).toEqual(['“Plan” wasn’t deleted. Check your connection and try again.']);
  });

  it('and one that succeeds still reports success and purges the cache', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());

    await answering(true, () => result.current.handleDelete('r1'));

    expect(h.purge).toHaveBeenCalledWith('r1');
    expect(messages('success')).toEqual(['“Plan” removed — a recoverable copy is in your Trash']);
    expect(messages('error')).toEqual([]);
  });
});

describe('deleting a selection', () => {
  it('offline, deletes the personal documents and says the workspace ones stay', async () => {
    seedLocal('l1', 'Mine');
    seedRemote('r1', 'Plan');
    seedRemote('r2', 'Spec');
    const { result } = renderHook(() => useDocumentBrowserModel());
    act(() => {
      result.current.handleSelectToggle('l1', { shift: false, meta: false });
      result.current.handleSelectToggle('r1', { shift: false, meta: false });
      result.current.handleSelectToggle('r2', { shift: false, meta: false });
    });

    const asked = await answering(true, () => result.current.handleBulkDelete());

    expect(asked?.title).toBe('Delete 1 document?');
    expect(asked?.details).toBe(
      'The 2 workspace documents in the selection stay until you’re back online: deleting them needs a connection.',
    );
    expect(trash).not.toHaveBeenCalled();
    expect(useDocumentRegistry.getState().getRecord('l1')).toBeUndefined();
    expect(useDocumentRegistry.getState().getRecord('r1')).toBeTruthy();
    expect(messages('success')).toEqual(['1 document moved to Trash']);
  });

  it('offline, with only workspace documents selected, asks nothing and says why', async () => {
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());
    act(() => result.current.handleSelectToggle('r1', { shift: false, meta: false }));

    const raised = await askingNothing(() => result.current.handleBulkDelete());

    expect(raised).toEqual([]);
    expect(trash).not.toHaveBeenCalled();
    expect(messages('warning')).toEqual([
      'The selected documents are in the workspace, so deleting them needs a connection. Try again once you’re back online.',
    ]);
  });

  it('signed in, counts only what was deleted and names what wasn’t', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    seedRemote('r2', 'Spec');
    trash.mockImplementation(async (id: string) => {
      if (id === 'r2') throw new Error('refused');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = renderHook(() => useDocumentBrowserModel());
    act(() => {
      result.current.handleSelectToggle('r1', { shift: false, meta: false });
      result.current.handleSelectToggle('r2', { shift: false, meta: false });
    });

    const asked = await answering(true, () => result.current.handleBulkDelete());

    expect(asked?.title).toBe('Delete 2 documents?');
    expect(messages('success')).toEqual(['1 document moved to Trash']);
    expect(messages('error')).toEqual(['1 document wasn’t deleted. Check your connection and try again.']);
    expect(h.purge).toHaveBeenCalledTimes(1);
  });
});

describe('who may delete an offline copy', () => {
  it('is who may delete the workspace document: its owner, or a workspace manager', () => {
    const owner = toCachedDocument({
      ...(getDocumentMetadata(makeDoc('c1', 'N')) as object),
      type: 'remote',
      relayId: 'r',
      workspaceId: 'w',
      ownerId: 'u1',
      ownerName: 'U',
      permission: 'owner',
      syncState: 'synced',
      lastSyncedAt: 1,
    } as RemoteDocument);
    const editor = { ...owner, permission: 'editor' as const };

    expect(canDelete(owner)).toBe(true);
    expect(canDelete(editor)).toBe(false);
    expect(canDelete(editor, undefined, 'owner')).toBe(true);
  });
});
