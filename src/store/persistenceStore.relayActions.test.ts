/**
 * Coverage for the relay-aware persistence actions added for JP-13 and
 * JP-14.
 *
 * - `createRelayDocumentAs(name)` (JP-13): mirrors `transferToRelay` but
 *   awaits the relay push so the UI can show success/failure inline.
 * - `renameDocumentById(docId, newName)` (JP-14): rename any doc (active
 *   or not, local or relay).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { usePersistenceStore, saveDocumentToStorage, loadDocumentFromStorage, UNTITLED_DOCUMENT_NAME } from './persistenceStore';
import { useRelayDocumentStore } from './relayDocumentStore';
import type { DocumentProvider } from './relayDocumentStore';
import { useConnectionStore } from './connectionStore';
import { useUserStore } from './userStore';
import { useRichTextPagesStore } from './richTextPagesStore';
import { RelayError } from '../api/relayClient';
import type { DiagramDocument } from '../types/Document';
import { getActiveDocumentRecord, useDocumentRegistry } from './documentRegistry';
import { shareBlock } from '../services/shareActions';

type ListDocsFn = () => Promise<unknown[]>;
type GetDocFn = (docId: string) => Promise<DiagramDocument>;
type SaveDocFn = (doc: DiagramDocument, expectedVersion?: number) => Promise<{ newVersion?: number } | void>;
type DeleteDocFn = (docId: string) => Promise<void>;

interface ProviderRecorder {
  listDocuments: ReturnType<typeof vi.fn<ListDocsFn>>;
  getDocument: ReturnType<typeof vi.fn<GetDocFn>>;
  saveDocument: ReturnType<typeof vi.fn<SaveDocFn>>;
  deleteDocument: ReturnType<typeof vi.fn<DeleteDocFn>>;
}

function installProvider(saveImpl?: SaveDocFn): ProviderRecorder {
  const provider: ProviderRecorder = {
    listDocuments: vi.fn<ListDocsFn>(async () => []),
    getDocument: vi.fn<GetDocFn>(async () => {
      throw new Error('not used');
    }),
    saveDocument: vi.fn<SaveDocFn>(
      saveImpl ?? (async () => ({ newVersion: 1 })),
    ),
    deleteDocument: vi.fn<DeleteDocFn>(async () => {}),
  };
  // Cast at the boundary; the mocks satisfy DocumentProvider structurally.
  useRelayDocumentStore.getState().setProvider(provider as unknown as DocumentProvider);
  useRelayDocumentStore.setState({ authenticated: true });
  useConnectionStore.setState({
    status: 'authenticated',
    host: { address: 'localhost:9876', url: 'http://localhost:9876' },
    token: 'test-token',
    tokenExpiresAt: null,
  });
  useUserStore.setState({
    currentUser: { id: 'user-1', username: 'test-user', displayName: 'Test User', role: 'admin' },
  });
  return provider;
}

function resetWorld(): void {
  localStorage.clear();
  useRelayDocumentStore.getState().setProvider(null);
  useRelayDocumentStore.setState({ authenticated: false, relayDocuments: {}, documentCache: {} });
  useConnectionStore.getState().reset();
  useUserStore.setState({ currentUser: null });
  usePersistenceStore.getState().reset();
  usePersistenceStore.getState().newDocument('Fresh');
}

describe('createRelayDocumentAs (JP-13)', () => {
  beforeEach(() => resetWorld());

  it('saves locally, marks isRelayDocument, and awaits the relay push', async () => {
    const provider = installProvider();

    const result = await usePersistenceStore.getState().createRelayDocumentAs('JP-13 happy');

    expect(result.ok).toBe(true);
    if (!result.ok) return; // narrow
    expect(provider.saveDocument).toHaveBeenCalledTimes(1);

    const savedArg = provider.saveDocument.mock.calls[0]?.[0] as DiagramDocument;
    expect(savedArg.isRelayDocument).toBe(true);
    expect(savedArg.ownerId).toBe('user-1');
    expect(savedArg.ownerName).toBe('Test User');

    const meta = usePersistenceStore.getState().documents[result.docId];
    expect(meta?.isRelayDocument).toBe(true);
  });

  it('returns ok:false with the relay error when saveToHost rejects', async () => {
    installProvider(async () => {
      throw new RelayError(503, '/api/docs/x', 'Relay unavailable');
    });

    const result = await usePersistenceStore.getState().createRelayDocumentAs('JP-13 sad');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('Relay unavailable');

    // DSK-195: the copy stays, honestly, as a LOCAL document. It used to keep
    // a relay flag for a record the relay never received.
    const openId = usePersistenceStore.getState().currentDocumentId;
    expect(openId).toBeTruthy();
    expect(usePersistenceStore.getState().documents[openId!]?.isRelayDocument).toBeFalsy();
    expect(useDocumentRegistry.getState().activeDocumentId).toBe(openId);
  });

  it('an open document that the workspace no longer lists is the active one again as a local document', async () => {
    installProvider();
    const result = await usePersistenceStore.getState().createRelayDocumentAs('Kept');
    const { docId } = result as { docId: string };
    useDocumentRegistry.getState().removeDocument(docId);
    expect(useDocumentRegistry.getState().activeDocumentId).toBeNull();

    usePersistenceStore.getState().demoteCurrentDocumentToLocal();
    expect(useDocumentRegistry.getState().activeDocumentId).toBe(docId);
    expect(useDocumentRegistry.getState().getRecord(docId)?.type).toBe('local');
    expect(loadDocumentFromStorage(docId)?.isRelayDocument).toBe(false);
  });

  it('returns ok:false without pushing when not authenticated', async () => {
    // No provider, no auth — local-only mode.
    const provider: ProviderRecorder = {
      listDocuments: vi.fn<ListDocsFn>(),
      getDocument: vi.fn<GetDocFn>(),
      saveDocument: vi.fn<SaveDocFn>(),
      deleteDocument: vi.fn<DeleteDocFn>(),
    };
    useRelayDocumentStore.getState().setProvider(provider as unknown as DocumentProvider);
    useRelayDocumentStore.setState({ authenticated: false });

    const docsBefore = Object.keys(usePersistenceStore.getState().documents).length;
    const result = await usePersistenceStore.getState().createRelayDocumentAs('offline');

    expect(result.ok).toBe(false);
    expect(provider.saveDocument).not.toHaveBeenCalled();
    // DSK-195: nothing is created. It used to save a local copy flagged as a
    // relay document before it noticed there was no connection.
    expect(Object.keys(usePersistenceStore.getState().documents)).toHaveLength(docsBefore);
    expect(usePersistenceStore.getState().currentDocumentName).toBe('Fresh');
  });
});

describe('an account id is never recorded as a name', () => {
  beforeEach(() => resetWorld());

  // Signed in without a display name, a user's displayName is their account id
  // (the relay reports the id as the username). Recorded as ownerName or
  // lastModifiedByName it showed as a name everywhere; none is recorded instead.
  function signInWithoutAName(): void {
    useUserStore.setState({
      currentUser: { id: 'user-1', username: 'user-1', displayName: 'user-1', role: 'member' },
    });
  }

  it('when a document is created in the workspace', async () => {
    const provider = installProvider();
    signInWithoutAName();

    const result = await usePersistenceStore.getState().createRelayDocumentAs('Unnamed author');

    expect(result.ok).toBe(true);
    const savedArg = provider.saveDocument.mock.calls[0]?.[0] as DiagramDocument;
    expect(savedArg.ownerId).toBe('user-1');
    expect(savedArg.lastModifiedBy).toBe('user-1');
    expect(savedArg.ownerName).toBeUndefined();
    expect(savedArg.lastModifiedByName).toBeUndefined();
  });

  it('when a local document moves to the workspace', () => {
    usePersistenceStore.getState().saveDocument();
    const docId = usePersistenceStore.getState().currentDocumentId!;
    installProvider();
    signInWithoutAName();

    expect(usePersistenceStore.getState().transferToRelay(docId)).toBe(true);

    const moved = loadDocumentFromStorage(docId)!;
    expect(moved.ownerId).toBe('user-1');
    expect(moved.ownerName).toBeUndefined();
    expect(moved.lastModifiedByName).toBeUndefined();
  });
});

describe('newWorkspaceDocument (DSK-195)', () => {
  beforeEach(() => resetWorld());

  it('creates an empty, untitled document in the workspace and opens it', async () => {
    const provider = installProvider();
    // Content of the document open before New must not travel into the new one.
    useRichTextPagesStore.getState().createPage('Page of the previous document');

    const result = await usePersistenceStore.getState().newWorkspaceDocument();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(provider.saveDocument).toHaveBeenCalledTimes(1);
    const savedArg = provider.saveDocument.mock.calls[0]?.[0] as DiagramDocument;
    expect(savedArg.name).toBe(UNTITLED_DOCUMENT_NAME);
    expect(savedArg.isRelayDocument).toBe(true);
    expect(JSON.stringify(savedArg.richTextPages ?? {})).not.toContain('Page of the previous document');
    expect(usePersistenceStore.getState().currentDocumentId).toBe(result.docId);
  });

  it('creates the document over REST after New takes the live socket down', async () => {
    // New leaves the previous document's session first (DSK-192), which tears
    // down the WebSocket. The REST session (a valid token) is what creation
    // needs; gating on the socket refused every workspace New in the browser.
    const provider = installProvider();
    // What leaving the session leaves behind: the socket down, the host flag
    // cleared (setHostConnected(false)), the token and REST provider intact.
    useConnectionStore.setState({ status: 'disconnected' });
    useRelayDocumentStore.setState({ authenticated: false });

    const result = await usePersistenceStore.getState().newWorkspaceDocument();

    expect(result.ok).toBe(true);
    expect(provider.saveDocument).toHaveBeenCalledTimes(1);
  });

  // DSK-308: creating it swaps its local entry for the workspace one, and
  // dropping the local entry cleared the active document. Nothing set it
  // again, so everything that asks which document is open saw none: Share
  // said "Open a document to share it." and Version history left Tools.
  it('is the open document as far as sharing and the commands can tell', async () => {
    const provider = installProvider();
    // The workspace lists what it was given, as the relay does.
    provider.listDocuments.mockImplementation(async () => {
      const calls = provider.saveDocument.mock.calls;
      const saved = calls[calls.length - 1]?.[0];
      return saved ? [{ ...saved, pageCount: 1, isRelayDocument: true }] : [];
    });

    const result = await usePersistenceStore.getState().newWorkspaceDocument();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(useDocumentRegistry.getState().activeDocumentId).toBe(result.docId);
    expect(getActiveDocumentRecord()?.type).toBe('remote');
    expect(shareBlock()).toBeNull();
  });

  it('leaves a fresh local document, and creates nothing, without a connection', async () => {
    const docsBefore = Object.keys(usePersistenceStore.getState().documents).length;

    const result = await usePersistenceStore.getState().newWorkspaceDocument();

    expect(result.ok).toBe(false);
    expect(usePersistenceStore.getState().currentDocumentId).toBeNull();
    expect(usePersistenceStore.getState().currentDocumentName).toBe(UNTITLED_DOCUMENT_NAME);
    expect(Object.keys(usePersistenceStore.getState().documents)).toHaveLength(docsBefore);
  });

  it('keeps the new document as a local one when the relay refuses it', async () => {
    installProvider(async () => {
      throw new Error('Relay unreachable');
    });

    const result = await usePersistenceStore.getState().newWorkspaceDocument();

    expect(result.ok).toBe(false);
    const openId = usePersistenceStore.getState().currentDocumentId;
    expect(openId).toBeTruthy();
    expect(usePersistenceStore.getState().documents[openId!]?.isRelayDocument).toBeFalsy();
  });
});

describe('renameDocumentById (JP-14)', () => {
  beforeEach(() => resetWorld());

  it('delegates to renameDocument when docId is the active doc', async () => {
    usePersistenceStore.getState().saveDocument();
    const id = usePersistenceStore.getState().currentDocumentId!;
    const result = await usePersistenceStore.getState().renameDocumentById(id, 'Renamed Active');

    expect(result.ok).toBe(true);
    expect(usePersistenceStore.getState().currentDocumentName).toBe('Renamed Active');
    expect(usePersistenceStore.getState().documents[id]?.name).toBe('Renamed Active');
  });

  it('renames a non-active local doc without touching the relay', async () => {
    // Create two docs; the second becomes active, the first becomes the
    // rename target.
    usePersistenceStore.getState().saveDocument();
    const firstId = usePersistenceStore.getState().currentDocumentId!;
    usePersistenceStore.getState().newDocument('Second');
    usePersistenceStore.getState().saveDocument();

    // Auth + provider installed, but the target doc is NOT marked
    // isRelayDocument, so the relay path must be skipped.
    const provider = installProvider();

    const result = await usePersistenceStore.getState().renameDocumentById(firstId, 'Renamed Inactive');

    expect(result.ok).toBe(true);
    expect(usePersistenceStore.getState().documents[firstId]?.name).toBe('Renamed Inactive');
    expect(provider.saveDocument).not.toHaveBeenCalled();
  });

  it('returns not-found when the doc id does not exist', async () => {
    installProvider();
    const result = await usePersistenceStore.getState().renameDocumentById('ghost-id', 'whatever');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not-found');
  });
});

describe('the name and tags of a workspace document that is not open (DSK-316)', () => {
  const persistence = () => usePersistenceStore.getState();
  const listed = () => useDocumentRegistry.getState().getRecord('plan')!;
  const copy = () => loadDocumentFromStorage('plan');
  const stored = { id: 'plan', name: 'Plan', tags: ['old'], modifiedAt: 5, serverVersion: 3, isRelayDocument: true };
  let setDocumentDetails: ReturnType<typeof vi.fn<(id: string, details: object) => Promise<void>>>;
  let provider: ProviderRecorder;

  function arrange({ onThisDevice }: { onThisDevice: boolean }) {
    resetWorld();
    provider = installProvider();
    setDocumentDetails = vi.fn(async () => {});
    Object.assign(provider, { setDocumentDetails });
    // Another document is open, a personal one, so there's no live connection.
    useConnectionStore.setState({ status: 'disconnected' });
    const listing = { ...stored, pageCount: 1, createdAt: 1 };
    useDocumentRegistry.getState().registerRemote(listing, 'localhost:9876', 'editor', 'synced');
    const body = { ...stored, version: 1, createdAt: 1, pages: {}, pageOrder: [], activePageId: '' };
    if (onThisDevice) saveDocumentToStorage(body as unknown as DiagramDocument);
  }

  it.each([true, false])('go to the workspace on their own, with a copy on this device: %s', async (onThisDevice) => {
    arrange({ onThisDevice });
    expect(await persistence().renameDocumentById('plan', 'Renamed')).toEqual({ ok: true });
    expect(await persistence().setDocumentTags('plan', ['#new', 'New'])).toEqual({ ok: true });
    expect(setDocumentDetails.mock.calls).toEqual([['plan', { name: 'Renamed' }], ['plan', { tags: ['new'] }]]);
    expect(provider.saveDocument).not.toHaveBeenCalled();
    expect(listed()).toMatchObject({ name: 'Renamed', tags: ['new'] });
    if (onThisDevice) {
      // Its date stays: a later one would pass it off as newer than the workspace's.
      expect(copy()).toMatchObject({ ...stored, name: 'Renamed', tags: ['new'] });
      expect(persistence().documents['plan']).toMatchObject({ name: 'Renamed', tags: ['new'] });
    } else {
      expect(copy()).toBeNull();
    }

    await persistence().setDocumentTags('plan', []);
    expect(setDocumentDetails).toHaveBeenLastCalledWith('plan', { tags: [] });
    expect(listed().tags).toEqual([]);
    expect(copy()?.tags).toBeUndefined();
    await persistence().setDocumentTags('plan', []); // as they are: nothing to send
    expect(setDocumentDetails).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['the relay is out of reach', () => new TypeError('Failed to fetch'), 'network-error'],
    ['the document is gone', () => new RelayError(404, '/api', 'Not found', { error: 'Not found' }), 'not-found'],
    ['the relay is too old for this', () => new RelayError(404, '/api', 'Not found'), 'network-error'],
  ])('stay as they were when %s', async (_, refusal, reason) => {
    arrange({ onThisDevice: true });
    setDocumentDetails.mockImplementation(async () => {
      expect(listed()).toMatchObject({ name: 'Renamed' }); // shown meanwhile
      throw refusal();
    });
    expect(await persistence().renameDocumentById('plan', 'Renamed')).toMatchObject({ ok: false, reason });
    expect(listed()).toMatchObject({ name: 'Plan', tags: ['old'] });
    expect(copy()).toMatchObject(stored);
  });

  it.each([
    ['name', () => persistence().renameDocumentById('plan', 'Renamed')],
    ['tags', () => persistence().setDocumentTags('plan', ['mine'])],
  ])('give way to newer ones that arrive before the refusal: %s', async (_, change) => {
    arrange({ onThisDevice: false });
    const newer = { name: 'A colleague’s', tags: ['theirs'] };
    setDocumentDetails.mockImplementation(async () => {
      useDocumentRegistry.getState().updateRecord('plan', newer);
      throw new TypeError('Failed to fetch');
    });
    await change();
    expect(listed()).toMatchObject(newer);
  });

  it('put the tags back when those are refused', async () => {
    arrange({ onThisDevice: false });
    setDocumentDetails.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await persistence().setDocumentTags('plan', ['new'])).toMatchObject({ ok: false });
    expect(listed()).toMatchObject({ name: 'Plan', tags: ['old'] });
  });

  it('stay as they were when signed out', async () => {
    arrange({ onThisDevice: true });
    useConnectionStore.setState({ token: null });
    expect(await persistence().renameDocumentById('plan', 'Renamed')).toMatchObject({ ok: false, reason: 'network-error' });
    expect(await persistence().setDocumentTags('plan', ['new'])).toMatchObject({ ok: false, reason: 'network-error' });
    expect(setDocumentDetails).not.toHaveBeenCalled();
    expect(listed()).toMatchObject({ name: 'Plan', tags: ['old'] });
    expect(copy()).toMatchObject(stored);
  });

  it("go to the workspace also when the list hasn't caught up and has it as personal", async () => {
    arrange({ onThisDevice: true });
    useDocumentRegistry.getState().registerLocal({ ...stored, pageCount: 1, createdAt: 1 });
    await persistence().renameDocumentById('plan', 'Renamed');
    expect(setDocumentDetails).toHaveBeenCalledTimes(1);
  });
});
