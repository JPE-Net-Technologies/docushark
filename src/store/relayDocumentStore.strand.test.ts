/**
 * JP-175 — clients react to a deleted relay document by preserving the user's
 * copy instead of silently dropping it. `strandOrDemoteDeletedDoc` decides:
 *   - any doc with a copy → snapshot into Trash (the editor leaves it if open)
 *   - open doc, no copy   → demote to local (edge-case fallback, keep the work)
 *   - self-initiated      → nothing to preserve
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mutable harness state the mocks read, so each test can vary "what's open".
const h = vi.hoisted(() => ({
  currentDocumentId: null as string | null,
  currentUserId: 'me' as string | undefined,
  demote: vi.fn(),
  newDocument: vi.fn(),
  leaveDocument: vi.fn(),
  /** Trash takes the copy unless a test says it has no room. */
  trashStranded: vi.fn((..._args: unknown[]) => true),
  removeDocument: vi.fn(),
  registerLocal: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  deleteStored: vi.fn(),
  setPersistence: vi.fn(),
  cacheGet: vi.fn(async () => null as unknown),
  cacheRemove: vi.fn(async () => {}),
  hasPendingChanges: vi.fn(() => false),
  discardPending: vi.fn(),
  pendingDocument: vi.fn(() => undefined as unknown),
  /** The copy stored when the document was last saved here. */
  stored: null as unknown,
  flush: vi.fn(),
}));

vi.mock('./autoSaveGuard', async (importOriginal) => ({ ...(await importOriginal<object>()), flushAutoSaveNow: h.flush }));
vi.mock('./persistenceStore', () => ({
  withNotesFromHere: (doc: unknown) => doc,
  loadDocumentFromStorage: () => h.stored,
  deleteDocumentFromStorage: h.deleteStored,
  writeMakingRoom: () => true,
  usePersistenceStore: {
    getState: () => ({
      currentDocumentId: h.currentDocumentId,
      demoteCurrentDocumentToLocal: h.demote,
      newDocument: h.newDocument,
    }),
    setState: h.setPersistence,
  },
}));
vi.mock('./notificationStore', () => ({
  useNotificationStore: { getState: () => ({ warning: h.warning, info: h.info, error: h.error }) },
}));
vi.mock('./trashStore', () => ({
  useTrashStore: { getState: () => ({ trashStranded: h.trashStranded }) },
}));
vi.mock('../store/userStore', () => ({
  useUserStore: { getState: () => ({ currentUser: { id: h.currentUserId, role: 'user' } }) },
}));
vi.mock('../store/connectionStore', () => ({
  useConnectionStore: { getState: () => ({ host: { address: 'relay-1' } }) },
  useIsRelayAuthenticated: () => false,
}));
vi.mock('../collaboration/collaborationStore', () => ({
  isCollabContentDoc: () => false,
  useCollaborationStore: { getState: () => ({ leaveDocument: h.leaveDocument }) },
}));
vi.mock('./documentRegistry', () => ({
  useDocumentRegistry: {
    getState: () => ({
      getDocumentContent: () => undefined,
      removeDocument: h.removeDocument,
      registerLocal: h.registerLocal,
      registerRemote: vi.fn(),
    }),
  },
}));
vi.mock('../storage/RelayDocumentCache', () => ({
  RelayDocumentCache: { get: h.cacheGet, remove: h.cacheRemove },
}));
vi.mock('../collaboration/SyncStateManager', () => ({
  getSyncStateManager: () => ({
    hasPendingChanges: h.hasPendingChanges,
    discardPending: h.discardPending,
    pendingDocument: h.pendingDocument,
  }),
}));

import { useRelayDocumentStore } from './relayDocumentStore';
import type { DiagramDocument } from '../types/Document';

const DOC_ID = 'doc-1';
const makeDoc = (): DiagramDocument =>
  ({ id: DOC_ID, name: 'My Doc', pages: {}, pageOrder: [] }) as unknown as DiagramDocument;

function seedRelayDoc() {
  useRelayDocumentStore.setState({
    documentCache: { [DOC_ID]: makeDoc() },
    relayDocuments: {
      [DOC_ID]: { id: DOC_ID, name: 'My Doc', createdAt: 0, modifiedAt: 5, pageCount: 1, ownerId: 'owner-1' },
    },
  });
}

describe('a stranded document when Trash has no room (DSK-315)', () => {
  const KEPT = 'docushark-kept-files';
  beforeEach(() => {
    vi.clearAllMocks();
    h.currentDocumentId = null;
    h.currentUserId = 'me';
    h.cacheGet.mockResolvedValue(null);
    h.hasPendingChanges.mockReturnValue(false);
    h.pendingDocument.mockReturnValue(undefined);
    h.stored = null;
    seedRelayDoc();
    h.trashStranded.mockReturnValueOnce(false);
    localStorage.removeItem(KEPT);
  });

  it('stays listed, cached, queued and stored as it is when it isn’t open, and says so', () => {
    localStorage.setItem(KEPT, JSON.stringify({ [DOC_ID]: ['f'.repeat(64)] }));
    h.stored = { ...makeDoc(), isRelayDocument: true, modifiedAt: 5 };
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    expect(h.trashStranded).toHaveBeenCalledTimes(1);
    expect(h.removeDocument).not.toHaveBeenCalled();
    expect(h.discardPending).not.toHaveBeenCalled();
    expect(h.cacheRemove).not.toHaveBeenCalled();
    expect(h.deleteStored).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(KEPT)!)[DOC_ID]).toBeDefined();
    expect(h.info).not.toHaveBeenCalled();
    expect(h.error).toHaveBeenCalledWith(expect.stringContaining('no room'), expect.anything());
  });

  it('becomes a personal document when it is open, keeping what’s on screen', () => {
    h.currentDocumentId = DOC_ID;
    h.stored = { ...makeDoc(), isRelayDocument: true, modifiedAt: 5 };
    h.demote.mockImplementationOnce(() => {
      h.stored = { ...(h.stored as object), isRelayDocument: false };
    });
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    expect(h.demote).toHaveBeenCalledTimes(1);
    expect(h.discardPending).toHaveBeenCalledWith(DOC_ID);
    expect(h.newDocument).not.toHaveBeenCalled();
    expect(h.warning).toHaveBeenCalledWith(expect.stringContaining('personal document'));
    expect(h.error).not.toHaveBeenCalled();
  });

  it('leaves another document alone that’s open by the time the offline cache has been read', async () => {
    h.currentDocumentId = DOC_ID;
    useRelayDocumentStore.setState({ documentCache: {} });
    h.cacheGet.mockResolvedValue(makeDoc());
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    h.currentDocumentId = 'another';
    await new Promise((r) => setTimeout(r, 0));
    expect([h.trashStranded.mock.calls.length, h.demote.mock.calls.length, h.removeDocument.mock.calls.length]).toEqual([1, 0, 0]);
    expect(h.error).toHaveBeenCalledWith(expect.stringContaining('no room'), expect.anything());
  });

  it('claims no personal copy when the open document couldn’t be made one', () => {
    h.currentDocumentId = DOC_ID;
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    expect(h.demote).toHaveBeenCalledTimes(1);
    expect(h.warning).not.toHaveBeenCalled();
    expect(h.discardPending).not.toHaveBeenCalled();
    expect(h.error).toHaveBeenCalledWith(expect.stringContaining('no room'), expect.anything());
  });
});

describe('the stored copy of a stranded document (DSK-315)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.currentDocumentId = null;
    h.currentUserId = 'me';
    h.cacheGet.mockResolvedValue(null);
    h.hasPendingChanges.mockReturnValue(false);
    h.pendingDocument.mockReturnValue(undefined);
    h.stored = null;
    seedRelayDoc();
  });

  it('takes its refused save with it: Trash holds that work now', () => {
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ [DOC_ID]: 5, other: 1 }));
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    expect(JSON.parse(localStorage.getItem('docushark-refused-saves')!)).toEqual({ other: 1 });
    localStorage.removeItem('docushark-refused-saves');
  });

  it('is what Trash takes when it holds a refused save, even with a newer copy in memory', () => {
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ [DOC_ID]: 1 }));
    h.stored = { ...makeDoc(), name: 'Refused work', isRelayDocument: true, modifiedAt: 1 };
    useRelayDocumentStore.setState({ documentCache: { [DOC_ID]: { ...makeDoc(), name: 'Workspace version', modifiedAt: 9 } } });
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    expect((h.trashStranded.mock.calls[0]![0] as DiagramDocument).name).toBe('Refused work');
    // Trash took that very copy, so it goes, and its mark with it.
    expect(h.deleteStored).toHaveBeenCalledWith(DOC_ID);
    expect(localStorage.getItem('docushark-refused-saves')).toBeNull();
  });

  it('is what Trash takes when it holds a refused save, with saves still queued', async () => {
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ [DOC_ID]: 1 }));
    h.hasPendingChanges.mockReturnValue(true);
    h.stored = { ...makeDoc(), name: 'Refused work', isRelayDocument: true, modifiedAt: 1 };
    h.cacheGet.mockResolvedValue({ ...makeDoc(), name: 'Offline copy', modifiedAt: 9 });
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    await vi.waitFor(() => expect(h.trashStranded).toHaveBeenCalledTimes(1));
    expect((h.trashStranded.mock.calls[0]![0] as DiagramDocument).name).toBe('Refused work');
    localStorage.removeItem('docushark-refused-saves');
  });

  it('stays, with its mark, when it holds a refused save and Trash has no room', () => {
    localStorage.setItem('docushark-refused-saves', JSON.stringify({ [DOC_ID]: 1 }));
    h.stored = { ...makeDoc(), name: 'Refused work', isRelayDocument: true, modifiedAt: 1 };
    h.trashStranded.mockReturnValueOnce(false);
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    expect(h.deleteStored).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('docushark-refused-saves')!)).toEqual({ [DOC_ID]: 1 });
    localStorage.removeItem('docushark-refused-saves');
  });

  it('goes once Trash holds it: nothing lists it any more', () => {
    h.stored = { ...makeDoc(), isRelayDocument: true, modifiedAt: 5 };
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    expect(h.deleteStored).toHaveBeenCalledWith(DOC_ID);
    expect(h.trashStranded.mock.invocationCallOrder[0]).toBeLessThan(h.deleteStored.mock.invocationCallOrder[0]!);
  });

  it('stays when it is newer than what Trash got', async () => {
    h.hasPendingChanges.mockReturnValue(true);
    h.stored = { ...makeDoc(), isRelayDocument: true, modifiedAt: 9 };
    h.cacheGet.mockResolvedValue({ ...makeDoc(), name: 'Offline copy', modifiedAt: 3 });
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    await vi.waitFor(() => expect(h.trashStranded).toHaveBeenCalledTimes(1));
    expect((h.trashStranded.mock.calls[0]![0] as DiagramDocument).name).toBe('Offline copy');
    expect(h.deleteStored).not.toHaveBeenCalled();
  });

  it('stays, open and listed, when it is a personal document that we took back from the workspace', () => {
    h.currentDocumentId = DOC_ID;
    h.stored = { ...makeDoc(), isRelayDocument: false, modifiedAt: 1 };
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'me');
    expect(h.registerLocal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: DOC_ID }));
    expect([h.removeDocument, h.newDocument, h.deleteStored, h.trashStranded].map((each) => each.mock.calls)).toEqual([[], [], [], []]);
    h.currentDocumentId = null;
  });

  it('stays when it is a personal document with the same id', () => {
    h.stored = { ...makeDoc(), isRelayDocument: false, modifiedAt: 1 };
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    expect(h.trashStranded).toHaveBeenCalledTimes(1);
    expect(h.deleteStored).not.toHaveBeenCalled();
  });
});

describe('strandOrDemoteDeletedDoc (JP-175)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.currentDocumentId = null;
    h.currentUserId = 'me';
    h.cacheGet.mockResolvedValue(null);
    h.hasPendingChanges.mockReturnValue(false);
    h.pendingDocument.mockReturnValue(undefined);
    h.stored = null;
    seedRelayDoc();
  });

  it('keeps the copy stored here when it has newer work, which may not have synced (DSK-320)', () => {
    const trashedName = () => (h.trashStranded.mock.lastCall![0] as DiagramDocument).name;
    useRelayDocumentStore.setState({ documentCache: { [DOC_ID]: { ...makeDoc(), modifiedAt: 5 } } });
    h.stored = { ...makeDoc(), name: 'With my work', isRelayDocument: true, modifiedAt: 9 };
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    expect(trashedName()).toBe('With my work');

    // An older one, and a personal document with the same id, are not it.
    for (const other of [{ isRelayDocument: true, modifiedAt: 3 }, { isRelayDocument: false, modifiedAt: 9 }]) {
      useRelayDocumentStore.setState({ documentCache: { [DOC_ID]: { ...makeDoc(), modifiedAt: 5 } } });
      h.stored = { ...makeDoc(), name: 'Not this', ...other };
      useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
      expect(trashedName()).toBe('My Doc');
    }
  });

  it('saves an open document first, while it has its session, unless we deleted it (DSK-320)', () => {
    h.currentDocumentId = DOC_ID;
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    expect(h.flush.mock.invocationCallOrder[0]).toBeLessThan(h.leaveDocument.mock.invocationCallOrder[0]!);
    h.flush.mockClear();
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'me');
    expect(h.flush).not.toHaveBeenCalled();
  });

  it('strands a non-open doc into Trash and clears relay state', () => {
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');

    expect(h.trashStranded).toHaveBeenCalledTimes(1);
    const [doc, origin] = h.trashStranded.mock.calls[0]!;
    expect((doc as DiagramDocument).id).toBe(DOC_ID);
    expect(origin).toEqual({ relayId: 'relay-1', ownerId: 'owner-1', lastSyncedAt: 5 });

    expect(h.removeDocument).toHaveBeenCalledWith(DOC_ID);
    expect(h.demote).not.toHaveBeenCalled();
    expect(useRelayDocumentStore.getState().relayDocuments[DOC_ID]).toBeUndefined();
    expect(useRelayDocumentStore.getState().documentCache[DOC_ID]).toBeUndefined();
  });

  it('strands the OPEN doc to Trash and resets the editor (no demote)', () => {
    h.currentDocumentId = DOC_ID;

    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');

    expect(h.trashStranded).toHaveBeenCalledTimes(1);
    expect(h.info).toHaveBeenCalledTimes(1); // "moved to Trash"
    expect(h.leaveDocument).toHaveBeenCalledTimes(1); // stop relay sync
    expect(h.newDocument).toHaveBeenCalledTimes(1); // editor leaves the trashed doc
    // ...without saving it, which would write it back as a local one (DSK-292).
    expect(h.newDocument).toHaveBeenCalledWith(undefined, { discardOpen: true });
    expect(h.demote).not.toHaveBeenCalled();
    expect(h.warning).not.toHaveBeenCalled();
    expect(h.removeDocument).toHaveBeenCalledWith(DOC_ID);
    expect(useRelayDocumentStore.getState().relayDocuments[DOC_ID]).toBeUndefined();
  });

  it('demotes an OPEN doc to local ONLY as a fallback when no copy can be preserved', async () => {
    h.currentDocumentId = DOC_ID;
    // No in-memory copy (registry returns undefined) and no cached copy.
    useRelayDocumentStore.setState({ documentCache: {} });
    h.cacheGet.mockResolvedValue(null);

    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    await new Promise((r) => setTimeout(r, 0)); // let the async cache lookup settle

    expect(h.trashStranded).not.toHaveBeenCalled();
    expect(h.demote).toHaveBeenCalledTimes(1);
    expect(h.warning).toHaveBeenCalledTimes(1); // "now a local document"
    expect(h.newDocument).not.toHaveBeenCalled(); // keep the user on their work
  });

  it.each([
    ['there’s a copy in the offline cache', { id: DOC_ID, name: 'Doc', modifiedAt: 1 }, 1],
    ['there’s none', null, 0],
  ])('leaves another document alone that’s open by the time the cache has been read: %s', async (_, cached, trashed) => {
    h.currentDocumentId = DOC_ID;
    useRelayDocumentStore.setState({ documentCache: {} });
    h.cacheGet.mockResolvedValue(cached);
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    h.currentDocumentId = 'another';
    await new Promise((r) => setTimeout(r, 0));
    expect([h.trashStranded.mock.calls.length, h.demote.mock.calls.length, h.newDocument.mock.calls.length]).toEqual([trashed, 0, 0]);
    expect(h.removeDocument).toHaveBeenCalledWith(DOC_ID);
  });

  describe('files a stored copy left behind when it went to make room (DSK-315)', () => {
    const KEPT = 'docushark-kept-files';
    const keepFiles = () => localStorage.setItem(KEPT, JSON.stringify({ [DOC_ID]: ['f'.repeat(64)], other: ['e'.repeat(64)] }));
    const forgotten = () => JSON.parse(localStorage.getItem(KEPT)!) as Record<string, string[]>;

    it('are forgotten once the document is in Trash, after the copy there counts its own', () => {
      keepFiles();
      h.trashStranded.mockImplementationOnce(() => {
        expect(forgotten()[DOC_ID]).toBeDefined();
        return true;
      });
      useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
      expect(h.trashStranded).toHaveBeenCalledTimes(1);
      expect(forgotten()).toEqual({ other: ['e'.repeat(64)] });
    });

    it('are forgotten when we deleted it ourselves', () => {
      keepFiles();
      useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'me');
      expect(forgotten()).toEqual({ other: ['e'.repeat(64)] });
    });

    it('are forgotten when nothing could be kept, or the open document became local', async () => {
      for (const open of [null, DOC_ID]) {
        keepFiles();
        h.currentDocumentId = open;
        h.trashStranded.mockClear();
        seedRelayDoc();
        // No copy anywhere: not in memory, not stored, not in the offline cache.
        useRelayDocumentStore.setState({ documentCache: {} });
        useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
        await new Promise((r) => setTimeout(r, 0));
        expect(h.trashStranded).not.toHaveBeenCalled();
        expect(forgotten()).toEqual({ other: ['e'.repeat(64)] });
      }
    });
  });

  it('preserves nothing when WE initiated the deletion', () => {
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'me');

    expect(h.trashStranded).not.toHaveBeenCalled();
    expect(h.demote).not.toHaveBeenCalled();
    expect(h.removeDocument).toHaveBeenCalledWith(DOC_ID);
  });

  it('leaves our own deleted OPEN doc without saving it (DSK-292)', () => {
    h.currentDocumentId = DOC_ID;
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'me');

    expect(h.trashStranded).not.toHaveBeenCalled();
    expect(h.newDocument).toHaveBeenCalledWith(undefined, { discardOpen: true });
  });

  it('routes a Deleted DocEvent through the strand path', () => {
    useRelayDocumentStore.getState().handleDocumentEvent({
      eventType: 'deleted',
      docId: DOC_ID,
      userId: 'someone-else',
    });
    expect(h.trashStranded).toHaveBeenCalledTimes(1);
  });
});

/**
 * DSK-282: a document deleted elsewhere while it had queued saves (made offline,
 * or while signed out). Those saves can only be refused from now on, and every
 * reconnect replayed them, for ever. The work they carry is newest in the
 * offline cache: an offline edit is cached in full before its save is queued,
 * and the in-memory copy can predate it. So that copy goes to Trash, and only
 * then are the saves dropped.
 */
describe('a deleted document with queued saves (DSK-282)', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    vi.clearAllMocks();
    h.currentDocumentId = null;
    h.currentUserId = 'me';
    h.cacheGet.mockResolvedValue(null);
    h.hasPendingChanges.mockReturnValue(true);
    h.pendingDocument.mockReturnValue(undefined);
    seedRelayDoc(); // the in-memory copy: the relay's, from before the edits
  });

  it('keeps the offline copy, which holds the queued edits, then drops the saves', async () => {
    const offline = { ...makeDoc(), name: 'My Doc, edited offline' };
    h.cacheGet.mockResolvedValue(offline);

    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    await tick();

    expect(h.trashStranded).toHaveBeenCalledTimes(1);
    expect(h.trashStranded.mock.calls[0]![0]).toBe(offline);
    expect(h.discardPending).toHaveBeenCalledWith(DOC_ID);
    // Kept first, dropped after.
    expect(h.trashStranded.mock.invocationCallOrder[0]!).toBeLessThan(
      h.discardPending.mock.invocationCallOrder[0]!,
    );
    expect(h.removeDocument).toHaveBeenCalledWith(DOC_ID);
  });

  it('keeps the queued body when it is the only copy left', async () => {
    useRelayDocumentStore.setState({ documentCache: {} });
    const queued = { ...makeDoc(), name: 'My Doc, as queued' };
    h.pendingDocument.mockReturnValue(queued);

    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    await tick();

    expect(h.trashStranded).toHaveBeenCalledTimes(1);
    expect(h.trashStranded.mock.calls[0]![0]).toBe(queued);
    expect(h.discardPending).toHaveBeenCalledWith(DOC_ID);
  });

  it('without an offline copy, keeps the newer of the in-memory copy and the queued body', async () => {
    // The queued body withholds the text of pages created offline, so it wins
    // only when it is newer.
    const older = { ...makeDoc(), name: 'in memory', modifiedAt: 100 };
    const newer = { ...makeDoc(), name: 'as queued', modifiedAt: 200 };

    useRelayDocumentStore.setState({ documentCache: { [DOC_ID]: older } });
    h.pendingDocument.mockReturnValue(newer);
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    await tick();
    expect(h.trashStranded.mock.calls[0]![0]).toBe(newer);

    vi.clearAllMocks();
    useRelayDocumentStore.setState({ documentCache: { [DOC_ID]: newer } });
    h.pendingDocument.mockReturnValue(older);
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    await tick();
    expect(h.trashStranded.mock.calls[0]![0]).toBe(newer);
  });

  it('drops the saves when the open document is demoted to local, which holds their work', async () => {
    h.currentDocumentId = DOC_ID;
    useRelayDocumentStore.setState({ documentCache: {} });

    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    await tick();

    expect(h.demote).toHaveBeenCalledTimes(1);
    expect(h.discardPending).toHaveBeenCalledWith(DOC_ID);
  });

  it('drops the saves of a document we deleted ourselves', () => {
    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'me');

    expect(h.trashStranded).not.toHaveBeenCalled();
    expect(h.discardPending).toHaveBeenCalledWith(DOC_ID);
  });

  it('keeps the saves when nothing could be kept', async () => {
    // Not open, no copy anywhere, no queued body: there is nothing to put in
    // Trash, so nothing is dropped either.
    useRelayDocumentStore.setState({ documentCache: {} });

    useRelayDocumentStore.getState().strandOrDemoteDeletedDoc(DOC_ID, 'someone-else');
    await tick();

    expect(h.trashStranded).not.toHaveBeenCalled();
    expect(h.discardPending).not.toHaveBeenCalled();
  });
});
