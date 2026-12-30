/**
 * Document Transfer Service
 *
 * Provides atomic document transfers between personal and relay storage.
 * Uses a two-phase commit pattern to prevent orphaned or inconsistent documents.
 *
 * The transfer process:
 * 1. PREPARE phase: Validate preconditions, create backup state
 * 2. EXECUTE phase: Perform the actual transfer operations
 * 3. COMMIT/ROLLBACK: Finalize or revert based on success
 *
 * This ensures that a document is never lost during transfer, even if
 * the operation is interrupted (e.g., network failure, app crash).
 *
 * A move to Personal changes nothing until its last step. The personal copy has
 * an id of its own. It's stored and read back first, then the workspace deletes
 * the document. A move that fails has only that copy to remove, which works on
 * a full device too, and there are never two documents under one id.
 *
 * Phase 14.9.2 - Data Integrity Improvements
 */

import type { DiagramDocument, DocumentMetadata } from '../types/Document';
import { AssetUploadError, MoveStoppedError, TransferTimeoutError, transferErrorCode, wasAnswered, type TransferErrorCode } from './transferErrors';
import { nanoid } from 'nanoid';
import { collectBlobReferences } from '../storage/AssetBundler';
import { recordableName } from '../utils/recordableName';
import { getDocumentMetadata } from '../types/Document';

// ============ Types ============

/** Transfer direction */
export type TransferDirection = 'to-relay' | 'to-personal';

/** Transfer state for tracking in-progress transfers */
export type TransferState = 
  | 'idle'
  | 'preparing'
  | 'prepared'
  | 'executing'
  | 'committing'
  | 'committed'
  | 'rolling-back'
  | 'rolled-back'
  | 'failed';

/** Transfer operation record for recovery */
export interface TransferRecord {
  /** Unique transfer ID */
  id: string;
  /** Document being transferred */
  documentId: string;
  /** Direction of transfer */
  direction: TransferDirection;
  /** Current state of transfer */
  state: TransferState;
  /** Original document snapshot (for rollback). None for a move to Personal, which leaves it alone. */
  originalDocument?: DiagramDocument;
  /**
   * A move to the workspace: the one it was sent to, for as long as that can have
   * taken it. Null before, and once it has said that it didn't.
   */
  sentTo?: string | null;
  /** The tab that runs it holds the lock for as long as it does. The DocuShark of before takes none. */
  isLocked?: boolean;
  /** The personal copy a move to Personal makes. */
  personalId?: string;
  /** Timestamp when transfer started */
  startedAt: number;
  /** Timestamp when transfer completed (success or failure) */
  completedAt?: number;
  /** Error message if failed */
  error?: string;
  /** Why it failed, carried into the rollback's result (DSK-33). */
  code?: TransferErrorCode;
}

/** Transfer result */
export interface TransferResult {
  success: boolean;
  /** The transferred document (with updated fields) */
  document?: DiagramDocument;
  /** Error message if failed */
  error?: string;
  /**
   * Why it failed, when the cause is known (DSK-33): read from the relay's
   * status and error code, or the kind of error, never from the message text.
   */
  code?: TransferErrorCode;
  /** Whether rollback was performed */
  rolledBack?: boolean;
  /**
   * A move to Personal whose end isn't known: the workspace never said whether
   * it deleted the document. `document` is the personal copy, which stays.
   */
  unsettled?: boolean;
  /**
   * JP-375: the relay refused the upload because this id is tombstoned
   * (deleted, or restored under a new id). The caller should prompt the user to
   * either restore the original (retry with `overrideTombstone`) or upload a
   * fresh copy under a new id — never a silent failure.
   */
  tombstoned?: boolean;
}

/** Transfer options */
export interface TransferOptions {
  /** Callback for progress updates */
  onProgress?: (state: TransferState) => void;
  /** How long the relay gets to delete a document that moves to Personal (ms, default: 30000) */
  timeout?: number;
  /**
   * JP-375: deliberately resurrect a tombstoned id on the relay (the explicit
   * "restore the original" choice after a tombstone prompt). Owner/admin-gated
   * server-side.
   */
  overrideTombstone?: boolean;
}

/** Dependencies for transfer service */
export interface TransferServiceDeps {
  /** Load document from local storage */
  loadDocument: (id: string) => DiagramDocument | null;
  /** Save document to local storage */
  saveDocument: (doc: DiagramDocument) => void;
  /** Get current user info */
  getCurrentUser: () => { id: string; displayName: string } | null;
  /** Save to relay host (JP-375: `overrideTombstone` resurrects a deleted id). */
  saveToHost: (doc: DiagramDocument, opts?: { overrideTombstone?: boolean }) => Promise<void>;
  /** Remove a document from local storage, and from the store's list */
  removeDocument: (id: string) => void;
  /** A personal document that isn't moved after all: store it, and list it, as one. If it's open, it stays that. */
  restorePersonal: (doc: DiagramDocument) => void;
  /** The workspace that's signed in to. */
  workspace: () => string;
  /** Delete from the relay host alone what a move put there. Nothing changes on this device. */
  takeBackFromHost: (docId: string) => Promise<void>;
  /** Have a personal document go on under another id, open if it was. */
  goOnUnderAnotherId: (docId: string) => void;
  /** Open a relay document, if it isn't open. */
  openDocument: (docId: string) => Promise<void>;
  /** The open relay document with everything there is of it, once that's here. Whatever follows at once has the latest. */
  takeWhole: (docId: string) => Promise<DiagramDocument>;
  /** Delete from relay host, and what this device keeps for it. One that is gone already counts as deleted. */
  deleteFromHost: (docId: string) => Promise<void>;
  /** Whether the relay still has a document. Null when it doesn't say. */
  isOnHost: (docId: string) => Promise<boolean | null>;
  /** Check if authenticated with host */
  isAuthenticated: () => boolean;
  /** Update metadata in store */
  updateMetadata: (docId: string, metadata: DocumentMetadata) => void;
  /**
   * Ensure every blob the document references is present in local storage
   * (downloading any missing). Resolves true only when all are local. Gates the
   * relay→personal delete so the move never orphans blobs that lived only on the
   * relay. Optional: when absent the check is skipped (e.g. tests / no blob sync).
   */
  ensureBlobsAvailableLocally?: (doc: DiagramDocument) => Promise<boolean>;
}

// ============ Constants ============

export const TRANSFER_STORAGE_KEY = 'docushark-pending-transfer';
/** Held by the tab that runs a transfer. One that's closed lets go of it. */
const TRANSFER_LOCK = 'docushark-transfer';
/** Not every webview has them. */
const locks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.locks);
const DEFAULT_TIMEOUT = 30000;
/** How long after a delete that may have worked the relay is asked again. */
const DELETE_AGAIN_AFTER = 3000;
/** How long the relay gets to say whether it has a document. */
const HOST_ANSWERS_WITHIN = 10000;

/**
 * JP-375: detect the relay's 410 Gone — the doc id is tombstoned (deleted, or
 * restored under a new id). Structural check so the service stays decoupled from
 * the relay client's `RelayError` class.
 */
function isTombstonedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    (error as { status?: unknown }).status === 410
  );
}

/** The files a document refers to, to compare. */
function filesOf(doc: DiagramDocument): string {
  return collectBlobReferences(doc).sort().join();
}

/** The document as a personal one, under an id of its own, without the workspace's marks. */
function asPersonal(doc: DiagramDocument, id: string): DiagramDocument {
  const personal: DiagramDocument = { ...doc, id, isRelayDocument: false, modifiedAt: Date.now() };
  delete personal.ownerId;
  delete personal.ownerName;
  delete personal.lockedBy;
  delete personal.lockedByName;
  delete personal.lockedAt;
  delete personal.sharedWith;
  delete personal.lastModifiedBy;
  delete personal.lastModifiedByName;
  delete personal.serverVersion;
  // A workspace collection can't hold a personal doc (JP-366) — the demoted
  // copy must not carry the workspace's membership stamp. Tags stay: they're
  // document content, not scope-bound membership (JP-388).
  delete personal.collectionId;
  return personal;
}

// ============ Transfer Service ============

/**
 * Service for atomic document transfers.
 *
 * Usage:
 * ```typescript
 * const service = new DocumentTransferService(deps);
 *
 * // Transfer to relay
 * const result = await service.transferToRelay('doc-123');
 *
 * // Transfer to personal
 * const result = await service.transferToPersonal('doc-456');
 *
 * // Recover interrupted transfer on startup
 * await service.recoverPendingTransfer();
 * ```
 */
export class DocumentTransferService {
  private deps: TransferServiceDeps;
  private currentTransfer: TransferRecord | null = null;

  constructor(deps: TransferServiceDeps) {
    this.deps = deps;
  }

  /**
   * Transfer a personal document to relay storage.
   */
  async transferToRelay(
    docId: string,
    options: TransferOptions = {}
  ): Promise<TransferResult> {
    return this.executeTransfer(docId, 'to-relay', options);
  }

  /**
   * Transfer a relay document to personal storage.
   */
  async transferToPersonal(
    docId: string,
    options: TransferOptions = {}
  ): Promise<TransferResult> {
    return this.executeTransfer(docId, 'to-personal', options);
  }

  /** The transfer that's noted as running. It's this tab's own, another one's, or one that was interrupted. */
  noted(): Pick<TransferRecord, 'documentId' | 'direction' | 'sentTo' | 'isLocked'> | null {
    return this.loadPendingTransfer();
  }

  /**
   * Check for and recover any interrupted transfers.
   * Call this on application startup. One that another tab runs isn't interrupted:
   * this waits for it to end there, and it is if that tab is closed first.
   */
  async recoverPendingTransfer(): Promise<TransferResult | null> {
    if (!this.loadPendingTransfer()) return null;
    return locks() ? locks()!.request(TRANSFER_LOCK, () => this.recover()) : this.recover();
  }

  private async recover(): Promise<TransferResult | null> {
    const record = this.loadPendingTransfer();
    if (!record) {
      return null;
    }

    console.log('[TransferService] Found pending transfer:', record.id, record.state);

    // Nothing says whether the workspace deleted the document, so the personal
    // copy stays, if it was stored.
    if (record.personalId !== undefined) {
      this.clearPendingTransfer();
      const personal = this.deps.loadDocument(record.personalId);
      if (!personal) return null;
      this.deps.updateMetadata(personal.id, getDocumentMetadata(personal));
      return { success: false, unsettled: true, document: personal };
    }

    // Determine recovery action based on state
    switch (record.state) {
      case 'preparing':
      case 'prepared':
        // Never started execution - just clean up
        this.clearPendingTransfer();
        return { success: true, ...(record.originalDocument ? { document: record.originalDocument } : {}) };

      case 'executing':
      case 'committing':
        // Was in progress - attempt rollback
        console.log('[TransferService] Rolling back interrupted transfer');
        return this.rollback(record);

      case 'rolling-back':
        // Rollback was interrupted - try again
        return this.rollback(record);

      case 'committed':
      case 'rolled-back':
      case 'failed':
        // Already completed - just clean up
        this.clearPendingTransfer();
        return null;

      default:
        this.clearPendingTransfer();
        return null;
    }
  }

  /**
   * Get the current transfer state (if any).
   */
  getCurrentTransfer(): TransferRecord | null {
    return this.currentTransfer;
  }

  /**
   * Check if a transfer is in progress.
   */
  isTransferInProgress(): boolean {
    return this.currentTransfer !== null &&
      !['idle', 'committed', 'rolled-back', 'failed'].includes(this.currentTransfer.state);
  }

  // ============ Internal Methods ============

  /**
   * One transfer at a time, in all tabs together: there's one record of what to
   * do should the app close meanwhile.
   */
  private async executeTransfer(
    docId: string,
    direction: TransferDirection,
    options: TransferOptions
  ): Promise<TransferResult> {
    const another: TransferResult = { success: false, error: 'Another transfer is in progress' };
    if (this.isTransferInProgress()) return another;
    const run = () => this.runTransfer(docId, direction, options);
    return locks() ? locks()!.request(TRANSFER_LOCK, { ifAvailable: true }, (lock) => (lock ? run() : another)) : run();
  }

  /**
   * Execute a transfer with two-phase commit.
   */
  private async runTransfer(
    docId: string,
    direction: TransferDirection,
    options: TransferOptions
  ): Promise<TransferResult> {
    const {
      onProgress,
      timeout = DEFAULT_TIMEOUT,
      overrideTombstone = false,
    } = options;

    // PHASE 1: PREPARE
    onProgress?.('preparing');
    
    const prepareResult = this.prepare(docId, direction);
    if (!prepareResult.success) {
      return prepareResult;
    }

    const record = this.currentTransfer!;
    onProgress?.('prepared');

    // PHASE 2: EXECUTE
    onProgress?.('executing');
    this.updateTransferState('executing');

    try {
      const executeResult = await this.execute(record, timeout, overrideTombstone);
      if (record.direction === 'to-personal' && (executeResult.success || executeResult.unsettled)) {
        // The personal copy may be the only one now. Whatever fails from here
        // on, nothing takes it back.
        delete record.personalId;
        this.clearPendingTransfer();
        this.currentTransfer = null;
        onProgress?.(executeResult.success ? 'committed' : 'failed');
        return executeResult;
      }
      if (!executeResult.success) {
        // Carry the reason into the record so rollback surfaces *why* (e.g. blobs
        // couldn't be secured) instead of a generic failure.
        if (executeResult.error !== undefined) record.error = executeResult.error;
        if (executeResult.code !== undefined) record.code = executeResult.code;
        onProgress?.('rolling-back');
        const rolled = await this.rollback(record);
        // JP-375: preserve the tombstoned signal through rollback so the caller
        // can prompt (restore original / upload as new copy) rather than dead-end.
        if (executeResult.tombstoned) {
          const out: TransferResult = { ...rolled, tombstoned: true };
          if (executeResult.error !== undefined) out.error = executeResult.error;
          return out;
        }
        return rolled;
      }

      // PHASE 3: COMMIT
      onProgress?.('committing');
      this.updateTransferState('committing');

      const commitResult = this.commit(record);
      onProgress?.('committed');

      return commitResult;
    } catch (error) {
      console.error('[TransferService] Transfer failed:', error);
      record.error = error instanceof Error ? error.message : 'Transfer failed';
      record.code = transferErrorCode(error);
      onProgress?.('rolling-back');
      return this.rollback(record);
    }
  }

  /**
   * PHASE 1: Prepare for transfer.
   * Validates preconditions and creates backup state.
   */
  private prepare(
    docId: string,
    direction: TransferDirection
  ): TransferResult {
    // A move to Personal reads the document itself, once it's open and in step.
    const doc = direction === 'to-relay' ? this.deps.loadDocument(docId) : null;
    if (direction === 'to-relay') {
      if (!doc) {
        return { success: false, error: `Document ${docId} not found` };
      }
      if (doc.isRelayDocument) {
        return { success: false, error: 'Document is already a relay document' };
      }
    }

    // Create transfer record with deep copy for rollback
    const record: TransferRecord = {
      id: `transfer_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      documentId: docId,
      direction,
      state: 'preparing',
      ...(doc ? { originalDocument: JSON.parse(JSON.stringify(doc)) as DiagramDocument, sentTo: null } : {}),
      isLocked: locks() !== undefined,
      startedAt: Date.now(),
    };

    // Persist for crash recovery
    this.currentTransfer = record;
    this.savePendingTransfer(record);
    this.updateTransferState('prepared');

    return { success: true };
  }

  /**
   * PHASE 2: Execute the transfer.
   * Performs the actual document updates and server sync.
   */
  private async execute(
    record: TransferRecord,
    timeout: number,
    overrideTombstone: boolean
  ): Promise<TransferResult> {
    if (record.direction === 'to-personal') return this.executeToPersonal(record, timeout);

    const doc = this.deps.loadDocument(record.documentId);
    if (!doc) {
      return { success: false, error: 'Document disappeared during transfer' };
    }
    return this.executeToRelay(record, doc, overrideTombstone);
  }

  /**
   * Execute transfer to relay. It sends the document's files first, for as long
   * as that takes: each request has a time limit of its own.
   */
  private async executeToRelay(
    record: TransferRecord,
    doc: DiagramDocument,
    overrideTombstone: boolean
  ): Promise<TransferResult> {
    if (!this.deps.isAuthenticated()) return { success: false, error: 'Not signed in', code: 'unauthorized' };
    // Get current user for ownership
    const currentUser = this.deps.getCurrentUser();
    const recordedName = recordableName(currentUser);

    // Update relay fields
    const updatedDoc: DiagramDocument = {
      ...doc,
      isRelayDocument: true,
      modifiedAt: Date.now(),
      ...(currentUser?.id !== undefined ? { 
        ownerId: currentUser.id,
        lastModifiedBy: currentUser.id,
      } : {}),
      // JP-459: only record a name that is actually a name. `currentUser.
      // displayName` falls back to `username`, which the relay sets to the
      // account id (OIDC tokens carry no username) — so this used to stamp a
      // UUID into `ownerName` and every surface dutifully displayed it. Names
      // are resolved from the workspace directory at display time; storing a
      // wrong one is worse than storing none.
      ...(recordedName ? { ownerName: recordedName, lastModifiedByName: recordedName } : {}),
    };
    // Promoting to a workspace clears local collection membership (JP-366) — never
    // carry a local `collectionId` onto the relay body, where it would dangle
    // against a collection the workspace doesn't have.
    delete updatedDoc.collectionId;

    // Save locally first
    this.deps.saveDocument(updatedDoc);

    // Sync to server
    record.sentTo = this.deps.workspace();
    this.savePendingTransfer(record);
    try {
      await this.deps.saveToHost(updatedDoc, { overrideTombstone });
    } catch (error) {
      // Without an answer to the save itself, it can have taken it.
      if (wasAnswered(error) || error instanceof AssetUploadError) record.sentTo = null;
      // JP-375: the relay tombstoned this id (deleted, or restored under a new
      // id) and refused the blind re-create with 410. Surface it as a distinct
      // outcome so the caller can prompt (restore original / upload as new copy)
      // instead of a confusing generic failure.
      if (isTombstonedError(error)) {
        return {
          success: false,
          tombstoned: true,
          code: 'deleted',
          error:
            'This document was deleted on the relay. Restore the original, or upload it as a new copy.',
        };
      }
      const message = error instanceof Error ? error.message : 'Server sync failed';
      return { success: false, error: message, code: transferErrorCode(error) };
    }

    return { success: true, document: updatedDoc };
  }

  /**
   * Execute transfer to personal: store the personal copy, then have the
   * workspace delete the document. Until that, a failure leaves the document as
   * it was. A step that fails throws, or says why.
   */
  private async executeToPersonal(record: TransferRecord, timeout: number): Promise<TransferResult> {
    await this.deps.openDocument(record.documentId);
    await this.storePersonal(record);
    const { isGone, code } = await this.deleteThere(record, timeout);
    if (isGone === false) return { success: false, code };
    const personal = this.deps.loadDocument(record.personalId!);
    return {
      ...(isGone ? { success: true } : { success: false, unsettled: true, code }),
      ...(personal ? { document: personal } : {}),
    };
  }

  /**
   * Store all there is of the document as the personal copy, in the place of an
   * earlier one, and read it back: the workspace's goes next. It stops with
   * nothing changed when any of it is missing.
   */
  private async storePersonal(record: TransferRecord): Promise<void> {
    // Its files first. Fetching them takes a while, and others may go on
    // writing meanwhile, so the copy that's kept is taken after that.
    let doc = await this.deps.takeWhole(record.documentId);
    let files: string;
    do {
      files = filesOf(doc);
      if (this.deps.ensureBlobsAvailableLocally) {
        const secured = await this.deps.ensureBlobsAvailableLocally(doc).catch((error: unknown) => {
          console.error('[TransferService] Could not download the files:', error);
          return false;
        });
        if (!secured) throw new MoveStoppedError('files_failed');
      }
      doc = await this.deps.takeWhole(record.documentId);
    } while (filesOf(doc) !== files);

    record.personalId ??= nanoid();
    const personal = asPersonal(doc, record.personalId);
    this.savePendingTransfer(record);
    try {
      this.deps.saveDocument(personal);
    } catch (error) {
      console.warn('[TransferService] No room for the personal copy:', error);
      throw new MoveStoppedError('no_room');
    }
    if (JSON.stringify(this.deps.loadDocument(personal.id)) !== JSON.stringify(personal)) {
      throw new MoveStoppedError('no_room');
    }
  }

  /**
   * Have the relay delete the document, and say whether it's gone. Null when
   * that can't be known: then the personal copy may be the only one there is,
   * and it isn't removed on a guess.
   */
  private async deleteThere(
    record: TransferRecord,
    timeout: number
  ): Promise<{ isGone: boolean | null; code: TransferErrorCode }> {
    const docId = record.documentId;
    let isUnanswered = false;
    for (let isAgain = false; ; isAgain = true) {
      try {
        await Promise.race([this.deps.deleteFromHost(docId), this.timeoutPromise(timeout, 'Server delete timed out')]);
        return { isGone: true, code: 'unknown' };
      } catch (error) {
        console.warn('[TransferService] The delete failed:', error);
        const code = transferErrorCode(error);
        // Refused, the document wasn't deleted. Not by this request: an earlier
        // one can have failed once it had deleted it.
        const isRefused = !isAgain && (code === 'forbidden' || code === 'unauthorized');
        // The relay's own answer to each: nothing is still under way, so what
        // it has now, it keeps.
        isUnanswered ||= !wasAnswered(error);
        if (!isUnanswered && (isRefused || (await this.isOnHost(docId)))) return { isGone: false, code };
        // Asked again, the relay deletes it now, or says that it's gone. What
        // was written since goes into the personal copy first. If it can't, the
        // document has to be gone: it's closed here once that's known.
        if (!isAgain) await new Promise((resolve) => setTimeout(resolve, DELETE_AGAIN_AFTER));
        const isStored = await this.storePersonal(record).then(() => true, () => false);
        if (isAgain || (!isStored && (await this.isOnHost(docId)) !== false)) return { isGone: null, code };
      }
    }
  }

  private isOnHost(docId: string): Promise<boolean | null> {
    const tooLong = new Promise<null>((resolve) => setTimeout(() => resolve(null), HOST_ANSWERS_WITHIN));
    return Promise.race([this.deps.isOnHost(docId), tooLong]);
  }

  /**
   * PHASE 3: Commit the transfer.
   * Finalizes the transfer and updates metadata.
   */
  private commit(record: TransferRecord): TransferResult {
    // The workspace has it, also if its copy here was removed meanwhile.
    const doc = this.deps.loadDocument(record.documentId);
    if (doc) this.deps.updateMetadata(record.documentId, getDocumentMetadata(doc));

    // Mark complete
    record.state = 'committed';
    record.completedAt = Date.now();
    this.clearPendingTransfer();
    this.currentTransfer = null;

    console.log('[TransferService] Transfer committed:', record.id);

    return { success: true, ...(doc ? { document: doc } : {}) };
  }

  /**
   * Rollback a failed or interrupted transfer.
   */
  private async rollback(record: TransferRecord): Promise<TransferResult> {
    this.updateTransferState('rolling-back');

    try {
      // The document itself was left alone by a move to Personal.
      if (record.personalId !== undefined) this.deps.removeDocument(record.personalId);

      if (record.originalDocument) this.deps.restorePersonal(record.originalDocument);

      // The workspace can have it by now. (An earlier version didn't note where it was sent.)
      const { sentTo = this.deps.workspace() } = record;
      if (record.direction === 'to-relay' && sentTo === this.deps.workspace() && this.deps.isAuthenticated()) {
        try {
          await this.deps.takeBackFromHost(record.documentId);
          // The workspace takes no other document with the id of one that was deleted there.
          this.deps.goOnUnderAnotherId(record.documentId);
        } catch {
          // Ignore - best effort cleanup
        }
      }

      record.state = 'rolled-back';
      record.completedAt = Date.now();
      this.clearPendingTransfer();
      this.currentTransfer = null;

      console.log('[TransferService] Transfer rolled back:', record.id);

      return {
        success: false,
        error: `${record.error ?? 'Transfer failed'} (rolled back)`,
        ...(record.code !== undefined ? { code: record.code } : {}),
        ...(record.originalDocument ? { document: record.originalDocument } : {}),
        rolledBack: true,
      };
    } catch (error) {
      record.state = 'failed';
      record.error = error instanceof Error ? error.message : 'Rollback failed';
      record.completedAt = Date.now();
      this.clearPendingTransfer();
      this.currentTransfer = null;

      console.error('[TransferService] Rollback failed:', error);

      return {
        success: false,
        error: `Transfer and rollback both failed: ${record.error}`,
        rolledBack: false,
      };
    }
  }

  // ============ Helper Methods ============

  private updateTransferState(state: TransferState): void {
    if (this.currentTransfer) {
      this.currentTransfer.state = state;
      this.savePendingTransfer(this.currentTransfer);
    }
  }

  private savePendingTransfer(record: TransferRecord): void {
    try {
      localStorage.setItem(TRANSFER_STORAGE_KEY, JSON.stringify(record));
    } catch (error) {
      console.error('[TransferService] Failed to save transfer state:', error);
    }
  }

  private loadPendingTransfer(): TransferRecord | null {
    try {
      const json = localStorage.getItem(TRANSFER_STORAGE_KEY);
      if (!json) return null;
      return JSON.parse(json) as TransferRecord;
    } catch {
      return null;
    }
  }

  private clearPendingTransfer(): void {
    try {
      localStorage.removeItem(TRANSFER_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }

  private timeoutPromise(ms: number, message: string): Promise<never> {
    return new Promise((_, reject) => {
      setTimeout(() => reject(new TransferTimeoutError(message)), ms);
    });
  }
}

// ============ Singleton Instance ============

let serviceInstance: DocumentTransferService | null = null;

/**
 * Get the global transfer service instance.
 * Must be initialized with dependencies first.
 */
export function getTransferService(): DocumentTransferService | null {
  return serviceInstance;
}

/**
 * Initialize the transfer service with dependencies.
 */
export function initTransferService(deps: TransferServiceDeps): DocumentTransferService {
  serviceInstance = new DocumentTransferService(deps);
  return serviceInstance;
}

/**
 * Reset the transfer service (for testing).
 */
export function resetTransferService(): void {
  serviceInstance = null;
}
