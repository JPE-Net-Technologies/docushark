/**
 * The cloud workspace's storage shares (JP-301), for the storage card and the
 * Storage page alike (DSK-310).
 */

import type { RelayUsage } from '../../api/relayClient';

/** The three metered shares of a cloud workspace, when the relay reports them. */
export interface StorageShares {
  docBytes: number;
  blobBytes: number;
  configBytes: number;
}

/**
 * The share breakdown for the meter, or `null` when it can't be shown honestly.
 *
 * Requires every share to be present AND to actually sum to the headline
 * number. A relay that predates one of them reports a subset, and rendering a
 * partial split would draw segments that visibly fall short of the total the
 * label states — worse than no breakdown at all. The single-fill bar is the
 * correct fallback, not a bug.
 */
export function resolveShares(usage: RelayUsage | null): StorageShares | null {
  if (!usage) return null;
  const { docBytes, blobBytes, configBytes } = usage;
  if (typeof docBytes !== 'number' || typeof blobBytes !== 'number') return null;
  const config = typeof configBytes === 'number' ? configBytes : 0;
  if (docBytes + blobBytes + config !== usage.storageBytes) return null;
  return { docBytes, blobBytes, configBytes: config };
}
