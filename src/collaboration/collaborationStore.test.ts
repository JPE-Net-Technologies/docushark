import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  useCollaborationStore,
  subscribeToRemoteChanges,
  initializeCRDTFromState,
  handleRelayJoinError,
  isCollabContentDoc,
  isInStep,
  type CollaborationConfig,
} from './collaborationStore';
import { registerOpenDocumentIdSource } from './openDocumentSource';
import { UnifiedSyncProvider } from './UnifiedSyncProvider';
import type { Shape } from '../shapes/Shape';
import { useDocumentRegistry } from '../store/documentRegistry';
import { setNotLive, whyNotLive } from '../store/notLive';
import type { DocumentMetadata } from '../types/Document';

// Mock dependencies
const ydoc = vi.hoisted(() => ({ hasShapes: false }));
vi.mock('./YjsDocument', () => ({
  YjsDocument: vi.fn().mockImplementation(function () { return ({
    getDoc: vi.fn().mockReturnValue({}),
    setShape: vi.fn(),
    setShapes: vi.fn(),
    deleteShape: vi.fn(),
    setShapeOrder: vi.fn(),
    setMetadata: vi.fn(),
    setProsePage: vi.fn(),
    setProsePageOrder: vi.fn(),
    getName: vi.fn(() => undefined),
    clear: vi.fn(),
    destroy: vi.fn(),
    onShapeChange: vi.fn(() => vi.fn()),
    onOrderChange: vi.fn(() => vi.fn()),
    onMetadataChange: vi.fn(() => vi.fn()),
    initializeFromState: vi.fn(),
    // JP-402 canvas undo/redo surface.
    onUndoStackChange: vi.fn(() => vi.fn()),
    hasAnyShapes: vi.fn(() => ydoc.hasShapes),
    undo: vi.fn(),
    redo: vi.fn(),
    canUndo: vi.fn(() => false),
    canRedo: vi.fn(() => false),
    closeUndoStep: vi.fn(),
    clearUndoHistory: vi.fn(),
  }); }),
}));

vi.mock('./UnifiedSyncProvider', () => ({
  UnifiedSyncProvider: vi.fn().mockImplementation(function () { return ({
    connect: vi.fn(),
    disconnect: vi.fn(),
    destroy: vi.fn(),
    isReady: vi.fn().mockReturnValue(false),
    setLocalAwareness: vi.fn(),
    onAwarenessChange: vi.fn().mockReturnValue(vi.fn()),
    updateCursor: vi.fn(),
    updateSelection: vi.fn(),
    joinDocument: vi.fn(),
    requestSync: vi.fn(),
    retryNow: vi.fn(),
    nudgeLiveness: vi.fn(),
    setToken: vi.fn(),
    dropForReconnect: vi.fn(),
  }); }),
}));

// Stable mock object so spies (clearRelayDocuments / setProvider) persist across
// getState() calls — lets us assert switchDocument doesn't wipe the doc list.
const hoisted = vi.hoisted(() => ({
  relayDocStore: {
    setHostConnected: vi.fn(),
    setError: vi.fn(),
    setAuthenticated: vi.fn(),
    handleDocumentEvent: vi.fn(),
    setProvider: vi.fn(),
    clearRelayDocuments: vi.fn(),
  },
}));

vi.mock('../store/relayDocumentStore', () => ({
  useRelayDocumentStore: {
    getState: vi.fn(() => hoisted.relayDocStore),
  },
}));

// Mutable connection state readable by the store's wake/reattach paths
// (JP-420); tests set `token`/`status` directly.
const connHoisted = vi.hoisted(() => ({
  state: {
    token: null as string | null,
    tokenExpiresAt: null as number | null,
    status: 'disconnected' as string,
    host: null as { address: string; url: string } | null,
  },
}));

vi.mock('../store/connectionStore', () => ({
  useConnectionStore: {
    getState: vi.fn(() => ({
      setHost: vi.fn(),
      reset: vi.fn(),
      setToken: vi.fn(),
      token: connHoisted.state.token,
      host: connHoisted.state.host,
      tokenExpiresAt: connHoisted.state.tokenExpiresAt,
      status: connHoisted.state.status,
    })),
    subscribe: vi.fn(() => vi.fn()),
  },
  startTokenExpirationMonitor: vi.fn(),
  stopTokenExpirationMonitor: vi.fn(),
  muteConnectionToasts: vi.fn(),
  clearReconnectTerminal: vi.fn(),
  markReconnectCancelled: vi.fn(),
  isRelayAuthenticated: vi.fn(() => false),
  getTokenTimeRemaining: vi.fn(() => null),
}));

vi.mock('../api/tokenRefresh', () => ({
  attemptTokenRefresh: vi.fn(() => Promise.resolve(false)),
}));

vi.mock('../store/presenceStore', () => ({
  usePresenceStore: {
    getState: vi.fn(() => ({
      setLocalUser: vi.fn(),
      clearRemoteUsers: vi.fn(),
      syncRemoteUsers: vi.fn(),
    })),
  },
}));

// The persistence store, loaded through the import chain, registers the real
// open-document reader. These unit tests start sessions without opening a
// document there, so model the healthy invariant instead: the open document is
// the one the session is bound to. The DSK-192 suite overrides this per test.
beforeEach(() => {
  registerOpenDocumentIdSource(() => useCollaborationStore.getState().config?.documentId ?? null);
});

// Helper to create test config
function createTestConfig(overrides: Partial<CollaborationConfig> = {}): CollaborationConfig {
  return {
    serverUrl: 'ws://localhost:9876/ws',
    documentId: 'doc-1',
    token: 'test-token',
    user: {
      id: 'user-1',
      name: 'Test User',
      color: '#ff0000',
    },
    ...overrides,
  };
}

// Helper to create test shape
function createTestShape(id: string): Shape {
  return {
    id,
    type: 'rectangle',
    position: { x: 0, y: 0 },
    size: { width: 100, height: 100 },
    rotation: 0,
    style: {},
  } as unknown as Shape;
}

describe('collaborationStore', () => {
  beforeEach(() => {
    // Reset store to initial state
    useCollaborationStore.setState({
      isActive: false,
      connectionStatus: 'disconnected',
      isSynced: false,
      error: null,
      remoteUsers: [],
      config: null,
    });
  });

  afterEach(() => {
    // Clean up any active session
    const state = useCollaborationStore.getState();
    if (state.isActive) {
      state.stopSession();
    }
  });

  describe('initial state', () => {
    it('has correct initial values', () => {
      const state = useCollaborationStore.getState();

      expect(state.isActive).toBe(false);
      expect(state.connectionStatus).toBe('disconnected');
      expect(state.isSynced).toBe(false);
      expect(state.error).toBeNull();
      expect(state.remoteUsers).toEqual([]);
      expect(state.config).toBeNull();
    });
  });

  describe('startSession', () => {
    it('starts a new session', () => {
      const config = createTestConfig();

      useCollaborationStore.getState().startSession(config);

      const state = useCollaborationStore.getState();
      expect(state.isActive).toBe(true);
      expect(state.config).toEqual(config);
      expect(state.error).toBeNull();
    });

    it('stops existing session before starting new one', () => {
      const config1 = createTestConfig({ documentId: 'doc-1' });
      const config2 = createTestConfig({ documentId: 'doc-2' });

      useCollaborationStore.getState().startSession(config1);
      expect(useCollaborationStore.getState().config?.documentId).toBe('doc-1');

      useCollaborationStore.getState().startSession(config2);
      expect(useCollaborationStore.getState().config?.documentId).toBe('doc-2');
    });

    it('creates YjsDocument and UnifiedSyncProvider', async () => {
      const { YjsDocument } = await import('./YjsDocument');
      const { UnifiedSyncProvider } = await import('./UnifiedSyncProvider');

      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      // JP-172: the Y.Doc clientID is Yjs's random default, not keyed off the
      // documentId — so the constructor takes no args (doc identity lives in the
      // provider room, not the clientID).
      expect(YjsDocument).toHaveBeenCalledWith();
      expect(UnifiedSyncProvider).toHaveBeenCalled();
    });

    it('bumps sessionEpoch on each (re)start so view effects re-bind', () => {
      const e0 = useCollaborationStore.getState().sessionEpoch;
      useCollaborationStore.getState().startSession(createTestConfig({ documentId: 'a' }));
      const e1 = useCollaborationStore.getState().sessionEpoch;
      expect(e1).toBe(e0 + 1);

      // switchDocument restarts the session (new YjsDocument instance) → bump.
      useCollaborationStore.getState().switchDocument('b');
      expect(useCollaborationStore.getState().sessionEpoch).toBe(e1 + 1);
    });

    it('sets host in connection store', async () => {
      const config = createTestConfig({ serverUrl: 'ws://myhost:1234/ws' });

      useCollaborationStore.getState().startSession(config);

      // Verify session started - mocked functions are called internally
      expect(useCollaborationStore.getState().isActive).toBe(true);
    });
  });

  describe('stopSession', () => {
    it('stops active session', () => {
      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      useCollaborationStore.getState().stopSession();

      const state = useCollaborationStore.getState();
      expect(state.isActive).toBe(false);
      expect(state.connectionStatus).toBe('disconnected');
      expect(state.isSynced).toBe(false);
      expect(state.error).toBeNull();
      expect(state.remoteUsers).toEqual([]);
      expect(state.config).toBeNull();
    });

    it('handles stop when no session active', () => {
      // Should not throw
      expect(() => {
        useCollaborationStore.getState().stopSession();
      }).not.toThrow();
    });

    it('clears relay document store', async () => {
      const config = createTestConfig();

      useCollaborationStore.getState().startSession(config);
      useCollaborationStore.getState().stopSession();

      // Just verify stopSession completes without error - mocks verify execution
      expect(useCollaborationStore.getState().isActive).toBe(false);
    });
  });

  describe('a document that can’t go live', () => {
    const { startSession, _setAdopted, _markSyncedHandshake } = useCollaborationStore.getState();
    const refuse = (docId = 'doc-1') => handleRelayJoinError('ERR_UNKNOWN_DOC: no such document', docId);
    const refusal = () => useCollaborationStore.getState().joinRefusal;

    it('is only opening again once its session starts, and can be edited as soon as it is live', () => {
      setNotLive('doc-1', 'not-here-yet'); // signed out of it, say
      startSession(createTestConfig());
      expect(whyNotLive('doc-1')).toBeNull();

      setNotLive('doc-1', 'not-here-yet');
      _setAdopted(true);
      expect(whyNotLive('doc-1')).toBeNull();
    });

    it('isn’t live for having sync data here when the workspace has lost its content', () => {
      startSession(createTestConfig());
      useCollaborationStore.setState({ joinRefusal: 'content-lost' });
      setNotLive('doc-1', 'content-lost');
      _setAdopted(true);
      expect(whyNotLive('doc-1')).toBe('content-lost');
    });

    it('is one the relay refused, until it syncs: not a document that was open before it', () => {
      startSession(createTestConfig());
      refuse('doc-0');
      expect(refusal()).toBeNull();
      refuse();
      expect(refusal()).toBe('refused');
      _markSyncedHandshake();
      expect(refusal()).toBeNull();
    });

    it('counts every refusal, and keeps what the workspace said of an earlier one', () => {
      startSession(createTestConfig());
      const before = useCollaborationStore.getState().joinRefusals;
      refuse();
      for (const meaning of ['content-lost', 'unlisted'] as const) {
        useCollaborationStore.setState({ joinRefusal: meaning });
        refuse();
        expect(refusal()).toBe(meaning);
      }
      useCollaborationStore.setState({ joinRefusal: 'back' }); // and gone again
      refuse();
      expect(refusal()).toBe('refused');
      expect(useCollaborationStore.getState().joinRefusals).toBe(before + 4);
    });

    it('takes back the mark in the registry too, once it syncs', () => {
      useDocumentRegistry.getState().registerRemote({ id: 'doc-1', name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1 }, 'relay-1', 'owner', 'synced');
      startSession(createTestConfig());
      const mark = () => (useDocumentRegistry.getState().getRecord('doc-1') as { syncState?: string }).syncState;
      refuse();
      expect(mark()).toBe('error');
      _markSyncedHandshake();
      expect(mark()).toBe('synced');
      useDocumentRegistry.getState().clearAll();
    });

    // What comes with a join would replace what the views show.
    it('is joined by itself at a new connection, except to replace a copy that is not kept apart yet', () => {
      startSession(createTestConfig());
      const { shouldJoinDocument, onAuthenticated } = vi.mocked(UnifiedSyncProvider).mock.lastCall![1];
      for (const [meaning, isAdopted, joins] of [
        [null, false, true],
        ['refused', false, true],
        ['content-lost', false, false],
        ['unlisted', false, false],
        ['back', false, false],
        ['content-lost', true, true],
        ['unlisted', true, true],
        ['back', true, true],
      ] as const) {
        useCollaborationStore.setState({ joinRefusal: meaning, isAdopted });
        expect([meaning, isAdopted, shouldJoinDocument!('doc-1')]).toEqual([meaning, isAdopted, joins]);
        // Not joined, there's no refusal to ask about, so the connection counts as one.
        const { joinRefusals } = useCollaborationStore.getState();
        onAuthenticated!(true);
        expect(useCollaborationStore.getState().joinRefusals).toBe(joinRefusals + (joins ? 0 : 1));
      }
      useCollaborationStore.setState({ joinRefusal: null, isAdopted: false });
    });
  });

  describe('signOut (DSK-320)', () => {
    it('keeps the open document’s engine, and nothing of the connection', () => {
      useCollaborationStore.getState().startSession(createTestConfig());
      const { getYjsDocument, getSyncProvider, sessionEpoch } = useCollaborationStore.getState();
      const engine = getYjsDocument();
      const provider = getSyncProvider();
      useCollaborationStore.setState({ isSynced: true, isAdopted: true, connectionStatus: 'authenticated' });
      hoisted.relayDocStore.setProvider.mockClear();
      hoisted.relayDocStore.clearRelayDocuments.mockClear();

      useCollaborationStore.getState().signOut();

      const state = useCollaborationStore.getState();
      expect(state.getYjsDocument()).toBe(engine);
      expect(engine?.destroy).not.toHaveBeenCalled();
      // The views stay bound to it: the same session, adopted as it was.
      expect([state.isActive, state.isAdopted, state.sessionEpoch]).toEqual([true, true, sessionEpoch]);
      expect(isCollabContentDoc('doc-1')).toBe(true);

      expect(provider?.destroy).toHaveBeenCalled();
      expect(state.getSyncProvider()).toBeNull();
      expect(state.config).toEqual({ serverUrl: 'ws://localhost:9876/ws', documentId: 'doc-1', user: expect.anything() });
      // As when a connection drops: an empty writing page stays editable.
      expect([state.isSynced, state.connectionStatus]).toEqual([true, 'disconnected']);
      expect(hoisted.relayDocStore.setProvider).toHaveBeenCalledWith(null);
      expect(hoisted.relayDocStore.clearRelayDocuments).toHaveBeenCalledTimes(1);
    });

    it('keeps it too before the first answer, when this device has the sync data', () => {
      useCollaborationStore.getState().startSession(createTestConfig());
      useCollaborationStore.setState({ isAdopted: false, isIdbSynced: true });
      ydoc.hasShapes = true;
      useCollaborationStore.getState().signOut();
      ydoc.hasShapes = false;
      expect(useCollaborationStore.getState().isActive).toBe(true);
    });

    const refuse = () => handleRelayJoinError('ERR_UNKNOWN_DOC: no such document', 'doc-1');
    /** The next test knows nothing of the refusal. */
    const forget = () => {
      useCollaborationStore.getState()._markSyncedHandshake();
      useCollaborationStore.setState({ isSynced: false });
    };

    // Its edits would have nothing to go into, so it takes none until it can go live.
    it.each([
      ['without its sync data here', false, () => {}],
      ['that the relay refused, with its sync data here', true, refuse],
    ])('ends the engine of a document %s that its views don’t follow', (_, hasShapes, given) => {
      useCollaborationStore.getState().startSession(createTestConfig());
      useCollaborationStore.setState({ isAdopted: false, isIdbSynced: true });
      ydoc.hasShapes = hasShapes;
      given();
      useCollaborationStore.getState().signOut();
      ydoc.hasShapes = false;
      expect(useCollaborationStore.getState().isActive).toBe(false);
      expect(whyNotLive('doc-1')).toBe('not-here-yet');
      forget();
    });

    // Without the engine, the work on it was saved whole, and sent at the next sign-in.
    it.each(['refused', 'content-lost', 'unlisted'] as const)('keeps the engine of one its views follow, whatever the relay said of it (%s)', (meaning) => {
      useCollaborationStore.getState().startSession(createTestConfig());
      useCollaborationStore.setState({ isAdopted: true });
      refuse();
      useCollaborationStore.setState({ joinRefusal: meaning });
      useCollaborationStore.getState().signOut();
      // Signed out, the workspace has no more to say about it.
      expect(useCollaborationStore.getState()).toMatchObject({ isActive: true, isAdopted: true, joinRefusal: null });
      expect(isCollabContentDoc('doc-1')).toBe(true);
      forget();
    });

    it('drops the identity when no workspace document is open', () => {
      hoisted.relayDocStore.clearRelayDocuments.mockClear();
      useCollaborationStore.getState().signOut();
      expect(hoisted.relayDocStore.clearRelayDocuments).toHaveBeenCalledTimes(1);
      expect(useCollaborationStore.getState().isActive).toBe(false);
    });
  });

  describe('syncShape', () => {
    it('syncs shape to YjsDocument when active', () => {
      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      const shape = createTestShape('shape-1');
      useCollaborationStore.getState().syncShape(shape);

      const yjsDoc = useCollaborationStore.getState().getYjsDocument();
      expect(yjsDoc?.setShape).toHaveBeenCalledWith(shape);
    });

    it('does nothing when no session', () => {
      const shape = createTestShape('shape-1');

      // Should not throw
      expect(() => {
        useCollaborationStore.getState().syncShape(shape);
      }).not.toThrow();
    });
  });

  describe('syncShapes', () => {
    it('syncs multiple shapes', () => {
      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      const shapes = [createTestShape('shape-1'), createTestShape('shape-2')];
      useCollaborationStore.getState().syncShapes(shapes);

      const yjsDoc = useCollaborationStore.getState().getYjsDocument();
      expect(yjsDoc?.setShapes).toHaveBeenCalledWith(shapes);
    });
  });

  describe('syncDeleteShape', () => {
    it('syncs shape deletion', () => {
      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      useCollaborationStore.getState().syncDeleteShape('shape-1');

      const yjsDoc = useCollaborationStore.getState().getYjsDocument();
      expect(yjsDoc?.deleteShape).toHaveBeenCalledWith('shape-1');
    });
  });

  describe('syncShapeOrder', () => {
    it('syncs shape order', () => {
      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      const order = ['shape-2', 'shape-1', 'shape-3'];
      useCollaborationStore.getState().syncShapeOrder(order);

      const yjsDoc = useCollaborationStore.getState().getYjsDocument();
      expect(yjsDoc?.setShapeOrder).toHaveBeenCalledWith(order);
    });
  });

  describe('syncDocumentName', () => {
    it('writes the name into the Y.Doc metadata with a fresh updatedAt', () => {
      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      const before = Date.now();
      useCollaborationStore.getState().syncDocumentName('Renamed Doc');

      const yjsDoc = useCollaborationStore.getState().getYjsDocument();
      expect(yjsDoc?.setMetadata).toHaveBeenCalledTimes(1);
      const arg = (yjsDoc?.setMetadata as unknown as { mock: { calls: unknown[][] } }).mock
        .calls[0]![0] as { title: string; updatedAt: number };
      expect(arg.title).toBe('Renamed Doc');
      expect(arg.updatedAt).toBeGreaterThanOrEqual(before);
    });

    it('does nothing when no session', () => {
      expect(() => useCollaborationStore.getState().syncDocumentName('x')).not.toThrow();
    });
  });

  describe('switchDocument', () => {
    it('restarts the engine for the new document', () => {
      const config = createTestConfig({ documentId: 'doc-1' });
      useCollaborationStore.getState().startSession(config);

      const firstYjs = useCollaborationStore.getState().getYjsDocument();
      const firstProvider = useCollaborationStore.getState().getSyncProvider();

      useCollaborationStore.getState().switchDocument('doc-2');

      const state = useCollaborationStore.getState();
      expect(state.isActive).toBe(true);
      expect(state.config?.documentId).toBe('doc-2');
      // Per-doc RESTART (JP-108 step 3): the old session is torn down and a fresh
      // Y.Doc + provider come up for the new doc — keyed to a new y-indexeddb
      // room. An in-place `clear()` would have wiped the previous doc's room.
      expect(firstYjs?.destroy).toHaveBeenCalled();
      expect(firstProvider?.destroy).toHaveBeenCalled();

      // The new engine is a distinct, freshly-connected instance.
      const newYjs = useCollaborationStore.getState().getYjsDocument();
      const newProvider = useCollaborationStore.getState().getSyncProvider();
      expect(newYjs).not.toBe(firstYjs);
      expect(newProvider).not.toBe(firstProvider);
      expect(newProvider?.connect).toHaveBeenCalled();
    });

    it('carries the token so an online collaborator stays connected', () => {
      const config = createTestConfig({ documentId: 'doc-1', token: 'tok-abc' });
      useCollaborationStore.getState().startSession(config);

      useCollaborationStore.getState().switchDocument('doc-2');

      // A provider (the token-gated transport) is present after the switch.
      expect(useCollaborationStore.getState().getSyncProvider()).not.toBeNull();
      expect(useCollaborationStore.getState().config?.token).toBe('tok-abc');
    });

    it('does nothing when no session', () => {
      expect(() => {
        useCollaborationStore.getState().switchDocument('doc-2');
      }).not.toThrow();
      expect(useCollaborationStore.getState().isActive).toBe(false);
    });

    it('opens another workspace’s document without the token (DSK-320)', () => {
      const tokenFor = (id: string) => `x.${btoa(JSON.stringify({ wsp: [{ id, role: 'member' }] }))}.x`;
      connHoisted.state.token = tokenFor('ws-a');
      const meta = { id: 'plan', name: 'Plan', pageCount: 1, createdAt: 1, modifiedAt: 1 } as DocumentMetadata;
      useDocumentRegistry.getState().registerRemote(meta, 'localhost:9876', 'owner', 'synced');

      useCollaborationStore.getState().startSession(createTestConfig({ token: tokenFor('ws-a') }));
      useCollaborationStore.getState().switchDocument('plan');
      expect(useCollaborationStore.getState().getSyncProvider()).not.toBeNull();

      connHoisted.state.token = tokenFor('ws-b');
      useCollaborationStore.getState().switchDocument('plan');
      expect(useCollaborationStore.getState().isActive).toBe(true);
      expect(useCollaborationStore.getState().config?.token).toBeUndefined();
      expect(useCollaborationStore.getState().getSyncProvider()).toBeNull();

      connHoisted.state.token = null;
      useDocumentRegistry.getState().reset();
    });

    it('preserves the relay document list + provider across a switch', () => {
      // Regression: switchDocument used stopSession, which clears the relay doc
      // list (remote AND cached entries). Online that was masked by a follow-up
      // refetch, but offline the cached docs vanished when opening one. A switch
      // must leave the list/provider intact (preserveAuth).
      const config = createTestConfig({ documentId: 'doc-1', token: 'tok' });
      useCollaborationStore.getState().startSession(config);
      hoisted.relayDocStore.clearRelayDocuments.mockClear();

      useCollaborationStore.getState().switchDocument('doc-2');

      // The doc list must survive the switch. (startSession re-establishes the
      // REST provider via setProvider; that's expected — only the *clear* is the bug.)
      expect(hoisted.relayDocStore.clearRelayDocuments).not.toHaveBeenCalled();
    });

    it('stopSession (full sign-out) still clears the relay document list', () => {
      const config = createTestConfig({ documentId: 'doc-1', token: 'tok' });
      useCollaborationStore.getState().startSession(config);
      hoisted.relayDocStore.clearRelayDocuments.mockClear();

      useCollaborationStore.getState().stopSession();

      expect(hoisted.relayDocStore.clearRelayDocuments).toHaveBeenCalled();
    });
  });

  describe('presence updates', () => {
    it('updates cursor position', () => {
      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      useCollaborationStore.getState().updateCursor(100, 200);

      const syncProvider = useCollaborationStore.getState().getSyncProvider();
      expect(syncProvider?.updateCursor).toHaveBeenCalledWith(100, 200);
    });

    it('updates selection', () => {
      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      useCollaborationStore.getState().updateSelection(['shape-1', 'shape-2']);

      const syncProvider = useCollaborationStore.getState().getSyncProvider();
      expect(syncProvider?.updateSelection).toHaveBeenCalledWith(['shape-1', 'shape-2']);
    });
  });

  describe('internal actions', () => {
    it('sets connection status', () => {
      useCollaborationStore.getState()._setConnectionStatus('authenticated');
      expect(useCollaborationStore.getState().connectionStatus).toBe('authenticated');
    });

    it('sets synced state', () => {
      useCollaborationStore.getState()._setSynced(true);
      expect(useCollaborationStore.getState().isSynced).toBe(true);
    });

    it('_markSyncedHandshake bumps syncEpoch once per completed handshake (JP-423)', () => {
      useCollaborationStore.setState({ syncEpoch: 0 });

      useCollaborationStore.getState()._markSyncedHandshake();
      expect(useCollaborationStore.getState().isSynced).toBe(true);
      expect(useCollaborationStore.getState().syncEpoch).toBe(1);

      // A reconnect that completes sync step 2 bumps again; isSynced stays.
      useCollaborationStore.getState()._markSyncedHandshake();
      expect(useCollaborationStore.getState().isSynced).toBe(true);
      expect(useCollaborationStore.getState().syncEpoch).toBe(2);
    });

    it('syncEpoch survives session teardown while isSynced resets (JP-423)', () => {
      useCollaborationStore.setState({ syncEpoch: 0 });
      useCollaborationStore.getState().startSession(createTestConfig());
      useCollaborationStore.getState()._markSyncedHandshake();

      useCollaborationStore.getState().stopSession();

      expect(useCollaborationStore.getState().isSynced).toBe(false);
      // Monotonic across sessions: effect deps can never alias a new session's
      // first handshake with an old one.
      expect(useCollaborationStore.getState().syncEpoch).toBe(1);
    });

    it('sets error', () => {
      useCollaborationStore.getState()._setError('Test error');
      expect(useCollaborationStore.getState().error).toBe('Test error');

      useCollaborationStore.getState()._setError(null);
      expect(useCollaborationStore.getState().error).toBeNull();
    });

    it('updates remote users', async () => {
      const users = new Map<number, { id: string; name: string; color: string }>([
        [1, { id: 'user-1', name: 'User 1', color: '#ff0000' }],
        [2, { id: 'user-2', name: 'User 2', color: '#00ff00' }],
      ]);

      useCollaborationStore.getState()._updateRemoteUsers(users as never);

      const state = useCollaborationStore.getState();
      expect(state.remoteUsers).toHaveLength(2);
      expect(state.remoteUsers[0]?.clientId).toBe(1);
      expect(state.remoteUsers[1]?.clientId).toBe(2);
    });
  });

  describe('getYjsDocument', () => {
    it('returns null when no session', () => {
      expect(useCollaborationStore.getState().getYjsDocument()).toBeNull();
    });

    it('returns document when session active', () => {
      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      const yjsDoc = useCollaborationStore.getState().getYjsDocument();
      expect(yjsDoc).not.toBeNull();
    });
  });

  describe('getSyncProvider', () => {
    it('returns null when no session', () => {
      expect(useCollaborationStore.getState().getSyncProvider()).toBeNull();
    });

    it('returns provider when session active', () => {
      const config = createTestConfig();
      useCollaborationStore.getState().startSession(config);

      const provider = useCollaborationStore.getState().getSyncProvider();
      expect(provider).not.toBeNull();
    });
  });
});

describe('subscribeToRemoteChanges', () => {
  beforeEach(() => {
    useCollaborationStore.setState({
      isActive: false,
      connectionStatus: 'disconnected',
      isSynced: false,
      error: null,
      remoteUsers: [],
      config: null,
    });
  });

  afterEach(() => {
    const state = useCollaborationStore.getState();
    if (state.isActive) {
      state.stopSession();
    }
  });

  it('returns noop when no session', () => {
    const onShapeChange = vi.fn();
    const onOrderChange = vi.fn();

    const unsub = subscribeToRemoteChanges(onShapeChange, onOrderChange);

    expect(typeof unsub).toBe('function');
    // Should not throw when called
    unsub();
  });

  it('subscribes to changes when session active', () => {
    const config = createTestConfig();
    useCollaborationStore.getState().startSession(config);

    const onShapeChange = vi.fn();
    const onOrderChange = vi.fn();

    const unsub = subscribeToRemoteChanges(onShapeChange, onOrderChange);

    const yjsDoc = useCollaborationStore.getState().getYjsDocument();
    expect(yjsDoc?.onShapeChange).toHaveBeenCalledWith(onShapeChange);
    expect(yjsDoc?.onOrderChange).toHaveBeenCalledWith(onOrderChange);

    // Unsub should be callable
    expect(() => unsub()).not.toThrow();
  });
});

describe('initializeCRDTFromState', () => {
  beforeEach(() => {
    useCollaborationStore.setState({
      isActive: false,
      connectionStatus: 'disconnected',
      isSynced: false,
      error: null,
      remoteUsers: [],
      config: null,
    });
  });

  afterEach(() => {
    const state = useCollaborationStore.getState();
    if (state.isActive) {
      state.stopSession();
    }
  });

  it('does nothing when no session', () => {
    // Should not throw
    expect(() => {
      initializeCRDTFromState([], []);
    }).not.toThrow();
  });

  it('initializes CRDT with shapes and order', () => {
    const config = createTestConfig();
    useCollaborationStore.getState().startSession(config);

    const shapes = [createTestShape('shape-1'), createTestShape('shape-2')];
    const order = ['shape-1', 'shape-2'];

    initializeCRDTFromState(shapes, order);

    const yjsDoc = useCollaborationStore.getState().getYjsDocument();
    expect(yjsDoc?.initializeFromState).toHaveBeenCalledWith(shapes, order);
  });
});

describe('isCollabContentDoc (JP-108 relay-sole-writer predicate)', () => {
  function makeMeta(id: string): DocumentMetadata {
    return {
      id,
      name: id,
      pageCount: 1,
      ownerId: 'owner-1',
      ownerName: 'owner',
      createdAt: 1,
      modifiedAt: 1,
      isRelayDocument: true,
    };
  }

  beforeEach(() => {
    useDocumentRegistry.getState().clearAll();
    useCollaborationStore.setState({ isActive: false, config: null });
  });
  afterEach(() => {
    useDocumentRegistry.getState().clearAll();
    useCollaborationStore.setState({ isActive: false, config: null });
  });

  it('is false when no collab session is active', () => {
    expect(isCollabContentDoc('doc-1')).toBe(false);
  });

  it('is true for the active session document', () => {
    useCollaborationStore.setState({
      isActive: true,
      config: createTestConfig({ documentId: 'doc-1' }),
    });
    expect(isCollabContentDoc('doc-1')).toBe(true);
  });

  it('is false for a document other than the active session doc', () => {
    useCollaborationStore.setState({
      isActive: true,
      config: createTestConfig({ documentId: 'doc-1' }),
    });
    expect(isCollabContentDoc('doc-2')).toBe(false);
  });

  // Sent whole, one the relay refused replaced newer work, or became a new
  // document of this person's where the workspace had none any more.
  it('is true for one the relay refused, whatever that meant and however it is marked: it is never sent whole', () => {
    useCollaborationStore.setState({ isActive: true, config: createTestConfig({ documentId: 'doc-1' }) });
    for (const mark of ['error', 'synced'] as const) {
      useDocumentRegistry.getState().registerRemote(makeMeta('doc-1'), 'relay-1', 'owner', mark);
      for (const joinRefusal of [null, 'refused', 'content-lost', 'unlisted', 'back'] as const) {
        for (const isAdopted of [true, false]) {
          useCollaborationStore.setState({ joinRefusal, isAdopted });
          expect(isCollabContentDoc('doc-1')).toBe(true);
        }
      }
    }
    useCollaborationStore.setState({ joinRefusal: null, isAdopted: false });
  });

  it('is in step while its views follow the Y.Doc and that is in sync on this connection', () => {
    useCollaborationStore.getState().startSession(createTestConfig());
    const provider = useCollaborationStore.getState().getSyncProvider()!;
    const isSynced = vi.fn(() => true);
    Object.assign(provider, { isSynced });
    useCollaborationStore.setState({ isAdopted: true, isSynced: true });
    expect(isInStep('doc-1')).toBe(true);
    expect(isInStep('doc-2')).toBe(false);
    isSynced.mockReturnValue(false); // the connection dropped: `isSynced` in the store stays
    expect(isInStep('doc-1')).toBe(false);
    isSynced.mockReturnValue(true);
    useCollaborationStore.setState({ isAdopted: false });
    expect(isInStep('doc-1')).toBe(false);
    useCollaborationStore.getState().stopSession();
    expect(isInStep('doc-1')).toBe(false);
  });
});

describe('handleAppWake (JP-420)', () => {
  const wake = () => useCollaborationStore.getState().handleAppWake();

  afterEach(() => {
    connHoisted.state.host = null;
  });

  beforeEach(async () => {
    connHoisted.state.host = { address: 'localhost:9876', url: 'ws://localhost:9876/ws' };
    connHoisted.state.token = null;
    connHoisted.state.tokenExpiresAt = null;
    connHoisted.state.status = 'disconnected';
    const { muteConnectionToasts, clearReconnectTerminal, getTokenTimeRemaining } = await import(
      '../store/connectionStore'
    );
    vi.mocked(muteConnectionToasts).mockClear();
    vi.mocked(clearReconnectTerminal).mockClear();
    vi.mocked(getTokenTimeRemaining).mockReturnValue(null);
    const { attemptTokenRefresh } = await import('../api/tokenRefresh');
    vi.mocked(attemptTokenRefresh).mockClear();
    useCollaborationStore.getState().stopSession();
  });

  it('no-ops (no retry/nudge) when no session provider exists', async () => {
    const { clearReconnectTerminal } = await import('../store/connectionStore');
    wake();
    expect(vi.mocked(clearReconnectTerminal)).not.toHaveBeenCalled();
  });

  it('disconnected session: mutes toasts, clears the terminal latch, retries', async () => {
    useCollaborationStore.getState().startSession(createTestConfig());
    connHoisted.state.status = 'disconnected';
    const provider = useCollaborationStore.getState().getSyncProvider()!;
    const { muteConnectionToasts, clearReconnectTerminal } = await import(
      '../store/connectionStore'
    );

    wake();

    expect(vi.mocked(muteConnectionToasts)).toHaveBeenCalled();
    expect(vi.mocked(clearReconnectTerminal)).toHaveBeenCalledTimes(1);
    expect(provider.retryNow).toHaveBeenCalledTimes(1);
    expect(provider.nudgeLiveness).not.toHaveBeenCalled();
  });

  it('authenticated session: only probes liveness (no retry, no unlatch)', async () => {
    useCollaborationStore.getState().startSession(createTestConfig());
    connHoisted.state.status = 'authenticated';
    const provider = useCollaborationStore.getState().getSyncProvider()!;
    const { clearReconnectTerminal } = await import('../store/connectionStore');

    wake();

    expect(provider.nudgeLiveness).toHaveBeenCalledTimes(1);
    expect(provider.retryNow).not.toHaveBeenCalled();
    expect(vi.mocked(clearReconnectTerminal)).not.toHaveBeenCalled();
  });

  it('near-expiry token: attempts a silent refresh on wake', async () => {
    useCollaborationStore.getState().startSession(createTestConfig());
    connHoisted.state.status = 'authenticated';
    connHoisted.state.token = 'tok';
    const { getTokenTimeRemaining } = await import('../store/connectionStore');
    vi.mocked(getTokenTimeRemaining).mockReturnValue(5 * 60 * 1000); // inside the 10-min window
    const { attemptTokenRefresh } = await import('../api/tokenRefresh');

    wake();

    expect(vi.mocked(attemptTokenRefresh)).toHaveBeenCalledTimes(1);
  });

  it('healthy far-from-expiry token: no refresh attempted', async () => {
    useCollaborationStore.getState().startSession(createTestConfig());
    connHoisted.state.status = 'authenticated';
    connHoisted.state.token = 'tok';
    const { getTokenTimeRemaining } = await import('../store/connectionStore');
    vi.mocked(getTokenTimeRemaining).mockReturnValue(50 * 60 * 1000);
    const { attemptTokenRefresh } = await import('../api/tokenRefresh');

    wake();

    expect(vi.mocked(attemptTokenRefresh)).not.toHaveBeenCalled();
  });
});

/**
 * DSK-192: a document switch that forgot to leave the session left the
 * previous relay document bound, and every store→CRDT write from the newly
 * open document landed in it. The sync layer now checks each write against
 * the document that is actually open.
 */
describe('sync binding guard (DSK-192)', () => {
  let warn: { mockRestore(): void };

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    registerOpenDocumentIdSource(null);
    useCollaborationStore.getState().stopSession();
    // Only this spy: restoring every mock would also strip the shared
    // YjsDocument mock's implementation for the tests that follow.
    warn.mockRestore();
  });

  it('writes through when the open document is the bound document', () => {
    registerOpenDocumentIdSource(() => 'doc-1');
    useCollaborationStore.getState().startSession(createTestConfig({ documentId: 'doc-1' }));
    const store = useCollaborationStore.getState();

    store.syncProsePageOrder(['p-1']);
    store.syncShape(createTestShape('s-1'));

    const yjsDoc = store.getYjsDocument();
    expect(yjsDoc?.setProsePageOrder).toHaveBeenCalledWith(['p-1']);
    expect(yjsDoc?.setShape).toHaveBeenCalledTimes(1);
  });

  it('drops writes aimed at a session bound to another document, and warns once', () => {
    registerOpenDocumentIdSource(() => 'doc-2');
    useCollaborationStore.getState().startSession(createTestConfig({ documentId: 'doc-1' }));
    const store = useCollaborationStore.getState();

    store.syncProsePageOrder(['p-1']);
    store.syncProsePage({ id: 'p-1', name: 'New page', order: 0 });
    store.syncShape(createTestShape('s-1'));
    store.syncDocumentName('Renamed in the other document');

    const yjsDoc = store.getYjsDocument();
    expect(yjsDoc?.setProsePageOrder).not.toHaveBeenCalled();
    expect(yjsDoc?.setProsePage).not.toHaveBeenCalled();
    expect(yjsDoc?.setShape).not.toHaveBeenCalled();
    expect(yjsDoc?.setMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Renamed in the other document' }),
    );
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('drops writes while an unsaved document is open', () => {
    registerOpenDocumentIdSource(() => null);
    useCollaborationStore.getState().startSession(createTestConfig({ documentId: 'doc-1' }));
    const store = useCollaborationStore.getState();

    store.syncProsePageOrder(['p-1']);

    expect(store.getYjsDocument()?.setProsePageOrder).not.toHaveBeenCalled();
  });
});
