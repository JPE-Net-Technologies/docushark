/**
 * What DocuShark keeps on this device, in one measure for the storage card and
 * the Storage page (DSK-310). The two read it from one store
 * (`useDeviceStorageStore`), so they can't disagree.
 *
 * The browser's estimate (`navigator.storage.estimate()`) counts its databases
 * and caches: stored files, offline copies of workspace documents, sync data,
 * the app's files for offline use. Chromium's leaves out localStorage, where
 * documents, the Trash and settings live; Firefox's counts it, a byte a
 * character (Mozilla bug 1318713, seen in the PR's review). Safari is taken to
 * leave it out, as Chromium does; that's unverified. So localStorage is
 * measured here, added where the estimate leaves it out, and taken out of the
 * rest where it doesn't. Stored files are counted by their own sizes, and the rest of the
 * estimate is everything else; where the browser reports nothing, the files
 * still count, so the parts always add up to the total.
 *
 * The allowance is the browser's own figure, or none. The desktop app has no
 * browser allowance to state: `getStorageStats` substitutes 5 GB there for its
 * upload check, and WebView2 on Windows reports a quota of its own, but neither
 * is what the app may use.
 */

import { blobStorage } from './BlobStorage';
import type { BlobMetadata } from './BlobTypes';
import { isTauri } from '../tauri/commands';

export interface DeviceStorage {
  /** The browser's allowance for DocuShark on this device, or null where it states none. Not the disk. */
  allowance: number | null;
  /** localStorage: documents (personal ones, and copies of workspace ones opened here), the Trash, settings. */
  localBytes: number;
  /** The files kept here (images, attachments, uploaded icons), by their own sizes. */
  imageBytes: number;
  imageCount: number;
  /** The rest of what the browser holds: offline copies, sync data, the app's files. */
  otherBytes: number;
  /** Everything DocuShark keeps here: the three parts added up. */
  total: number;
}

/**
 * How long to wait for the stored files' list, or the browser's estimate,
 * before counting none: a blocked database never answers.
 */
export const FILES_LIST_TIMEOUT_MS = 3000;

/** `promise`, or `fallback` if it hasn't settled in FILES_LIST_TIMEOUT_MS. */
async function inTime<T>(promise: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), FILES_LIST_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The characters in this origin's localStorage, keys and values. Zero where it can't be read. */
export function localStorageChars(storage: Storage | undefined = globalThis.localStorage): number {
  if (!storage) return 0;
  try {
    let chars = 0;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key === null) continue;
      chars += key.length + (storage.getItem(key)?.length ?? 0);
    }
    return chars;
  } catch {
    return 0;
  }
}

/** The bytes in this origin's localStorage, at two a character (browsers keep it as UTF-16). */
export function localStorageBytes(storage: Storage | undefined = globalThis.localStorage): number {
  return localStorageChars(storage) * 2;
}

/**
 * Whether this is Firefox, whose estimate counts localStorage and whose
 * `persist()` asks the person rather than deciding on its own.
 */
export function isFirefox(userAgent: string = globalThis.navigator?.userAgent ?? ''): boolean {
  return /\bFirefox\//.test(userAgent);
}

/** The browser's own estimate: what it holds for DocuShark, and its allowance when it states one. */
async function browserEstimate(): Promise<{ usage: number; quota: number | null }> {
  try {
    const estimate = await globalThis.navigator?.storage?.estimate?.();
    const usage = estimate?.usage ?? 0;
    const quota = estimate?.quota ?? 0;
    return { usage: usage > 0 ? usage : 0, quota: quota > 0 ? quota : null };
  } catch {
    return { usage: 0, quota: null };
  }
}

/** The stored files, or none if they can't be listed in time. */
function storedFiles(): Promise<BlobMetadata[]> {
  return inTime(blobStorage.listAllBlobs().catch(() => []), []);
}

/** Measure what DocuShark keeps on this device. Never throws: what it can't read counts as nothing. */
export async function measureDeviceStorage(): Promise<DeviceStorage> {
  const [estimate, files] = await Promise.all([inTime(browserEstimate(), { usage: 0, quota: null }), storedFiles()]);
  const chars = localStorageChars();
  const localBytes = chars * 2;
  const imageBytes = files.reduce((sum, file) => sum + (file.size > 0 ? file.size : 0), 0);
  // Firefox's estimate holds localStorage too, a byte a character: that much
  // is already the first part.
  const inEstimate = isFirefox() ? chars : 0;
  const otherBytes = Math.max(0, estimate.usage - imageBytes - inEstimate);
  return {
    allowance: isTauri() ? null : estimate.quota,
    localBytes,
    imageBytes,
    imageCount: files.length,
    otherBytes,
    total: localBytes + imageBytes + otherBytes,
  };
}
