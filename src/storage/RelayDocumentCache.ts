/**
 * Relay Document Cache
 *
 * Persistent cache for documents loaded from a relay, to enable
 * offline access. Documents loaded while online are cached locally
 * and remain accessible when the connection is lost.
 *
 * Uses IndexedDB for large documents, with localStorage fallback
 * for metadata and small documents.
 *
 * Phase 14.9.2 — Offline Reliability. Renamed from `TeamDocumentCache`
 * in Phase 20.3 Slice B (relay extraction).
 */

import type { DiagramDocument } from '../types/Document';
import { collectBlobReferences } from './AssetBundler';

// ============ Types ============

/** Cache entry metadata */
interface CacheEntryMeta {
  /** Composite IndexedDB key: `${workspaceId}\0${docId}` (JP-370). */
  key: string;
  /** Document ID */
  id: string;
  /**
   * Workspace this document belongs to (JP-370). The cache scope key — two
   * workspaces on the same relay host must not share cache entries. Defaults to
   * `'default'` for legacy/self-host single-tenant tokens.
   */
  workspaceId: string;
  /** When the document was cached */
  cachedAt: number;
  /** Server version at time of cache (for staleness detection) */
  serverVersion?: number;
  /** Size in bytes (approximate) */
  size: number;
  /** Host address this document came from (JP-117 origin / save-routing). */
  relayId: string;
}

/** Full cache entry */
interface CacheEntry extends CacheEntryMeta {
  /** The cached document */
  document: DiagramDocument;
}

// ============ Constants ============

const DB_NAME = 'docushark-relay-cache';
// v2 (JP-370): entries are keyed by `${workspaceId}\0${docId}` instead of
// docId alone, so two workspaces served by the same relay host can't collide.
// The store is recreated on upgrade — this is a rebuildable cache (doc bodies
// refetch from the relay on next open), and the app is pre-release so there is
// no field data to migrate.
const DB_VERSION = 2;
const STORE_NAME = 'documents';
const META_STORAGE_KEY = 'docushark-relay-cache-meta';

const MAX_CACHE_SIZE = 50 * 1024 * 1024; // 50MB max cache size
const MAX_CACHE_ENTRIES = 50; // Maximum number of cached documents

/** Composite IndexedDB key for a (workspace, doc) pair. NUL separator never
 * appears in a workspace id or doc id, so the split is unambiguous. */
function cacheKey(workspaceId: string, docId: string): string {
  return `${workspaceId}\0${docId}`;
}

// ============ IndexedDB Helpers ============

let dbPromise: Promise<IDBDatabase> | null = null;

/**
 * Open the IndexedDB database.
 */
function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB not available'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onerror = () => {
      console.error('[RelayDocumentCache] Failed to open IndexedDB:', request.error);
      dbPromise = null;
      reject(request.error);
    };

    request.onsuccess = () => {
      resolve(request.result);
    };

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;

      // JP-370 (v2): documents are now keyed by the composite `key`
      // (`${workspaceId}\0${docId}`) instead of bare `id`, so two workspaces on
      // the same relay host can't collide. Recreate the store — the cache is
      // rebuildable from the relay and the app is pre-release, so dropping the
      // old docId-keyed entries is safe (they refetch on next open).
      if (db.objectStoreNames.contains(STORE_NAME)) {
        db.deleteObjectStore(STORE_NAME);
      }
      db.createObjectStore(STORE_NAME, { keyPath: 'key' });
    };
  });

  return dbPromise;
}

/**
 * Get an entry from IndexedDB by its composite key.
 */
async function getFromDB(key: string): Promise<CacheEntry | null> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(key);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result ?? null);
    });
  } catch (error) {
    console.error('[RelayDocumentCache] Failed to get from IndexedDB:', error);
    return null;
  }
}

/**
 * Put an entry in IndexedDB.
 */
async function putInDB(entry: CacheEntry): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.put(entry);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve();
    });
  } catch (error) {
    console.error('[RelayDocumentCache] Failed to put in IndexedDB:', error);
  }
}

/**
 * Delete an entry from IndexedDB.
 */
async function deleteFromDB(key: string): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.delete(key);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve();
    });
  } catch (error) {
    console.error('[RelayDocumentCache] Failed to delete from IndexedDB:', error);
  }
}

/**
 * Get all entries from IndexedDB.
 */
async function getAllFromDB(): Promise<CacheEntry[]> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.getAll();

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result ?? []);
    });
  } catch (error) {
    console.error('[RelayDocumentCache] Failed to get all from IndexedDB:', error);
    return [];
  }
}

/**
 * Clear all entries from IndexedDB.
 */
async function clearDB(): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.clear();

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve();
    });
  } catch (error) {
    console.error('[RelayDocumentCache] Failed to clear IndexedDB:', error);
  }
}

// ============ Metadata Management ============

/**
 * Get all cache metadata from localStorage.
 */
function getCacheMeta(): CacheEntryMeta[] {
  try {
    const json = localStorage.getItem(META_STORAGE_KEY);
    if (!json) return [];
    const parsed = JSON.parse(json) as CacheEntryMeta[];
    // JP-370: drop pre-v2 entries that predate workspace scoping (no
    // `workspaceId`/`key`) — their IndexedDB rows were dropped on the v2 store
    // recreate, so the metadata is stale. Self-heals the localStorage meta.
    return parsed.filter((m) => typeof m.workspaceId === 'string' && typeof m.key === 'string');
  } catch {
    return [];
  }
}

/**
 * Save cache metadata to localStorage.
 */
function saveCacheMeta(meta: CacheEntryMeta[]): void {
  try {
    localStorage.setItem(META_STORAGE_KEY, JSON.stringify(meta));
  } catch (error) {
    console.error('[RelayDocumentCache] Failed to save metadata:', error);
  }
}

/**
 * Update metadata for a single entry.
 */
function updateCacheMeta(entry: CacheEntryMeta): void {
  const meta = getCacheMeta();
  const index = meta.findIndex((m) => m.key === entry.key);
  if (index >= 0) {
    meta[index] = entry;
  } else {
    meta.push(entry);
  }
  saveCacheMeta(meta);
}

/**
 * Remove metadata for an entry by its composite key.
 */
function removeCacheMeta(key: string): void {
  const meta = getCacheMeta();
  const filtered = meta.filter((m) => m.key !== key);
  saveCacheMeta(filtered);
}

// ============ Public API ============

/**
 * Relay Document Cache
 *
 * Provides persistent caching of relay-backed documents for offline access.
 *
 * Usage:
 * ```typescript
 * // Cache a document after loading from server
 * await RelayDocumentCache.put(document, 'host-123');
 *
 * // Get a cached document (works offline)
 * const doc = await RelayDocumentCache.get('doc-123');
 *
 * // Check if document is cached
 * if (RelayDocumentCache.has('doc-123')) {
 *   // Can work offline
 * }
 * ```
 */
export const RelayDocumentCache = {
  /**
   * Get a cached document by workspace + id. Returns null if not cached.
   */
  async get(workspaceId: string, docId: string): Promise<DiagramDocument | null> {
    const entry = await getFromDB(cacheKey(workspaceId, docId));
    if (!entry) return null;

    // Update access time in metadata (for LRU)
    const meta: CacheEntryMeta = {
      key: entry.key,
      id: entry.id,
      workspaceId: entry.workspaceId,
      cachedAt: Date.now(), // Update to track access
      size: entry.size,
      relayId: entry.relayId,
    };
    if (entry.serverVersion !== undefined) {
      meta.serverVersion = entry.serverVersion;
    }
    updateCacheMeta(meta);

    return entry.document;
  },

  /**
   * Cache a document under a workspace.
   * Automatically handles size limits and eviction (scoped to the workspace).
   */
  async put(document: DiagramDocument, relayId: string, workspaceId: string): Promise<void> {
    const size = JSON.stringify(document).length;

    // Check if we need to evict (within this workspace's slice).
    await this.ensureSpace(workspaceId, size);

    const key = cacheKey(workspaceId, document.id);
    // JP-117: a doc's origin relay is first-set, never clobbered. If this doc
    // is already cached, keep the relay it was first seen on — caching it again
    // while connected to a different relay must not re-home it.
    const originRelayId = getCacheMeta().find((m) => m.key === key)?.relayId ?? relayId;

    const entry: CacheEntry = {
      key,
      id: document.id,
      workspaceId,
      cachedAt: Date.now(),
      size,
      relayId: originRelayId,
      document,
    };
    if (document.serverVersion !== undefined) {
      entry.serverVersion = document.serverVersion;
    }

    await putInDB(entry);

    const meta: CacheEntryMeta = {
      key: entry.key,
      id: entry.id,
      workspaceId: entry.workspaceId,
      cachedAt: entry.cachedAt,
      size: entry.size,
      relayId: entry.relayId,
    };
    if (entry.serverVersion !== undefined) {
      meta.serverVersion = entry.serverVersion;
    }
    updateCacheMeta(meta);

    console.log(`[RelayDocumentCache] Cached document: ${document.id} (${Math.round(size / 1024)}KB)`);
  },

  /**
   * Remove a document from cache.
   */
  async remove(workspaceId: string, docId: string): Promise<void> {
    const key = cacheKey(workspaceId, docId);
    await deleteFromDB(key);
    removeCacheMeta(key);
    console.log(`[RelayDocumentCache] Removed from cache: ${docId}`);
  },

  /**
   * Check if a document is cached.
   */
  has(workspaceId: string, docId: string): boolean {
    const key = cacheKey(workspaceId, docId);
    return getCacheMeta().some((m) => m.key === key);
  },

  /**
   * Get metadata for a cached document.
   */
  getMeta(workspaceId: string, docId: string): CacheEntryMeta | null {
    const key = cacheKey(workspaceId, docId);
    return getCacheMeta().find((m) => m.key === key) ?? null;
  },

  /**
   * Get all cached document IDs for a workspace.
   */
  getCachedIds(workspaceId: string): string[] {
    return getCacheMeta()
      .filter((m) => m.workspaceId === workspaceId)
      .map((m) => m.id);
  },

  /** The cached documents' metadata, every workspace's. */
  list(): CacheEntryMeta[] {
    return getCacheMeta();
  },

  /**
   * The files the cached documents refer to, every workspace's: they are in
   * use, though their documents may never have been opened here (DSK-310). One
   * document is read at a time, not all 50 MB at once. Null when the cache
   * can't be read, so clean-up doesn't take them for unused.
   */
  async blobReferences(): Promise<string[] | null> {
    if (typeof indexedDB === 'undefined') return [];
    try {
      const db = await openDB();
      return await new Promise<string[]>((resolve, reject) => {
        const references = new Set<string>();
        const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).openCursor();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return resolve([...references]);
          // A throw in here would end the transaction, and never this promise.
          try {
            const { document } = cursor.value as CacheEntry;
            if (document) collectBlobReferences(document).forEach((id) => references.add(id));
            cursor.continue();
          } catch (error) {
            reject(error);
          }
        };
      });
    } catch (error) {
      console.error('[RelayDocumentCache] Failed to read the cached documents\' files:', error);
      return null;
    }
  },

  /**
   * Clear all cached documents (every workspace).
   */
  async clearAll(): Promise<void> {
    await clearDB();
    saveCacheMeta([]);
    console.log('[RelayDocumentCache] Cleared all cached documents');
  },

  /**
   * Clear cached documents for a specific workspace (JP-370). Removing one
   * workspace never touches a sibling workspace cached on the same relay host.
   */
  async clearForWorkspace(workspaceId: string): Promise<void> {
    const meta = getCacheMeta();
    const toRemove = meta.filter((m) => m.workspaceId === workspaceId);

    for (const entry of toRemove) {
      await deleteFromDB(entry.key);
    }

    const remaining = meta.filter((m) => m.workspaceId !== workspaceId);
    saveCacheMeta(remaining);

    console.log(`[RelayDocumentCache] Cleared ${toRemove.length} documents for workspace: ${workspaceId}`);
  },

  /**
   * Get total cache size in bytes (across all workspaces).
   */
  getTotalSize(): number {
    return getCacheMeta().reduce((sum, m) => sum + m.size, 0);
  },

  /**
   * Get cache statistics.
   */
  getStats(): { entries: number; totalSize: number; maxSize: number; maxEntries: number } {
    const meta = getCacheMeta();
    return {
      entries: meta.length,
      totalSize: meta.reduce((sum, m) => sum + m.size, 0),
      maxSize: MAX_CACHE_SIZE,
      maxEntries: MAX_CACHE_ENTRIES,
    };
  },

  /**
   * Ensure there's space for a new document in `workspaceId`'s slice. Evicts
   * that workspace's oldest entries — never another workspace's (JP-370).
   */
  async ensureSpace(workspaceId: string, neededBytes: number): Promise<void> {
    const meta = getCacheMeta();
    const scoped = meta.filter((m) => m.workspaceId === workspaceId);

    // Sort by cachedAt (oldest first) for LRU eviction
    const sorted = [...scoped].sort((a, b) => a.cachedAt - b.cachedAt);

    let currentSize = sorted.reduce((sum, m) => sum + m.size, 0);
    let currentCount = sorted.length;

    // Evict until we have space
    const toEvict: string[] = [];

    while (
      (currentSize + neededBytes > MAX_CACHE_SIZE || currentCount >= MAX_CACHE_ENTRIES) &&
      sorted.length > 0
    ) {
      const oldest = sorted.shift()!;
      toEvict.push(oldest.key);
      currentSize -= oldest.size;
      currentCount--;
    }

    // Perform evictions
    for (const key of toEvict) {
      await deleteFromDB(key);
      console.log(`[RelayDocumentCache] Evicted for space: ${key}`);
    }

    if (toEvict.length > 0) {
      const remaining = meta.filter((m) => !toEvict.includes(m.key));
      saveCacheMeta(remaining);
    }
  },

  /**
   * Check if a cached document is stale compared to server version.
   */
  isStale(workspaceId: string, docId: string, serverVersion: number): boolean {
    const meta = this.getMeta(workspaceId, docId);
    if (!meta) return true;
    if (meta.serverVersion === undefined) return true;
    return meta.serverVersion < serverVersion;
  },

  /**
   * Preload a workspace's cached documents into memory (for fast access).
   * Returns a map of docId -> document.
   */
  async preloadAll(workspaceId: string): Promise<Map<string, DiagramDocument>> {
    const entries = await getAllFromDB();
    const map = new Map<string, DiagramDocument>();

    for (const entry of entries) {
      if (entry.workspaceId === workspaceId) map.set(entry.id, entry.document);
    }

    console.log(`[RelayDocumentCache] Preloaded ${map.size} documents`);
    return map;
  },
};

// Export type for external use
export type { CacheEntryMeta };
