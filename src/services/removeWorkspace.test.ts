/**
 * removeCurrentWorkspace (JP-237): the hard purge. Verifies it closes the
 * workspace's open document, tears down the session and deletes the workspace's
 * documents from this device (registry entries, durable offline copies, stored
 * copies, queued saves, local CRDT rooms) and the persisted connection.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  open: null as string | null,
  stored: {} as Record<string, { isRelayDocument: boolean }>,
  documents: {} as Record<string, object>,
  entries: {} as Record<string, { record: { id: string; type: string; workspaceId?: string } }>,
  home: undefined as string | undefined,
}));
const { stopSession, clearRemoteDocuments, clearForWorkspace, purgeLocalDocRoom, clearConnection, getCachedIds, newDocument, discardWorkspace, clearDoc } =
  vi.hoisted(() => ({
    stopSession: vi.fn(),
    clearRemoteDocuments: vi.fn(),
    clearForWorkspace: vi.fn(async () => {}),
    purgeLocalDocRoom: vi.fn(async (_id: string) => {}),
    clearConnection: vi.fn(async () => {}),
    getCachedIds: vi.fn(() => ['doc-1', 'doc-2']),
    newDocument: vi.fn(),
    discardWorkspace: vi.fn(async () => {}),
    clearDoc: vi.fn(),
  }));

// No token on the mocked connection → activeWorkspaceId() resolves to the
// single-tenant fallback 'default' (JP-370).
vi.mock('../store/connectionStore', () => ({
  useConnectionStore: { getState: () => ({ host: { address: 'relay-a:9876' }, token: null }) },
}));
vi.mock('../collaboration/collaborationStore', () => ({
  useCollaborationStore: { getState: () => ({ stopSession }) },
}));
vi.mock('../store/documentRegistry', () => ({
  useDocumentRegistry: { getState: () => ({ clearRemoteDocuments, entries: h.entries }) },
}));
vi.mock('../store/documentWorkspace', () => ({ documentWorkspaceId: () => h.home }));
vi.mock('../storage/RelayDocumentCache', () => ({
  RelayDocumentCache: { getCachedIds, clearForWorkspace },
}));
vi.mock('../store/persistenceStore', () => ({
  openWorkspaceDocumentId: () => h.open,
  loadDocumentFromStorage: (id: string) => h.stored[id] ?? null,
  deleteDocumentFromStorage: (id: string) => delete h.stored[id],
  usePersistenceStore: {
    getState: () => ({ newDocument }),
    setState: (update: (state: { documents: object }) => { documents: Record<string, object> }) => {
      h.documents = update({ documents: h.documents }).documents;
    },
  },
}));
vi.mock('../store/pendingSyncPages', () => ({ usePendingSyncPages: { getState: () => ({ clearDoc }) } }));
vi.mock('../collaboration/SyncStateManager', () => ({ getSyncStateManager: () => ({ discardWorkspace }) }));
vi.mock('../collaboration/ensureCollabSession', () => ({ purgeLocalDocRoom }));
vi.mock('../api/relayConnection', () => ({ clearConnection }));
const forgetKeptFiles = vi.hoisted(() => vi.fn());
vi.mock('../store/storageRoom', () => ({ forgetKeptFiles }));
const forgetRefusedSaves = vi.hoisted(() => vi.fn());
vi.mock('../store/refusedSaves', () => ({ forgetRefusedSaves }));

import { doneMaking, isBeingMade, startMaking } from '../store/beingMade';
import { isWanted, want } from '../store/wantedDocument';
import type { DiagramDocument } from '../types/Document';
import { removeCurrentWorkspace } from './removeWorkspace';

describe('removeCurrentWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.open = null;
    h.stored = {};
    h.documents = {};
    h.entries = {};
    h.home = undefined;
  });

  it('purges the workspace everywhere and forgets the connection', async () => {
    await removeCurrentWorkspace();

    expect(stopSession).toHaveBeenCalledTimes(1);
    // Registry clear is still scoped by relay host.
    expect(clearRemoteDocuments).toHaveBeenCalledWith('relay-a:9876');
    // JP-370: the durable cache is purged by WORKSPACE (here the 'default'
    // single-tenant fallback, since the mocked connection carries no token).
    expect(getCachedIds).toHaveBeenCalledWith('default');
    expect(clearForWorkspace).toHaveBeenCalledWith('default');
    // One CRDT-room purge per cached doc.
    expect(purgeLocalDocRoom).toHaveBeenCalledWith('doc-1');
    expect(purgeLocalDocRoom).toHaveBeenCalledWith('doc-2');
    expect(clearConnection).toHaveBeenCalledTimes(1);
    // A local document stays open.
    expect(newDocument).not.toHaveBeenCalled();
  });

  it('closes its open document first, without saving it (DSK-320)', async () => {
    h.open = 'open';
    await removeCurrentWorkspace();
    expect(newDocument).toHaveBeenCalledWith(undefined, { discardOpen: true });
    expect(newDocument.mock.invocationCallOrder[0]).toBeLessThan(stopSession.mock.invocationCallOrder[0]!);
    expect(purgeLocalDocRoom).toHaveBeenCalledWith('open');
  });

  it('saves and closes another workspace’s open document, and leaves its data alone (DSK-320)', async () => {
    h.open = 'elsewhere';
    h.home = 'ws-b';
    h.stored = { elsewhere: { isRelayDocument: true } };
    await removeCurrentWorkspace();
    expect(newDocument).toHaveBeenCalledWith(undefined, { discardOpen: false });
    expect(Object.keys(h.stored)).toEqual(['elsewhere']);
    expect(purgeLocalDocRoom).not.toHaveBeenCalledWith('elsewhere');
  });

  it('forgets the new documents that it doesn’t have yet, and no other workspace’s', async () => {
    const blank = (id: string) => ({ id, name: 'Untitled Document' }) as DiagramDocument;
    startMaking(blank('new'), 'default', () => true);
    startMaking(blank('elsewhere'), 'ws-b', () => true);
    h.stored = { new: { isRelayDocument: true }, elsewhere: { isRelayDocument: true } };
    await removeCurrentWorkspace();
    expect([isBeingMade('new'), isBeingMade('elsewhere'), Object.keys(h.stored)]).toEqual([false, true, ['elsewhere']]);
    expect(purgeLocalDocRoom).toHaveBeenCalledWith('new');
    doneMaking('elsewhere');
  });

  it('a document that was clicked, and is still being fetched, isn’t waited for any more', async () => {
    const clicked = want('doc-1');
    await removeCurrentWorkspace();
    expect(isWanted(clicked)).toBe(false);
  });

  it('drops its queued saves while its documents can still be told apart (DSK-320)', async () => {
    await removeCurrentWorkspace();
    expect(discardWorkspace).toHaveBeenCalledWith('default');
    expect(discardWorkspace.mock.invocationCallOrder[0]).toBeLessThan(clearRemoteDocuments.mock.invocationCallOrder[0]!);
  });

  it('deletes the copies stored when its documents were opened here, and no others (DSK-320)', async () => {
    h.entries = {
      listed: { record: { id: 'listed', type: 'remote', workspaceId: 'default' } },
      elsewhere: { record: { id: 'elsewhere', type: 'cached', workspaceId: 'ws-b' } },
      mine: { record: { id: 'mine', type: 'local' } },
    };
    // `doc-2` was moved out of the workspace: it's a personal document now.
    const relay = { isRelayDocument: true };
    h.stored = { 'doc-1': relay, 'doc-2': { isRelayDocument: false }, listed: relay, elsewhere: relay, mine: { isRelayDocument: false } };
    h.documents = { 'doc-1': {}, 'doc-2': {}, listed: {}, elsewhere: {}, mine: {} };

    await removeCurrentWorkspace();

    expect(Object.keys(h.stored)).toEqual(['doc-2', 'elsewhere', 'mine']);
    expect(Object.keys(h.documents)).toEqual(['doc-2', 'elsewhere', 'mine']);
    expect(clearDoc.mock.calls.map(([id]) => id)).toEqual(['doc-1', 'doc-2', 'listed']);
    expect(purgeLocalDocRoom.mock.calls.map(([id]) => id)).toEqual(['doc-1', 'doc-2', 'listed']);
    // …and the files left behind by its copies that went to make room (DSK-315).
    expect([...(forgetKeptFiles.mock.calls[0]?.[0] ?? [])]).toEqual(['doc-1', 'doc-2', 'listed']);
    // …and their refused saves, whose copies went with them.
    expect([...(forgetRefusedSaves.mock.calls[0]?.[0] ?? [])]).toEqual(['doc-1', 'doc-2', 'listed']);
  });
});
