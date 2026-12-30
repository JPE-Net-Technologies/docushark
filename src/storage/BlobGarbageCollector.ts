import type { BlobStorage } from './BlobStorage';
import type { BlobMetadata, GCStats } from './BlobTypes';
import { usePersistenceStore } from '../store/persistenceStore';
import { loadDocumentFromStorage } from '../store/persistenceStore';
import { RelayDocumentCache } from './RelayDocumentCache';
import { getTrashedBlobReferences, isInTrash } from './TrashStorage';

/**
 * Options for garbage collection.
 */
export interface GCOptions {
  /** Include icons (SVG files) in garbage collection. Default: false */
  includeIcons?: boolean;
}

/**
 * Extended options for incremental garbage collection.
 */
export interface IncrementalGCOptions extends GCOptions {
  /**
   * Progress callback invoked during GC.
   * @param phase - Current phase ('scanning' | 'deleting')
   * @param current - Current item index (0-based)
   * @param total - Total items in this phase
   */
  onProgress?: (phase: 'scanning' | 'deleting', current: number, total: number) => void;

  /** Batch size for deletions. Default: 10 */
  deleteBatchSize?: number;

  /** Delete nothing but these, when unused. */
  only?: ReadonlySet<string>;
}

/**
 * Cached reference data for a document, keyed by document ID.
 */
interface CachedDocumentRefs {
  /** Blob IDs referenced by this document */
  blobIds: string[];
  /** Document modifiedAt timestamp when cache was built */
  modifiedAt: number;
}

/** A file's id, its content's hash, wherever it's written. */
const FILE_ID = /[0-9a-f]{64}/g;

/**
 * The keys of what uses files in localStorage: stored documents, the Trash's,
 * the PDF defaults (their logo), and the files of copies that went to make
 * room (DSK-315, `KEPT_FILES_KEY`).
 */
const USES_FILES = /^docushark-((trash-)?doc-|pdf-export$|kept-files$)/;

/** How many times files are arriving now, and have arrived. */
const arrivals = { now: 0, done: 0 };
/** Settled once the files being deleted right now are gone. */
let deletion: Promise<unknown> = Promise.resolve();

/**
 * Do something that brings in files before what uses them, such as a backup's
 * before its documents. Until it's done nothing is an orphan: those would look
 * unused, and emptying the Trash meanwhile deleted them. A clean-up that's
 * deleting already stops, as what it found can be among them.
 */
export async function whileFilesArrive<T>(work: () => Promise<T>): Promise<T> {
  arrivals.now += 1;
  try {
    await deletion;
    return await work();
  } finally {
    arrivals.now -= 1;
    arrivals.done += 1;
  }
}

/**
 * Check if a blob is an icon (SVG file).
 */
function isIconBlob(blob: BlobMetadata): boolean {
  return blob.type === 'image/svg+xml';
}

/**
 * Garbage collector for orphaned blobs.
 *
 * Identifies and deletes blobs that are no longer referenced by any document.
 * Uses mark-and-sweep algorithm:
 * 1. Scan all documents and collect referenced blob IDs (mark): the ones in
 *    localStorage, the Trash, and workspace documents saved for offline use.
 *    Shapes saved to a library and PDF logos count too
 * 2. Find blobs not in the reference set (orphans)
 * 3. Delete orphaned blobs (sweep)
 *
 * When the documents can't be read, nothing is an orphan (DSK-310): a file not
 * counted yet would look unused, and a personal document's exist nowhere else.
 *
 * Supports incremental mode with a reference cache that skips unchanged
 * documents based on their modifiedAt timestamp, reducing O(n*m) to O(k*m)
 * where k is the number of changed documents.
 *
 * By default, icons (SVG files) are preserved to avoid accidentally deleting
 * user-uploaded icons. Use `includeIcons: true` to also clean up unused icons.
 *
 * Usage:
 * ```typescript
 * // Clean images only (default)
 * const stats = await blobGC.collectGarbage();
 *
 * // Clean both images and icons
 * const stats = await blobGC.collectGarbage({ includeIcons: true });
 *
 * // Incremental GC with progress reporting
 * const stats = await blobGC.collectGarbageIncremental({
 *   onProgress: (phase, current, total) => console.log(`${phase}: ${current}/${total}`),
 * });
 * ```
 */
export class BlobGarbageCollector {
  /** Cache of document references, keyed by document ID */
  private refCache = new Map<string, CachedDocumentRefs>();

  constructor(private storage: BlobStorage) {}

  /**
   * Collect garbage blobs not referenced by any document.
   *
   * This is a potentially expensive operation that scans all documents.
   * Run during idle time or when user explicitly requests cleanup.
   *
   * @param options - GC options (includeIcons defaults to false)
   * @returns Statistics about the cleanup operation
   */
  async collectGarbage(options: GCOptions = {}): Promise<GCStats> {
    const { includeIcons = false } = options;
    const startTime = Date.now();

    const orphans = await this.findOrphans(() => this.getAllDocumentReferences(), includeIcons);

    const deleted = await this.deleteFiles(orphans, 1);
    return { ...deleted, durationMs: Date.now() - startTime };
  }

  /**
   * Incremental garbage collection that caches document references.
   *
   * Only re-scans documents that have changed since the last GC run,
   * making repeated runs much faster for large document stores.
   * Also supports progress reporting and batched deletions.
   *
   * @param options - Incremental GC options
   * @returns Statistics about the cleanup operation
   */
  async collectGarbageIncremental(options: IncrementalGCOptions = {}): Promise<GCStats> {
    const { includeIcons = false, onProgress, deleteBatchSize = 10, only } = options;
    const startTime = Date.now();

    // Get all document references using incremental cache
    const orphans = (
      await this.findOrphans(() => this.getAllDocumentReferencesIncremental(onProgress), includeIcons)
    ).filter((blob) => !only || only.has(blob.id));

    const deleted = await this.deleteFiles(orphans, deleteBatchSize, onProgress);
    return { ...deleted, durationMs: Date.now() - startTime };
  }

  /** Delete these, so many at a time, until files arrive: see {@link whileFilesArrive}. */
  private async deleteFiles(
    files: BlobMetadata[],
    batchSize: number,
    onProgress?: IncrementalGCOptions['onProgress'],
  ): Promise<Pick<GCStats, 'blobsDeleted' | 'bytesFreed'>> {
    const deleted = { blobsDeleted: 0, bytesFreed: 0 };
    for (let i = 0; i < files.length && arrivals.now === 0; i += batchSize) {
      const batch = Promise.all(
        files.slice(i, i + batchSize).map(async (file) => {
          try {
            await this.storage.deleteBlob(file.id);
            deleted.blobsDeleted += 1;
            deleted.bytesFreed += file.size;
          } catch (error) {
            console.error('Failed to delete orphaned blob:', file.id, error);
          }
        }),
      );
      deletion = Promise.all([deletion, batch]).then(() => undefined);
      await batch;
      onProgress?.('deleting', Math.min(i + batchSize, files.length), files.length);
    }
    return deleted;
  }

  /**
   * Get list of orphaned blobs without deleting them.
   *
   * Useful for showing preview in Storage Manager UI before cleanup.
   *
   * @param options - GC options (includeIcons defaults to false)
   * @returns Array of orphaned blob metadata
   */
  async getOrphanedBlobs(options: GCOptions = {}): Promise<BlobMetadata[]> {
    const { includeIcons = false } = options;
    return this.findOrphans(() => this.getAllDocumentReferences(), includeIcons);
  }

  /** The stored files not in `referenced`, icons aside unless asked for. None when `referenced` is unknown. */
  private async findOrphans(references: () => Promise<Set<string> | null>, includeIcons: boolean): Promise<BlobMetadata[]> {
    const before = arrivals.done;
    const referenced = await references();
    if (!referenced) return [];
    const allBlobs = await this.storage.listAllBlobs();
    // Some of these may have come since the documents were read, or before their own.
    if (arrivals.now > 0 || arrivals.done !== before) return [];
    return allBlobs.filter((blob) => !referenced.has(blob.id) && (includeIcons || !isIconBlob(blob)));
  }

  /**
   * What else is in use here. Read fresh each run; throws when some of it can't
   * be.
   * - The Trash (JP-291): the sweep mustn't reclaim its files from under it.
   * - Workspace documents saved for offline use (DSK-310).
   * - Every stored document, found by its key and read as text. This tab's list
   *   misses one another tab made, a damaged one can't be parsed, and a PDF's
   *   logo isn't among a document's references.
   * - The PDF defaults' logo, and the shapes saved to a library.
   * - The files of stored copies that went to make room (DSK-315): they may
   *   not have reached the workspace yet.
   */
  private async addReferencesElsewhere(references: Set<string>): Promise<void> {
    getTrashedBlobReferences().forEach((id) => references.add(id));
    const offline = await RelayDocumentCache.blobReferences();
    if (!offline) throw new Error('the offline copies could not be read');
    offline.forEach((id) => references.add(id));

    const texts = (await this.storage.listAllShapeItems()).map((item) => JSON.stringify(item.shapeData) ?? '');
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      // A document whose time in the Trash ran out can be left in storage, listed nowhere.
      const trashed = key.match(/^docushark-trash-doc-(.*)/)?.[1];
      if (trashed !== undefined && !isInTrash(trashed)) continue;
      if (USES_FILES.test(key)) texts.push(localStorage.getItem(key) ?? '');
    }
    for (const text of texts) text.match(FILE_ID)?.forEach((id) => references.add(id));
  }

  /**
   * Get total size of orphaned blobs in bytes.
   *
   * @param options - GC options (includeIcons defaults to false)
   * @returns Total bytes that can be freed
   */
  async getOrphanedSize(options: GCOptions = {}): Promise<number> {
    const orphans = await this.getOrphanedBlobs(options);
    return orphans.reduce((total, blob) => total + blob.size, 0);
  }

  /**
   * Clear the internal reference cache.
   * Call this when you want to force a full rescan.
   */
  clearCache(): void {
    this.refCache.clear();
  }

  /**
   * Get the number of cached document entries.
   * Useful for diagnostics.
   */
  getCacheSize(): number {
    return this.refCache.size;
  }

  /**
   * Scan all documents and collect blob references.
   *
   * This reads all documents from localStorage and extracts their blobReferences arrays.
   *
   * @returns Set of all referenced blob IDs, or null when they can't all be read
   */
  private async getAllDocumentReferences(): Promise<Set<string> | null> {
    const references = new Set<string>();

    try {
      // Get all document IDs from persistence store
      const persistenceStore = usePersistenceStore.getState();
      const allDocuments = persistenceStore.getDocumentList();

      // Load each document and collect blob references
      for (const docMeta of allDocuments) {
        try {
          const doc = loadDocumentFromStorage(docMeta.id);
          if (doc?.blobReferences) {
            doc.blobReferences.forEach((id) => references.add(id));
          }
        } catch (error) {
          console.error('Failed to load document for GC:', docMeta.id, error);
          // Continue with other documents
        }
      }

      await this.addReferencesElsewhere(references);
    } catch (error) {
      console.error('Failed to get document references; nothing is cleaned up:', error);
      return null;
    }

    return references;
  }

  /**
   * Incremental document reference scanning.
   *
   * Uses a cache keyed by document ID and modifiedAt timestamp.
   * Only re-loads documents whose modifiedAt has changed.
   * Removes cache entries for deleted documents.
   *
   * @param onProgress - Optional progress callback
   * @returns Set of all referenced blob IDs, or null when they can't all be read
   */
  private async getAllDocumentReferencesIncremental(
    onProgress?: (phase: 'scanning' | 'deleting', current: number, total: number) => void
  ): Promise<Set<string> | null> {
    const references = new Set<string>();

    try {
      const persistenceStore = usePersistenceStore.getState();
      const allDocuments = persistenceStore.getDocumentList();
      const currentDocIds = new Set<string>();

      for (let i = 0; i < allDocuments.length; i++) {
        const docMeta = allDocuments[i]!;
        currentDocIds.add(docMeta.id);

        // Check if cache is still valid
        const cached = this.refCache.get(docMeta.id);
        if (cached && cached.modifiedAt === docMeta.modifiedAt) {
          // Cache hit — use cached references
          cached.blobIds.forEach((id) => references.add(id));
        } else {
          // Cache miss — load and scan document
          try {
            const doc = loadDocumentFromStorage(docMeta.id);
            const blobIds = doc?.blobReferences ?? [];

            // Update cache
            this.refCache.set(docMeta.id, {
              blobIds: [...blobIds],
              modifiedAt: docMeta.modifiedAt,
            });

            blobIds.forEach((id) => references.add(id));
          } catch (error) {
            console.error('Failed to load document for GC:', docMeta.id, error);
          }
        }

        if (onProgress) {
          onProgress('scanning', i + 1, allDocuments.length);
        }
      }

      // Evict cache entries for deleted documents
      for (const cachedId of this.refCache.keys()) {
        if (!currentDocIds.has(cachedId)) {
          this.refCache.delete(cachedId);
        }
      }

      await this.addReferencesElsewhere(references);
    } catch (error) {
      console.error('Failed to get document references; nothing is cleaned up:', error);
      return null;
    }

    return references;
  }
}
