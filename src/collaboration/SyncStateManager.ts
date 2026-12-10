/**
 * Sync State Manager
 *
 * Coordinates synchronization between offline queue, persistent storage,
 * and the connection provider. Handles:
 *
 * - Loading queued operations on startup
 * - Persisting new operations to storage
 * - Processing queue when connection is restored
 * - Updating document registry sync states
 *
 * Phase 14.1.3 Collaboration Overhaul
 */

import {
  OfflineQueue,
  getOfflineQueue,
  type QueuedOperation,
  type ProcessResult,
} from './OfflineQueue';
import {
  SyncQueueStorage,
  getSyncQueueStorage,
} from '../storage/SyncQueueStorage';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useConnectionStore, type ConnectionStatus } from '../store/connectionStore';
import { activeWorkspaceId, DEFAULT_WORKSPACE_ID } from '../store/activeWorkspace';
import { documentWorkspaceId, tokenWorkspaceId } from '../store/documentWorkspace';
import { serializeDocForRest } from '../store/serializeDocForRest';
import type { DiagramDocument } from '../types/Document';

/**
 * Minimal provider surface this manager needs. Any object implementing
 * save+delete works — historically `UnifiedSyncProvider`, now (20.3
 * Slice E.2) the REST adapter.
 */
export interface SyncStateProvider {
  saveDocument(document: DiagramDocument, expectedVersion?: number): Promise<unknown>;
  deleteDocument(docId: string): Promise<unknown>;
  /** True when the provider can dispatch requests right now. */
  isReady(): boolean;
  /** Whether a document is synced live, so a save of it that fails says nothing about it (DSK-320). */
  isLive?(docId: string): boolean;
}

// ============ Types ============

/** Sync state manager options */
export interface SyncStateManagerOptions {
  /** Maximum retry attempts for failed operations */
  maxRetries?: number;
  /** Auto-process queue on reconnection (default: true) */
  autoProcessOnReconnect?: boolean;
  /** Callback when sync starts processing */
  onSyncStart?: () => void;
  /** Callback when sync completes */
  onSyncComplete?: (results: ProcessResult[]) => void;
  /** Callback when operation is queued */
  onOperationQueued?: (operation: QueuedOperation) => void;
  /** Callback when error occurs */
  onError?: (error: string) => void;
}

/** Sync manager state */
export interface SyncManagerState {
  /** Whether manager is initialized */
  initialized: boolean;
  /** Whether currently syncing */
  syncing: boolean;
  /** Number of pending operations */
  pendingCount: number;
  /** Last sync timestamp */
  lastSyncAt: number | null;
  /** Last error message */
  lastError: string | null;
}

// ============ SyncStateManager ============

/**
 * SyncStateManager coordinates offline-first synchronization.
 *
 * Usage:
 * ```typescript
 * const manager = new SyncStateManager({
 *   autoProcessOnReconnect: true,
 *   onSyncComplete: (results) => console.log('Synced:', results.length)
 * });
 *
 * // Initialize on app startup
 * await manager.initialize();
 *
 * // Set provider when connected
 * manager.setProvider(unifiedSyncProvider);
 *
 * // Queue operations when offline
 * manager.queueSave(document, relayId);
 *
 * // Process queue manually
 * await manager.processQueue();
 * ```
 */
export class SyncStateManager {
  private queue: OfflineQueue;
  private storage: SyncQueueStorage;
  private provider: SyncStateProvider | null = null;
  private options: Required<SyncStateManagerOptions>;
  private state: SyncManagerState;

  private unsubscribeConnection: (() => void) | null = null;
  private unsubscribeQueue: (() => void) | null = null;

  /**
   * Operations this window knows to be in storage: loaded at start, or written
   * since. One that leaves the queue is deleted from storage by its id
   * (DSK-282). Another window's operations, stored after this one started,
   * aren't in it, so they're never deleted from here.
   */
  private persistedIds = new Set<string>();
  /** Storage writes run one at a time, each from the queue as it then is. */
  private persistChain: Promise<void> = Promise.resolve();
  /**
   * Leaves under way that keep the workspace session (DSK-308): their socket's
   * "disconnected" isn't the workspace going offline. See
   * `keepingWorkspaceSession`.
   */
  private sessionKeepingLeaves = 0;

  constructor(options: SyncStateManagerOptions = {}) {
    this.queue = getOfflineQueue();
    this.storage = getSyncQueueStorage();

    this.options = {
      maxRetries: options.maxRetries ?? 3,
      autoProcessOnReconnect: options.autoProcessOnReconnect ?? true,
      onSyncStart: options.onSyncStart ?? (() => {}),
      onSyncComplete: options.onSyncComplete ?? (() => {}),
      onOperationQueued: options.onOperationQueued ?? (() => {}),
      onError: options.onError ?? (() => {}),
    };

    this.state = {
      initialized: false,
      syncing: false,
      pendingCount: 0,
      lastSyncAt: null,
      lastError: null,
    };
  }

  // ============ Lifecycle ============

  /**
   * Initialize the sync manager.
   * Loads persisted queue and sets up listeners.
   */
  async initialize(): Promise<void> {
    if (this.state.initialized) {
      console.log('[SyncStateManager] Already initialized');
      return;
    }

    console.log('[SyncStateManager] Initializing...');

    // Load persisted operations. Only each document's newest is kept: storage
    // used to keep a save after a newer one replaced it (DSK-282), and the
    // older one would replay first.
    const result = await this.storage.loadAll();
    let superseded = false;
    if (result.success && result.data) {
      const kept = newestPerDocument(result.data);
      superseded = kept.length < result.data.length;
      this.queue.fromJSON(kept);
      this.persistedIds = new Set(result.data.map((operation) => operation.id));
      this.state.pendingCount = kept.length;
      console.log('[SyncStateManager] Loaded', kept.length, 'queued operations');
    }

    // Subscribe to queue changes for persistence
    this.unsubscribeQueue = this.queue.onChange(() => {
      this.persistQueue();
      this.state.pendingCount = this.queue.getAll().length;
    });

    // Subscribe to connection state changes
    let prevStatus = useConnectionStore.getState().status;
    this.unsubscribeConnection = useConnectionStore.subscribe((state) => {
      const status = state.status;
      if (status !== prevStatus) {
        this.handleConnectionChange(status, prevStatus);
        prevStatus = status;
      }
    });

    this.state.initialized = true;
    console.log('[SyncStateManager] Initialized');
    if (superseded) await this.persistQueue();
  }

  /**
   * Destroy the sync manager and clean up.
   */
  destroy(): void {
    if (this.unsubscribeConnection) {
      this.unsubscribeConnection();
      this.unsubscribeConnection = null;
    }

    if (this.unsubscribeQueue) {
      this.unsubscribeQueue();
      this.unsubscribeQueue = null;
    }

    this.provider = null;
    this.state.initialized = false;
  }

  // ============ Provider Management ============

  /**
   * Set the sync provider for processing operations.
   */
  setProvider(provider: SyncStateProvider | null): void {
    this.provider = provider;
  }

  /**
   * Get the current provider.
   */
  getProvider(): SyncStateProvider | null {
    return this.provider;
  }

  // ============ Queue Operations ============

  /**
   * Queue a document save operation.
   * Updates document registry sync state.
   */
  queueSave(document: DiagramDocument, relayId: string): QueuedOperation {
    // The queued body IS a REST body (it replays as one) — serialize it at
    // enqueue time so the withhold reflects the markers as they were when the
    // edit happened, not whenever the replay fires (JP-423).
    const workspaceId = documentWorkspaceId(document.id) ?? activeWorkspaceId();
    const operation = this.queue.enqueueSave(
      serializeDocForRest(document),
      relayId,
      workspaceId === DEFAULT_WORKSPACE_ID ? undefined : workspaceId,
    );

    // Update registry sync state
    const registry = useDocumentRegistry.getState();
    if (registry.hasDocument(document.id)) {
      registry.setSyncState(document.id, 'pending');
    }

    // Update cached document state
    if (registry.hasDocument(document.id) && registry.isRemoteDocument(document.id)) {
      registry.incrementPendingChanges(document.id);
    }

    this.options.onOperationQueued(operation);
    return operation;
  }

  /**
   * Queue a document delete operation.
   */
  queueDelete(documentId: string, relayId: string): QueuedOperation {
    const operation = this.queue.enqueueDelete(documentId, relayId);

    this.options.onOperationQueued(operation);
    return operation;
  }

  /**
   * Check if there are pending operations for a document.
   */
  hasPendingChanges(documentId: string): boolean {
    return this.queue.hasPendingOperations(documentId);
  }

  /**
   * Drop every queued operation for a document (DSK-13). Only for a document
   * the relay now refuses, once its content has been kept somewhere else: its
   * saves would otherwise be rejected on every replay, forever.
   */
  discardPending(documentId: string): void {
    this.queue.removeByDocumentId(documentId);
  }

  /** The workspace an operation is for, if this device can tell. */
  private workspaceOf(operation: QueuedOperation): string | undefined {
    return operation.workspaceId ?? documentWorkspaceId(operation.documentId);
  }

  /**
   * Whether an operation is for the workspace signed in to (DSK-320): one relay
   * can serve many. A relay with a single workspace takes everything queued for
   * it.
   */
  private isForThisWorkspace(operation: QueuedOperation): boolean {
    const signedInTo = tokenWorkspaceId();
    return signedInTo === undefined || this.workspaceOf(operation) === signedInTo;
  }

  /** Drop everything queued for a workspace, and wait until storage has too (DSK-320). */
  async discardWorkspace(workspaceId: string): Promise<void> {
    for (const operation of this.queue.getAll()) {
      if (this.workspaceOf(operation) === workspaceId) this.queue.remove(operation.id);
    }
    await this.whenPersisted();
  }

  /**
   * The body of a document's queued save, if one is waiting (DSK-282): the last
   * copy of its work when a document left this window before its saves were
   * dealt with. It's the REST body, so pages created offline in a shared
   * document carry no text (`serializeDocForRest`); prefer any other copy.
   */
  pendingDocument(documentId: string): DiagramDocument | undefined {
    const operation = this.queue.getByDocumentId(documentId);
    return operation?.type === 'save' ? operation.document : undefined;
  }

  /**
   * Record each processed operation's outcome on its document. A failed one
   * that's no longer queued was dealt with while it replayed (its work kept
   * elsewhere and its saves dropped, DSK-282), so it isn't failing to sync.
   */
  private recordResults(results: ProcessResult[]): void {
    const registry = useDocumentRegistry.getState();
    const queued = new Set(this.queue.getAll().map((operation) => operation.id));
    for (const result of results) {
      if (result.success) {
        if (result.operation.type === 'save') {
          registry.setSyncState(result.operation.documentId, 'synced');
          registry.resetPendingChanges(result.operation.documentId);
        }
      } else if (queued.has(result.operation.id) && !this.provider?.isLive?.(result.operation.documentId)) {
        // A live document marked so would be saved whole from its next edit on.
        registry.setSyncState(result.operation.documentId, 'error');
      }
    }
  }

  /**
   * Get pending operation count.
   */
  getPendingCount(): number {
    return this.state.pendingCount;
  }

  /**
   * Get current state.
   */
  getState(): SyncManagerState {
    return { ...this.state };
  }

  // ============ Sync Processing ============

  /**
   * Process all queued operations.
   */
  async processQueue(): Promise<ProcessResult[]> {
    if (!this.provider || !this.provider.isReady()) {
      // Not an error or an outage: the provider isn't ready yet (no token / auth
      // still settling). The queue is durable and replays once auth completes
      // (JP-123). Logged at debug to avoid reading like a connection failure.
      console.debug('[SyncStateManager] Provider not ready — deferring queue replay until authenticated');
      return [];
    }

    if (this.state.syncing) {
      console.log('[SyncStateManager] Already syncing');
      return [];
    }

    this.state.syncing = true;
    this.state.lastError = null;
    this.options.onSyncStart();

    console.log('[SyncStateManager] Processing queue...');

    try {
      const results = await this.queue.processAll(
        async (operation) => {
          await this.processOperation(operation);
        },
        this.options.maxRetries,
        (operation) => this.isForThisWorkspace(operation)
      );

      // Update registry states for processed documents
      this.recordResults(results);

      this.state.lastSyncAt = Date.now();
      this.state.syncing = false;

      console.log('[SyncStateManager] Processed', results.length, 'operations');
      this.options.onSyncComplete(results);

      return results;
    } catch (e) {
      const error = e instanceof Error ? e.message : 'Sync failed';
      this.state.lastError = error;
      this.state.syncing = false;
      this.options.onError(error);

      console.error('[SyncStateManager] Sync error:', error);
      return [];
    }
  }

  /**
   * Process queued operations for a specific host.
   */
  async processQueueForHost(relayId: string): Promise<ProcessResult[]> {
    if (!this.provider || !this.provider.isReady()) {
      // See processQueue(): a deferral, not a failure — replays once authenticated (JP-123).
      console.debug('[SyncStateManager] Provider not ready — deferring queue replay until authenticated');
      return [];
    }

    if (this.state.syncing) {
      console.log('[SyncStateManager] Already syncing');
      return [];
    }

    this.state.syncing = true;
    this.state.lastError = null;
    this.options.onSyncStart();

    console.log('[SyncStateManager] Processing queue for host:', relayId);

    try {
      const results = await this.queue.processForHost(
        relayId,
        async (operation) => {
          await this.processOperation(operation);
        },
        this.options.maxRetries,
        (operation) => this.isForThisWorkspace(operation)
      );

      // Update registry states
      this.recordResults(results);

      this.state.lastSyncAt = Date.now();
      this.state.syncing = false;

      console.log('[SyncStateManager] Processed', results.length, 'operations for host');
      this.options.onSyncComplete(results);

      return results;
    } catch (e) {
      const error = e instanceof Error ? e.message : 'Sync failed';
      this.state.lastError = error;
      this.state.syncing = false;
      this.options.onError(error);

      console.error('[SyncStateManager] Sync error:', error);
      return [];
    }
  }

  /**
   * Process a single operation via the provider.
   */
  private async processOperation(operation: QueuedOperation): Promise<void> {
    if (!this.provider) {
      throw new Error('No provider available');
    }
    // Asked again: the workspace may have been switched since the run began.
    if (!this.isForThisWorkspace(operation)) {
      throw new Error('Another workspace is signed in to');
    }

    if (operation.type === 'save') {
      await this.provider.saveDocument(operation.document);
    } else if (operation.type === 'delete') {
      await this.provider.deleteDocument(operation.documentId);
    }
  }

  // ============ Connection Handling ============

  /**
   * Handle connection status changes.
   */
  private handleConnectionChange(status: ConnectionStatus, prevStatus: ConnectionStatus): void {
    console.log('[SyncStateManager] Connection changed:', prevStatus, '->', status);

    if (status === 'authenticated' && prevStatus !== 'authenticated') {
      // Connection restored. Replay only the entries queued for the relay we
      // actually reconnected to — never flush another relay's queue through
      // this connection (JP-117).
      if (this.options.autoProcessOnReconnect && !this.queue.isEmpty()) {
        const relayId = useConnectionStore.getState().host?.address;
        if (relayId) {
          console.log('[SyncStateManager] Connection restored, processing queue for host:', relayId);
          this.processQueueForHost(relayId).catch((e) => {
            console.error('[SyncStateManager] Auto-process failed:', e);
          });
        }
      }
    }

    if (status === 'disconnected' && prevStatus === 'authenticated' && this.sessionKeepingLeaves === 0) {
      // Connection lost - convert remote documents to cached
      this.handleDisconnection();
    }
  }

  /**
   * Run `leave`, which closes a shared document's socket while the workspace
   * session carries on over REST (DSK-308). The socket reports
   * "disconnected", which otherwise means the workspace went offline: every
   * workspace document became an offline copy until a reload, and their
   * Trash only removed the offline copy, while it said it moved them to the
   * Trash. Leaving keeps the document list (JP-190), and it stays live.
   * `leave` must be synchronous: only what it does before returning is
   * covered.
   */
  keepingWorkspaceSession(leave: () => void): void {
    this.sessionKeepingLeaves += 1;
    try {
      leave();
    } finally {
      this.sessionKeepingLeaves -= 1;
    }
  }

  /**
   * Handle disconnection - convert remote docs to cached state.
   */
  private handleDisconnection(): void {
    const registry = useDocumentRegistry.getState();
    const relayId = useConnectionStore.getState().host?.address;

    if (!relayId) return;

    // Get all remote documents for this host
    const remoteDocs = registry.getRemoteDocuments(relayId);

    // Convert to cached state
    for (const doc of remoteDocs) {
      registry.convertToCached(doc.id);
    }

    console.log('[SyncStateManager] Converted', remoteDocs.length, 'documents to cached state');
  }

  // ============ Persistence ============

  /**
   * Persist the queue as it is when the write runs. Writes are chained, so
   * two quick changes can't interleave.
   */
  private persistQueue(): Promise<void> {
    this.persistChain = this.persistChain
      .then(() => this.writeQueue())
      .catch((e) => {
        // A failed write mustn't stop the ones after it.
        console.error('[SyncStateManager] Queue write failed:', e);
      });
    return this.persistChain;
  }

  /** Resolves once every storage write asked for so far has finished. */
  whenPersisted(): Promise<void> {
    return this.persistChain;
  }

  /**
   * Make storage match the queue. Operations that left it (replayed, replaced
   * by a newer save of their document, or dropped as refused for good) are
   * deleted. Storage was only ever added to, so every operation ever queued
   * was loaded and replayed again on every start (DSK-282): a dead save was
   * refused again, and a save that had synced was sent again, over whatever
   * the document had become since.
   */
  private async writeQueue(): Promise<void> {
    const operations = this.queue.toJSON();
    const current = new Set(operations.map((operation) => operation.id));
    const gone = [...this.persistedIds].filter((id) => !current.has(id));
    if (gone.length > 0) {
      const removed = await this.storage.removeAll(gone);
      if (removed.success) {
        for (const id of gone) this.persistedIds.delete(id);
      } else {
        // Kept in `persistedIds`, so the next write tries again.
        console.error('[SyncStateManager] Failed to remove finished operations:', removed.error);
      }
    }
    if (operations.length === 0) return;
    const result = await this.storage.saveAll(operations);
    if (!result.success) {
      console.error('[SyncStateManager] Failed to persist queue:', result.error);
      return;
    }
    for (const id of current) this.persistedIds.add(id);
  }

  /**
   * Clear persisted queue.
   */
  async clearPersistedQueue(): Promise<void> {
    await this.storage.clearAll();
    this.persistedIds.clear();
  }
}

/**
 * Each document's newest operation. A newer save replaces an older one in the
 * queue, so only one per document should ever be stored; older ones are left
 * over from before storage deleted what left the queue (DSK-282).
 */
export function newestPerDocument(operations: QueuedOperation[]): QueuedOperation[] {
  const newest = new Map<string, QueuedOperation>();
  for (const operation of operations) {
    const held = newest.get(operation.documentId);
    if (!held || operation.timestamp >= held.timestamp) newest.set(operation.documentId, operation);
  }
  return operations.filter((operation) => newest.get(operation.documentId) === operation);
}

// ============ Singleton Instance ============

/** Global sync state manager instance */
let managerInstance: SyncStateManager | null = null;

/**
 * Get the global sync state manager instance.
 */
export function getSyncStateManager(options?: SyncStateManagerOptions): SyncStateManager {
  if (!managerInstance) {
    managerInstance = new SyncStateManager(options);
  }
  return managerInstance;
}

/**
 * Reset the manager instance (for testing).
 */
export function resetSyncStateManager(): void {
  if (managerInstance) {
    managerInstance.destroy();
  }
  managerInstance = null;
}

export default SyncStateManager;
