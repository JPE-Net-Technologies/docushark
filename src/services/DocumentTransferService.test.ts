/**
 * Document Transfer Service Tests
 *
 * Tests for atomic document transfers between personal and relay storage.
 * Phase 14.9.2 - Data Integrity Improvements
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DocumentTransferService,
  TransferRecord,
  TransferState,
  TransferServiceDeps,
  resetTransferService,
  TRANSFER_STORAGE_KEY,
} from './DocumentTransferService';
import type { DiagramDocument } from '../types/Document';
import { getDocumentMetadata } from '../types/Document';
import { useDocumentRegistry } from '../store/documentRegistry';
import { RelayError } from '../api/relayClient';
import { AssetUploadError } from './transferErrors';

// Mock localStorage
const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = value;
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key];
    }),
    clear: () => {
      store = {};
    },
  };
})();

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock });

// ============ Test Fixtures ============

function createTestDocument(overrides: Partial<DiagramDocument> = {}): DiagramDocument {
  return {
    id: 'doc-123',
    name: 'Test Document',
    pages: {},
    pageOrder: ['page-1'],
    activePageId: 'page-1',
    createdAt: Date.now() - 10000,
    modifiedAt: Date.now(),
    isRelayDocument: false,
    ...overrides,
  } as DiagramDocument;
}

function createMockDeps(overrides: Partial<TransferServiceDeps> = {}): TransferServiceDeps {
  const documents = new Map<string, DiagramDocument>();

  return {
    loadDocument: vi.fn((id: string) => documents.get(id) ?? null),
    saveDocument: vi.fn((doc: DiagramDocument) => {
      documents.set(doc.id, doc);
    }),
    getCurrentUser: vi.fn(() => ({ id: 'user-1', displayName: 'Test User' })),
    saveToHost: vi.fn().mockResolvedValue(undefined),
    deleteFromHost: vi.fn().mockResolvedValue(undefined),
    isOnHost: vi.fn().mockResolvedValue(true),
    removeDocument: vi.fn((id: string) => void documents.delete(id)),
    restorePersonal: vi.fn((doc: DiagramDocument) => void documents.set(doc.id, doc)),
    workspace: () => 'ws1',
    takeBackFromHost: vi.fn().mockResolvedValue(undefined),
    goOnUnderAnotherId: vi.fn(),
    openDocument: vi.fn().mockResolvedValue(undefined),
    takeWhole: vi.fn(async (id: string) => documents.get(id)!),
    isAuthenticated: vi.fn(() => true),
    updateMetadata: vi.fn(),
    ...overrides,
  };
}

/** Mock deps for a device that has this relay document, open and in step. */
function depsWith(relayDoc: DiagramDocument): TransferServiceDeps {
  const deps = createMockDeps();
  deps.saveDocument(relayDoc);
  vi.mocked(deps.saveDocument).mockClear();
  return deps;
}

// ============ Tests ============

describe('DocumentTransferService', () => {
  let service: DocumentTransferService;
  let deps: TransferServiceDeps;
  let testDoc: DiagramDocument;

  beforeEach(() => {
    localStorageMock.clear();
    resetTransferService();

    testDoc = createTestDocument();
    deps = createMockDeps({
      loadDocument: vi.fn((id: string) => (id === testDoc.id ? testDoc : null)),
      saveDocument: vi.fn((doc: DiagramDocument) => {
        testDoc = doc;
      }),
    });

    service = new DocumentTransferService(deps);
  });

  afterEach(() => {
    vi.clearAllMocks();
    localStorageMock.clear();
  });

  describe('transferToRelay', () => {
    // DSK-33: the result says why it failed, read from the error, not its words.
    it('carries why the relay refused, through the rollback', async () => {
      deps.saveToHost = vi.fn().mockRejectedValue(new RelayError(409, '/api/docs/doc-123', 'reworded by the relay'));
      const result = await service.transferToRelay(testDoc.id);
      expect(result).toMatchObject({ success: false, rolledBack: true, code: 'version_conflict' });
    });

    it.each([
      ['its files didn’t get there', new AssetUploadError('1 of 2'), 0],
      ['it was refused', new RelayError(507, '/api/docs/doc-123', 'full'), 0],
      ['a gateway answered', new RelayError(502, '/api/docs/doc-123', 'bad gateway'), 1],
      ['nothing answered', new TypeError('Failed to fetch'), 1],
    ])('asks for its deletion there only when it can be there: %s', async (_, error, asked) => {
      deps.saveToHost = vi.fn().mockRejectedValue(error);
      await service.transferToRelay(testDoc.id);
      expect(vi.mocked(deps.takeBackFromHost).mock.calls).toEqual(Array(asked).fill([testDoc.id]));
      expect(deps.restorePersonal).toHaveBeenCalledTimes(1);
      // Its id is taken there by a deleted document then.
      expect(vi.mocked(deps.goOnUnderAnotherId).mock.calls).toEqual(Array(asked).fill([testDoc.id]));
    });

    it('goes on under its own id when it couldn’t be deleted there: the next try can find it', async () => {
      deps.saveToHost = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      deps.takeBackFromHost = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      expect(await service.transferToRelay(testDoc.id)).toMatchObject({ success: false, rolledBack: true });
      expect(deps.goOnUnderAnotherId).not.toHaveBeenCalled();
    });

    it('classifies the relay not answering in time as a timeout', async () => {
      deps.saveToHost = vi.fn().mockRejectedValue(new RelayError(504, '/api/docs/doc-123', 'Request timed out after 120000ms'));
      const result = await service.transferToRelay(testDoc.id);
      expect(result).toMatchObject({ success: false, code: 'timeout' });
    });

    it('classifies a relay it could not reach as a network failure', async () => {
      deps.saveToHost = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      const result = await service.transferToRelay(testDoc.id);
      expect(result).toMatchObject({ success: false, code: 'network' });
    });

    it('successfully transfers a personal document to relay', async () => {
      const result = await service.transferToRelay(testDoc.id);

      expect(result.success).toBe(true);
      expect(result.document).toBeDefined();
      expect(result.document?.isRelayDocument).toBe(true);
      expect(result.document?.ownerId).toBe('user-1');
      expect(result.document?.ownerName).toBe('Test User');
    });

    it('calls server sync when authenticated', async () => {
      await service.transferToRelay(testDoc.id);

      expect(deps.saveToHost).toHaveBeenCalledTimes(1);
      expect(deps.saveToHost).toHaveBeenCalledWith(
        expect.objectContaining({
          id: testDoc.id,
          isRelayDocument: true,
        }),
        // JP-375: saveToHost now carries the tombstone-override flag.
        expect.objectContaining({ overrideTombstone: false }),
      );
    });

    it('surfaces a tombstoned result when the relay returns 410 (JP-375)', async () => {
      deps.saveToHost = vi.fn().mockRejectedValue(
        Object.assign(new Error('gone'), { status: 410 }),
      );
      const result = await service.transferToRelay(testDoc.id);
      expect(result.success).toBe(false);
      expect(result.tombstoned).toBe(true);
    });

    it('forwards overrideTombstone to saveToHost when restoring (JP-375)', async () => {
      await service.transferToRelay(testDoc.id, { overrideTombstone: true });
      expect(deps.saveToHost).toHaveBeenCalledWith(
        expect.objectContaining({ id: testDoc.id }),
        expect.objectContaining({ overrideTombstone: true }),
      );
    });

    it('is no move when nobody is signed in: nothing is sent, and the document stays as it is', async () => {
      deps.isAuthenticated = vi.fn(() => false);
      expect(await service.transferToRelay(testDoc.id)).toMatchObject({ success: false, code: 'unauthorized', rolledBack: true });
      expect([deps.saveToHost, deps.takeBackFromHost].map((asked) => vi.mocked(asked).mock.calls)).toEqual([[], []]);
      expect(deps.loadDocument(testDoc.id)).toEqual(testDoc);
    });

    it('is in the workspace though its copy here was removed meanwhile, and the next one can go', async () => {
      deps.saveToHost = vi.fn(async () => void (deps.loadDocument = () => null));
      expect(await service.transferToRelay(testDoc.id)).toEqual({ success: true });
      expect([service.isTransferInProgress(), localStorage.getItem('docushark-pending-transfer')]).toEqual([false, null]);
    });

    it('fails if document not found', async () => {
      deps.loadDocument = vi.fn(() => null);

      const result = await service.transferToRelay('non-existent');

      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
    });

    it('fails if document is already a relay document', async () => {
      testDoc.isRelayDocument = true;

      const result = await service.transferToRelay(testDoc.id);

      expect(result.success).toBe(false);
      expect(result.error).toContain('already a relay document');
    });

    it('rolls back on server sync failure', async () => {
      const originalDoc = { ...testDoc };
      deps.saveToHost = vi.fn().mockRejectedValue(new Error('Network error'));

      const result = await service.transferToRelay(testDoc.id);

      expect(result.success).toBe(false);
      expect(result.rolledBack).toBe(true);
      expect(deps.restorePersonal).toHaveBeenCalledExactlyOnceWith(originalDoc);
    });

    it('calls onProgress callback with state updates', async () => {
      const progressStates: TransferState[] = [];
      const onProgress = (state: TransferState) => progressStates.push(state);

      await service.transferToRelay(testDoc.id, { onProgress });

      expect(progressStates).toEqual([
        'preparing',
        'prepared',
        'executing',
        'committing',
        'committed',
      ]);
    });

    it('updates document metadata after successful transfer', async () => {
      await service.transferToRelay(testDoc.id);

      expect(deps.updateMetadata).toHaveBeenCalledWith(
        testDoc.id,
        expect.objectContaining({
          isRelayDocument: true,
        })
      );
    });
  });

  // JP-385 trait matrix: collection membership is scope-bound and must strip
  // on EVERY cross-context transfer (JP-366); tags are document content and
  // must ride along untouched (JP-388). Trash/restore variants are pinned in
  // the trash store tests.
  describe('organization traits across transfers (JP-385)', () => {
    it('promote (to relay) strips collectionId and keeps tags', async () => {
      testDoc = createTestDocument({
        collectionId: 'local-coll',
        tags: ['alpha', 'beta'],
      });
      const result = await service.transferToRelay(testDoc.id);

      expect(result.success).toBe(true);
      expect(result.document?.collectionId).toBeUndefined();
      expect(result.document?.tags).toEqual(['alpha', 'beta']);
    });

    it('demote (to personal) strips collectionId + relay fields and keeps tags', async () => {
      const relayDoc = createTestDocument({
        isRelayDocument: true,
        ownerId: 'user-1',
        ownerName: 'Test User',
        serverVersion: 7,
        collectionId: 'ws-coll',
        tags: ['alpha', 'beta'],
      });
      service = new DocumentTransferService(depsWith(relayDoc));

      const result = await service.transferToPersonal(relayDoc.id);

      expect(result.success).toBe(true);
      expect(result.document?.collectionId).toBeUndefined();
      expect(result.document?.ownerId).toBeUndefined();
      expect(result.document?.serverVersion).toBeUndefined();
      expect(result.document?.tags).toEqual(['alpha', 'beta']);
    });
  });

  describe('transferToPersonal', () => {
    let relayDoc: DiagramDocument;

    beforeEach(() => {
      relayDoc = createTestDocument({
        isRelayDocument: true,
        ownerId: 'user-1',
        ownerName: 'Test User',
        lastModifiedBy: 'user-2',
        lastModifiedByName: 'Other User',
      });
      deps = depsWith(relayDoc);
      service = new DocumentTransferService(deps);
    });

    it('successfully transfers a relay document to personal', async () => {
      const result = await service.transferToPersonal(relayDoc.id);

      expect(result.success).toBe(true);
      expect(result.document).toBeDefined();
      expect(result.document?.isRelayDocument).toBe(false);
      expect(result.document?.ownerId).toBeUndefined();
      expect(result.document?.ownerName).toBeUndefined();
    });

    it("says why it couldn't secure the document's files (DSK-33)", async () => {
      deps.ensureBlobsAvailableLocally = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      const result = await service.transferToPersonal(relayDoc.id);
      expect(result).toMatchObject({ success: false, code: 'files_failed' });
    });

    it('calls server delete when authenticated', async () => {
      await service.transferToPersonal(relayDoc.id);

      expect(deps.deleteFromHost).toHaveBeenCalledTimes(1);
      expect(deps.deleteFromHost).toHaveBeenCalledWith(relayDoc.id);
    });

    it('removes relay-specific fields', async () => {
      const result = await service.transferToPersonal(relayDoc.id);

      expect(result.document?.ownerId).toBeUndefined();
      expect(result.document?.ownerName).toBeUndefined();
      expect(result.document?.lastModifiedBy).toBeUndefined();
      expect(result.document?.lastModifiedByName).toBeUndefined();
      expect(result.document?.lockedBy).toBeUndefined();
      expect(result.document?.sharedWith).toBeUndefined();
    });

    it('takes the personal copy away again when the relay refuses the delete', async () => {
      deps.deleteFromHost = vi.fn().mockRejectedValue(new RelayError(403, '/api/docs/doc-123', 'forbidden'));

      const result = await service.transferToPersonal(relayDoc.id);

      expect(result).toMatchObject({ success: false, rolledBack: true, code: 'forbidden' });
      const [[personal]] = vi.mocked(deps.saveDocument).mock.calls as [[DiagramDocument]];
      expect(deps.loadDocument(personal.id)).toBeNull();
      expect(deps.loadDocument(relayDoc.id)).toBe(relayDoc);
      expect(localStorageMock.getItem('docushark-pending-transfer')).toBeNull();
    });

    it('keeps the personal copy when the delete is still on its way after the deadline, whatever the relay says now', async () => {
      deps.deleteFromHost = vi.fn(() => new Promise<void>(() => {}));

      const result = await service.transferToPersonal(relayDoc.id, { timeout: 10 });

      expect(result).toMatchObject({ success: false, unsettled: true });
      expect(deps.loadDocument(result.document!.id)).toBe(result.document);
      expect(service.isTransferInProgress()).toBe(false);
    });
  });

  // Data-loss guard: a relay→personal move must download the doc's blobs locally
  // before deleting the relay copy. Otherwise the personal doc keeps blob:// refs
  // whose bytes lived only on the relay → irreversibly broken file refs.
  describe('Move-to-Personal blob safety', () => {
    let relayDoc: DiagramDocument;

    beforeEach(() => {
      relayDoc = createTestDocument({ isRelayDocument: true, ownerId: 'user-1' });
      deps = depsWith(relayDoc);
      service = new DocumentTransferService(deps);
    });

    it('aborts without deleting the relay copy when blobs cannot be secured', async () => {
      deps.ensureBlobsAvailableLocally = vi.fn().mockResolvedValue(false);

      const result = await service.transferToPersonal(relayDoc.id);

      expect(result).toMatchObject({ success: false, code: 'files_failed' });
      expect(deps.deleteFromHost).not.toHaveBeenCalled();
      // The doc is left untouched as a relay doc — nothing lost.
      expect(deps.saveDocument).not.toHaveBeenCalled();
    });

    it('proceeds once blobs are secured locally', async () => {
      deps.ensureBlobsAvailableLocally = vi.fn().mockResolvedValue(true);

      const result = await service.transferToPersonal(relayDoc.id);

      expect(deps.ensureBlobsAvailableLocally).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);
      expect(result.document?.isRelayDocument).toBe(false);
      expect(deps.deleteFromHost).toHaveBeenCalledTimes(1);
    });

    it('secures blobs BEFORE deleting the relay copy', async () => {
      const order: string[] = [];
      deps.ensureBlobsAvailableLocally = vi.fn(async () => {
        order.push('ensure-blobs');
        return true;
      });
      deps.deleteFromHost = vi.fn(async () => {
        order.push('delete-from-host');
      });

      await service.transferToPersonal(relayDoc.id);

      expect(order).toEqual(['ensure-blobs', 'delete-from-host']);
    });
  });

  // JP-83 regression: a relay doc moved back to personal must remain visible in
  // the document browser. `DocumentBrowser.handleMoveToPersonal` re-registers the
  // converted doc as Local after the transfer — without that step the doc is
  // gone from the registry (fetchDocumentList only re-registers *remote* docs,
  // and the doc was just deleted from the relay), so it silently disappears even
  // though its data is intact in localStorage.
  describe('Move-to-Personal keeps the doc in the registry (JP-83 regression)', () => {
    let relayDoc: DiagramDocument;

    beforeEach(() => {
      useDocumentRegistry.getState().reset();
      relayDoc = createTestDocument({
        isRelayDocument: true,
        ownerId: 'user-1',
        ownerName: 'Test User',
      });
      deps = depsWith(relayDoc);
      service = new DocumentTransferService(deps);
      // Seed the registry as the browser would have it: a remote entry.
      useDocumentRegistry
        .getState()
        .registerRemote(getDocumentMetadata(relayDoc), 'relay-1', 'owner', 'synced');
    });

    it('re-registers the converted document as Local (not absent, not remote)', async () => {
      const result = await service.transferToPersonal(relayDoc.id);
      expect(result.success).toBe(true);
      expect(result.document?.isRelayDocument).toBe(false);

      // Mirror the handler's post-transfer step.
      useDocumentRegistry.getState().registerLocal(getDocumentMetadata(result.document!));

      const registry = useDocumentRegistry.getState();
      expect(registry.getRecord(result.document!.id)?.type).toBe('local');
    });
  });

  describe('concurrent transfer prevention', () => {
    it('prevents concurrent transfers', async () => {
      // Start a slow transfer
      let resolveFirst: () => void;
      deps.saveToHost = vi.fn().mockImplementation(() => {
        return new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      });

      const firstPromise = service.transferToRelay(testDoc.id);

      // Try to start another transfer
      const secondResult = await service.transferToRelay(testDoc.id);

      expect(secondResult.success).toBe(false);
      expect(secondResult.error).toContain('Another transfer is in progress');

      // Complete first transfer
      resolveFirst!();
      const firstResult = await firstPromise;
      expect(firstResult.success).toBe(true);
    });
  });

  describe('with another tab', () => {
    /** What browsers have for that, and jsdom doesn't: who asks waits for the one before, or hears that it's taken. */
    function giveLocks(): void {
      let isHeld = false;
      const waiting: (() => void)[] = [];
      const request = async (_name: string, options: unknown, run = options as (lock: object | null) => unknown) => {
        const isAsking = (options as { ifAvailable?: boolean }).ifAvailable;
        if (isHeld && isAsking) return run(null);
        if (isHeld) await new Promise<void>((resolve) => waiting.push(resolve));
        isHeld = true;
        try {
          return await run({});
        } finally {
          isHeld = false;
          waiting.shift()?.();
        }
      };
      Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
    }
    /** A move that lasts until it's told to end. */
    async function moveHere() {
      let end = () => {};
      const saveToHost = vi.fn(() => new Promise<void>((resolve) => (end = resolve)));
      const moving = new DocumentTransferService({ ...deps, saveToHost }).transferToRelay('one');
      await vi.waitFor(() => expect(saveToHost).toHaveBeenCalled());
      return { moving, end: () => end() };
    }
    beforeEach(() => {
      giveLocks();
      deps = createMockDeps();
      for (const id of ['one', 'two']) deps.saveDocument(createTestDocument({ id }));
    });
    afterEach(() => void Reflect.deleteProperty(navigator, 'locks'));

    it('says that it holds the lock, for the tabs that are open already', async () => {
      const isLocked = () => (JSON.parse(localStorage.getItem(TRANSFER_STORAGE_KEY)!) as { isLocked: boolean }).isLocked;
      let { moving, end } = await moveHere();
      const withLocks = isLocked();
      end();
      await moving;
      Reflect.deleteProperty(navigator, 'locks');
      deps.saveDocument(createTestDocument({ id: 'one' }));
      ({ moving, end } = await moveHere());
      expect([withLocks, isLocked()]).toEqual([true, false]);
      end();
      await moving;
    });

    it('leaves a move alone that runs there, when the app is started here', async () => {
      const { moving, end } = await moveHere();
      const other = { ...deps, saveDocument: vi.fn(), takeBackFromHost: vi.fn(async () => {}), restorePersonal: vi.fn() };
      const recovery = new DocumentTransferService(other).recoverPendingTransfer();
      await new Promise((resolve) => setTimeout(resolve));
      end();
      expect([(await moving).success, await recovery]).toEqual([true, null]);
      expect([other.saveDocument, other.takeBackFromHost, other.restorePersonal].flatMap((each) => each.mock.calls)).toEqual([]);
    });

    it('moves one document at a time: there’s one note of what to do after a crash', async () => {
      const { moving, end } = await moveHere();
      const noted = localStorage.getItem('docushark-pending-transfer');
      expect(await new DocumentTransferService(deps).transferToRelay('two')).toEqual({ success: false, error: 'Another transfer is in progress' });
      expect([noted, localStorage.getItem('docushark-pending-transfer')]).toEqual([expect.stringContaining('"documentId":"one"'), noted]);
      end();
      await moving;
      expect((await new DocumentTransferService(deps).transferToRelay('two')).success).toBe(true);
    });
  });

  describe('transfer recovery', () => {
    it('recovers a preparing-state transfer by cleaning up', async () => {
      // Simulate interrupted transfer in preparing state
      const pendingRecord: TransferRecord = {
        id: 'transfer_123',
        documentId: testDoc.id,
        direction: 'to-relay',
        state: 'preparing',
        originalDocument: testDoc,
        startedAt: Date.now() - 10000,
      };
      localStorageMock.setItem('docushark-pending-transfer', JSON.stringify(pendingRecord));

      service = new DocumentTransferService(deps);
      const result = await service.recoverPendingTransfer();

      expect(result).not.toBeNull();
      expect(result?.success).toBe(true);
      expect(result?.document).toEqual(testDoc);
      expect(localStorageMock.removeItem).toHaveBeenCalledWith('docushark-pending-transfer');
    });

    it('rolls back an executing-state transfer', async () => {
      const pendingRecord: TransferRecord = {
        id: 'transfer_123',
        documentId: testDoc.id,
        direction: 'to-relay',
        state: 'executing',
        originalDocument: testDoc,
        startedAt: Date.now() - 10000,
      };
      localStorageMock.setItem('docushark-pending-transfer', JSON.stringify(pendingRecord));

      // Service should find the interrupted transfer
      service = new DocumentTransferService(deps);
      const result = await service.recoverPendingTransfer();

      expect(result).not.toBeNull();
      expect(result?.rolledBack).toBe(true);
      // Original document should be restored
      expect(deps.restorePersonal).toHaveBeenCalledExactlyOnceWith(testDoc);
      expect(deps.saveDocument).not.toHaveBeenCalled();
    });

    it('returns null if no pending transfer', async () => {
      const result = await service.recoverPendingTransfer();
      expect(result).toBeNull();
    });

    it('cleans up committed transfers', async () => {
      const pendingRecord: TransferRecord = {
        id: 'transfer_123',
        documentId: testDoc.id,
        direction: 'to-relay',
        state: 'committed',
        originalDocument: testDoc,
        startedAt: Date.now() - 10000,
        completedAt: Date.now() - 5000,
      };
      localStorageMock.setItem('docushark-pending-transfer', JSON.stringify(pendingRecord));

      service = new DocumentTransferService(deps);
      const result = await service.recoverPendingTransfer();

      expect(result).toBeNull();
      expect(localStorageMock.removeItem).toHaveBeenCalledWith('docushark-pending-transfer');
    });
  });

  describe('timeout handling', () => {
    it('waits for as long as a document takes to be sent: its files go first', async () => {
      deps.saveToHost = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 60)));

      const result = await service.transferToRelay(testDoc.id, { timeout: 10 });

      expect([result.success, vi.mocked(deps.restorePersonal).mock.calls]).toEqual([true, []]);
    });
  });

  describe('state inspection', () => {
    it('reports transfer in progress correctly', async () => {
      let resolveTransfer: () => void;
      deps.saveToHost = vi.fn().mockImplementation(() => {
        return new Promise<void>((resolve) => {
          resolveTransfer = resolve;
        });
      });

      expect(service.isTransferInProgress()).toBe(false);

      const promise = service.transferToRelay(testDoc.id);

      // Wait a tick for the transfer to start
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(service.isTransferInProgress()).toBe(true);
      expect(service.getCurrentTransfer()).not.toBeNull();
      expect(service.getCurrentTransfer()?.documentId).toBe(testDoc.id);

      resolveTransfer!();
      await promise;

      expect(service.isTransferInProgress()).toBe(false);
      expect(service.getCurrentTransfer()).toBeNull();
    });
  });

  describe('error handling', () => {
    it('handles document disappearing during transfer', async () => {
      let callCount = 0;
      deps.loadDocument = vi.fn(() => {
        callCount++;
        // First call succeeds (prepare), second call fails (execute)
        return callCount === 1 ? testDoc : null;
      });

      const result = await service.transferToRelay(testDoc.id);

      expect(result.success).toBe(false);
      // Rollback message when document disappeared during execute
      expect(result.rolledBack).toBe(true);
    });

    it('handles a document that can’t be stored again during rollback', async () => {
      deps.saveToHost = vi.fn().mockRejectedValue(new Error('Network error'));
      deps.restorePersonal = vi.fn(() => {
        throw new Error('Storage full');
      });

      const result = await service.transferToRelay(testDoc.id);

      expect(result.success).toBe(false);
      expect(result.rolledBack).toBe(false);
      expect(result.error).toContain('rollback both failed');
    });
  });

  describe('localStorage persistence', () => {
    it('persists transfer state for crash recovery', async () => {
      let resolveTransfer: () => void;
      deps.saveToHost = vi.fn().mockImplementation(() => {
        return new Promise<void>((resolve) => {
          resolveTransfer = resolve;
        });
      });

      const promise = service.transferToRelay(testDoc.id);

      // Wait for execute phase
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Check localStorage was written
      expect(localStorageMock.setItem).toHaveBeenCalledWith(
        'docushark-pending-transfer',
        expect.stringContaining(testDoc.id)
      );

      const lastCallArgs = localStorageMock.setItem.mock.calls.slice(-1)[0];
      expect(lastCallArgs).toBeDefined();
      const savedState = JSON.parse(lastCallArgs![1]);
      expect(savedState.documentId).toBe(testDoc.id);
      expect(savedState.direction).toBe('to-relay');
      expect(savedState.originalDocument).toBeDefined();

      resolveTransfer!();
      await promise;

      // Check localStorage was cleared after completion
      expect(localStorageMock.removeItem).toHaveBeenCalledWith('docushark-pending-transfer');
    });
  });
});
