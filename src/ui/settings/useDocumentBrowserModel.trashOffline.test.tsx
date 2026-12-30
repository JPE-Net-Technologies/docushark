/**
 * The Trash says only what happened. A workspace document, live or an offline
 * copy, is deleted on the relay or not at all, and every refusal says why.
 *
 * Before: without a session the delete went nowhere, yet the confirm promised
 * it would "leave the workspace once you reconnect" (nothing queued it), and
 * the toast said "removed — a recoverable copy is in your Trash". An offline
 * copy was dropped from the list with "You can restore it from the Trash
 * later", and nothing reached the Trash. A delete the relay refused was
 * reported as done, and the document's local writing cache was purged all the
 * same. A local document the Trash had no room for was lost outright.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({ purge: vi.fn(), trashWrites: true }));

// The delete path purges the doc's local CRDT room (y-indexeddb), which jsdom
// lacks; the mock also shows whether it ran.
vi.mock('../../collaboration', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../collaboration')>();
  return { ...mod, purgeLocalDocRoom: h.purge };
});

// The Trash's own storage: full when the test says so.
vi.mock('../../storage/TrashStorage', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../storage/TrashStorage')>();
  return {
    ...mod,
    moveToTrash: (...args: Parameters<typeof mod.moveToTrash>) => (h.trashWrites ? mod.moveToTrash(...args) : false),
  };
});

import { canDelete, useDocumentBrowserModel } from './useDocumentBrowserModel';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { loadDocumentFromStorage, saveDocumentToStorage } from '../../store/persistenceStore';
import { NoRoomInTrashError, useRelayDocumentStore, type DocumentProvider } from '../../store/relayDocumentStore';
import { useConnectionStore } from '../../store/connectionStore';
import { useCollectionStore } from '../../store/collectionStore';
import { useNotificationStore } from '../../store/notificationStore';
import { useConfirmStore, type ConfirmRequest } from '../confirm/confirmStore';
import { getDocumentMetadata, type DiagramDocument } from '../../types/Document';
import { toCachedDocument, type RemoteDocument } from '../../types/DocumentRegistry';
import { RelayError } from '../../api/relayClient';

// What `ReturnType<typeof vi.fn>` was before Vitest 4: callable with anything.
type AnyMock = Mock<(...args: any[]) => any>;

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
function seedCached(id: string, name: string) {
  seedRemote(id, name);
  const remote = useDocumentRegistry.getState().getRecord(id) as RemoteDocument;
  useDocumentRegistry.setState((s) => ({
    entries: { ...s.entries, [id]: { ...s.entries[id]!, record: toCachedDocument(remote) } },
  }));
}

/** A usable REST session: the token and the provider. The live socket isn't needed for a delete. */
function signIn({ live = true } = {}) {
  useRelayDocumentStore.setState({ authenticated: live });
  useConnectionStore.getState().setToken('tok', Date.now() + HOUR);
  useRelayDocumentStore.getState().setProvider({} as DocumentProvider);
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
    // The refusal's notification is imported lazily.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  } finally {
    unsubscribe();
  }
  return raised;
}

/** Let the lazily imported notifications land. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

let trash: AnyMock;
let hardDelete: AnyMock;
let refreshList: AnyMock;

beforeEach(() => {
  cleanup();
  localStorage.clear();
  useDocumentRegistry.setState({ entries: {} });
  useNotificationStore.getState().dismissAll();
  useConfirmStore.setState({ current: null, queue: [] });
  h.purge.mockReset();
  h.purge.mockResolvedValue(undefined);
  h.trashWrites = true;
  trash = vi.fn().mockResolvedValue(undefined);
  hardDelete = vi.fn().mockResolvedValue(undefined);
  refreshList = vi.fn().mockResolvedValue(undefined);
  useRelayDocumentStore.setState({
    trashRelayDocument: trash,
    deleteFromHost: hardDelete,
    fetchDocumentList: refreshList,
    authenticated: false,
  });
  useRelayDocumentStore.getState().setProvider(null);
  useConnectionStore.getState().reset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  useRelayDocumentStore.setState({ authenticated: false });
  useRelayDocumentStore.getState().setProvider(null);
  useConnectionStore.getState().reset();
  vi.restoreAllMocks();
});

describe('a workspace document that cannot be deleted from here now', () => {
  it('signed out: asks nothing, deletes nothing, and says to sign in', async () => {
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());

    const raised = await askingNothing(() => result.current.handleDelete('r1'));

    expect(raised).toEqual([]);
    expect(trash).not.toHaveBeenCalled();
    expect(h.purge).not.toHaveBeenCalled();
    expect(messages('success')).toEqual([]);
    expect(messages('warning')).toEqual(['“Plan” is in the workspace: sign in to delete it.']);
    expect(useDocumentRegistry.getState().getRecord('r1')).toBeTruthy();
  });

  it('offline: says it needs a connection', async () => {
    signIn();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());

    const raised = await askingNothing(() => result.current.handleDelete('r1'));

    expect(raised).toEqual([]);
    expect(trash).not.toHaveBeenCalled();
    expect(messages('warning')).toEqual([
      '“Plan” is in the workspace, so deleting it needs a connection. Try again once you’re back online.',
    ]);
  });

  it('after the session ended (its provider dropped, its token kept until it expires): says to sign in', async () => {
    signIn();
    useRelayDocumentStore.setState({ authenticated: false });
    useRelayDocumentStore.getState().setProvider(null);
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());

    await askingNothing(() => result.current.handleDelete('r1'));

    expect(trash).not.toHaveBeenCalled();
    expect(messages('warning')).toEqual(['“Plan” is in the workspace: sign in to delete it.']);
  });

  it('with a session but nothing yet to reach the workspace with: says so', async () => {
    signIn();
    useRelayDocumentStore.getState().setProvider(null);
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());

    await askingNothing(() => result.current.handleDelete('r1'));

    expect(trash).not.toHaveBeenCalled();
    expect(messages('warning')).toEqual(['“Plan” is in the workspace, which isn’t connected yet. Try again in a moment.']);
  });

  it('an offline copy, too, which used to vanish from the list and never reach the Trash', async () => {
    seedCached('c1', 'Notes');
    const { result } = renderHook(() => useDocumentBrowserModel());

    const raised = await askingNothing(() => result.current.handleDelete('c1'));

    expect(raised).toEqual([]);
    expect(trash).not.toHaveBeenCalled();
    expect(messages('warning')).toHaveLength(1);
    expect(useDocumentRegistry.getState().getRecord('c1')?.type).toBe('cached');
  });

  it('a permanent delete, too, refused before anything is asked', async () => {
    seedCached('c1', 'Notes');
    const { result } = renderHook(() => useDocumentBrowserModel());

    const raised = await askingNothing(() => result.current.handlePermanentDelete('c1'));

    expect(raised).toEqual([]);
    expect(hardDelete).not.toHaveBeenCalled();
    expect(messages('warning')).toHaveLength(1);
    expect(useDocumentRegistry.getState().getRecord('c1')).toBeTruthy();
  });
});

describe('a workspace document deleted over a REST session', () => {
  it('is deleted without the live socket, as a session kept for REST allows', async () => {
    signIn({ live: false });
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());

    await answering(true, () => result.current.handleDelete('r1'));

    expect(trash).toHaveBeenCalledWith('r1');
    expect(messages('success')).toEqual(['“Plan” removed — a recoverable copy is in your Trash']);
  });

  it('an offline copy, signed in, is deleted on the relay, not dropped from this device', async () => {
    signIn();
    seedCached('c1', 'Notes');
    const { result } = renderHook(() => useDocumentBrowserModel());

    await answering(true, () => result.current.handleDelete('c1'));

    expect(trash).toHaveBeenCalledWith('c1');
    expect(h.purge).toHaveBeenCalledWith('c1');
  });
});

describe('a delete the relay refuses says why, and keeps the local writing cache', () => {
  const refusals: Array<[string, unknown, string, string]> = [
    ['a failure of the network or the relay', new Error('Network error'), 'error', '“Plan” wasn’t deleted. Check your connection and try again.'],
    ['a document already deleted (410)', new RelayError(410, '/docs/r1', 'gone'), 'info', '“Plan” was already deleted from the workspace.'],
    // A 404 is the relay not finding it just now (a cold index after a restart): never "deleted" (DSK-269).
    ['a document not found just now (404)', new RelayError(404, '/docs/r1', 'not found'), 'error', '“Plan” couldn’t be found in the workspace just now. Try again in a moment.'],
    ['a refusal (403), which may be permission', new RelayError(403, '/docs/r1', 'forbidden'), 'error', 'The workspace refused to delete “Plan”: you may not have permission.'],
    ['a session to renew (401)', new RelayError(401, '/docs/r1', 'unauthorized'), 'error', '“Plan” wasn’t deleted: your session needed renewing. Try again.'],
    // Trash is tried first: with no room for the copy, nothing is deleted (DSK-315).
    ['no room in the Trash for its copy', new NoRoomInTrashError('Plan'), 'error', '“Plan” wasn’t deleted: there’s no room on this device to keep it in the Trash.'],
  ];

  for (const [what, error, severity, message] of refusals) {
    it(what, async () => {
      signIn();
      seedRemote('r1', 'Plan');
      trash.mockRejectedValueOnce(error);
      const { result } = renderHook(() => useDocumentBrowserModel());

      const asked = await answering(true, () => result.current.handleDelete('r1'));
      await settle();

      expect(asked?.details).toBe('A recoverable copy is kept in your Trash.');
      expect(h.purge).not.toHaveBeenCalled();
      expect(messages('success')).toEqual([]);
      expect(messages(severity)).toEqual([message]);
    });
  }

  for (const status of [410, 404]) {
    it(`a ${status} brings the list up to date, and a list that fails then is the list's to report`, async () => {
      signIn();
      seedRemote('r1', 'Plan');
      trash.mockRejectedValueOnce(new RelayError(status, '/docs/r1', 'refused'));
      // A plain function, not vi.fn: vitest handles the promises its mocks
      // return, which would hide a rejection left unhandled here.
      let listed = 0;
      useRelayDocumentStore.setState({
        fetchDocumentList: () => {
          listed++;
          return Promise.reject(new Error('list failed'));
        },
      });
      const { result } = renderHook(() => useDocumentBrowserModel());
      listed = 0; // the page asks once itself, for the collections

      await answering(true, () => result.current.handleDelete('r1'));
      await settle();

      expect(listed).toBe(1);
    });
  }

  it('a permanent delete already made elsewhere brings the list up to date too', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    hardDelete.mockRejectedValueOnce(new RelayError(410, '/docs/r1', 'gone'));
    const { result } = renderHook(() => useDocumentBrowserModel());

    await answering(true, () => result.current.handlePermanentDelete('r1'));
    await settle();

    expect(refreshList).toHaveBeenCalled();
    expect(messages('info')).toEqual(['“Plan” was already deleted from the workspace.']);
  });

  it('a permanent delete asks after the checks, and a refused one keeps the cache and the collection', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    const collection = useCollectionStore.getState().createCollection('Plans', undefined, 'workspace');
    useCollectionStore.getState().assignDocument('r1', collection);
    expect(useCollectionStore.getState().assignments['r1']).toBe(collection);
    hardDelete.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useDocumentBrowserModel());

    const asked = await answering(true, () => result.current.handlePermanentDelete('r1'));
    await settle();

    expect(asked?.title).toBe('Delete “Plan” permanently?');
    expect(asked?.danger).toBe(true);
    expect(h.purge).not.toHaveBeenCalled();
    expect(useCollectionStore.getState().assignments['r1']).toBe(collection);
    expect(messages('error')).toEqual(['“Plan” wasn’t deleted. Check your connection and try again.']);
  });

  it('a permanent delete leaves the document first if it is open: its stored copy goes with it', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());

    await answering(true, () => result.current.handlePermanentDelete('r1'));
    await settle();

    expect(hardDelete).toHaveBeenCalledWith('r1', { leaveOpenDocument: true });
  });

  it('a delete that succeeds still reports success and purges the cache', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());

    await answering(true, () => result.current.handleDelete('r1'));

    expect(h.purge).toHaveBeenCalledWith('r1');
    expect(messages('success')).toEqual(['“Plan” removed — a recoverable copy is in your Trash']);
    expect(messages('error')).toEqual([]);
  });
});

describe('a personal document the Trash has no room for', () => {
  it('is not deleted, and the person is told why', async () => {
    seedLocal('l1', 'Mine');
    h.trashWrites = false;
    const { result } = renderHook(() => useDocumentBrowserModel());

    await act(async () => {
      await result.current.handleDelete('l1');
    });
    await settle();

    expect(loadDocumentFromStorage('l1')).toBeTruthy();
    expect(useDocumentRegistry.getState().getRecord('l1')).toBeTruthy();
    expect(messages('success')).toEqual([]);
    expect(messages('error')).toEqual(['“Mine” wasn’t deleted: there’s no room on this device to keep it in the Trash.']);
  });
});

describe('deleting a selection', () => {
  function select(result: { current: ReturnType<typeof useDocumentBrowserModel> }, ...ids: string[]) {
    act(() => {
      for (const id of ids) result.current.handleSelectToggle(id, { shift: false, meta: false });
    });
  }

  it('signed out: deletes the personal documents, says which stay and why, and reports no failure', async () => {
    seedLocal('l1', 'Mine');
    seedRemote('r1', 'Plan');
    seedCached('c1', 'Notes');
    const { result } = renderHook(() => useDocumentBrowserModel());
    select(result, 'l1', 'r1', 'c1');

    const asked = await answering(true, () => result.current.handleBulkDelete());
    await settle();

    expect(asked?.title).toBe('Delete 1 document?');
    expect(asked?.details).toBe('The 2 workspace documents in the selection stay: sign in to delete them.');
    expect(trash).not.toHaveBeenCalled();
    expect(useDocumentRegistry.getState().getRecord('l1')).toBeUndefined();
    expect(useDocumentRegistry.getState().getRecord('r1')).toBeTruthy();
    expect(useDocumentRegistry.getState().getRecord('c1')?.type).toBe('cached');
    expect(messages('success')).toEqual(['1 document moved to Trash']);
    expect(messages('error')).toEqual([]);
  });

  it('offline, one workspace document stays: said in the singular', async () => {
    signIn();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    seedLocal('l1', 'Mine');
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());
    select(result, 'l1', 'r1');

    const asked = await answering(true, () => result.current.handleBulkDelete());

    expect(asked?.details).toBe(
      'The workspace document in the selection stays until you’re back online: deleting it needs a connection.',
    );
  });

  it('with one workspace document only, asks nothing and names it', async () => {
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());
    select(result, 'r1');

    const raised = await askingNothing(() => result.current.handleBulkDelete());

    expect(raised).toEqual([]);
    expect(messages('warning')).toEqual(['“Plan” is in the workspace: sign in to delete it.']);
  });

  it('with several workspace documents only, asks nothing and says why', async () => {
    seedRemote('r1', 'Plan');
    seedRemote('r2', 'Spec');
    const { result } = renderHook(() => useDocumentBrowserModel());
    select(result, 'r1', 'r2');

    const raised = await askingNothing(() => result.current.handleBulkDelete());

    expect(raised).toEqual([]);
    expect(messages('warning')).toEqual(['The selected documents are in the workspace: sign in to delete them.']);
  });

  it('signed in: counts what was deleted, and leaves what wasn’t selected', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    seedRemote('r2', 'Spec');
    trash.mockImplementation(async (id: string) => {
      if (id === 'r2') throw new Error('refused');
    });
    const { result } = renderHook(() => useDocumentBrowserModel());
    select(result, 'r1', 'r2');

    const asked = await answering(true, () => result.current.handleBulkDelete());

    expect(asked?.title).toBe('Delete 2 documents?');
    expect(messages('success')).toEqual(['1 document moved to Trash']);
    expect(messages('error')).toEqual(['1 document wasn’t deleted: check your connection and try again. It’s still selected.']);
    expect(h.purge).toHaveBeenCalledTimes(1);
    expect([...result.current.selectedIds]).toEqual(['r2']);
  });

  it('signed in: names the cause the failures share, and none when they differ', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    seedRemote('r2', 'Spec');
    seedRemote('r3', 'Notes');
    trash.mockImplementation(async (id: string) => {
      if (id === 'r1' || id === 'r2') throw new RelayError(403, `/docs/${id}`, 'forbidden');
    });
    const { result } = renderHook(() => useDocumentBrowserModel());
    select(result, 'r1', 'r2', 'r3');

    await answering(true, () => result.current.handleBulkDelete());
    expect(messages('error')).toEqual([
      '2 documents weren’t deleted: the workspace refused, and you may not have permission. They’re still selected.',
    ]);

    useNotificationStore.getState().dismissAll();
    trash.mockImplementation(async (id: string) => {
      if (id === 'r1') throw new RelayError(403, '/docs/r1', 'forbidden');
      if (id === 'r2') throw new Error('Network error');
    });
    await answering(true, () => result.current.handleBulkDelete());
    expect(messages('error')).toEqual(['2 documents weren’t deleted. They’re still selected.']);
  });

  it('signed in: one deleted elsewhere already is reported apart, not as a failure, and not kept selected', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    seedRemote('r2', 'Spec');
    trash.mockImplementation(async (id: string) => {
      if (id === 'r2') throw new RelayError(410, '/docs/r2', 'gone');
    });
    const { result } = renderHook(() => useDocumentBrowserModel());
    select(result, 'r1', 'r2');

    await answering(true, () => result.current.handleBulkDelete());

    expect(messages('success')).toEqual(['1 document moved to Trash']);
    expect(messages('info')).toEqual(['1 document had already been deleted from the workspace.']);
    expect(messages('error')).toEqual([]);
    expect([...result.current.selectedIds]).toEqual([]);
    expect(refreshList).toHaveBeenCalled();
  });

  it('signed in, all deleted: the selection is cleared', async () => {
    signIn();
    seedRemote('r1', 'Plan');
    const { result } = renderHook(() => useDocumentBrowserModel());
    select(result, 'r1');

    await answering(true, () => result.current.handleBulkDelete());

    expect([...result.current.selectedIds]).toEqual([]);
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
