/**
 * What DocuShark keeps on this device, in one measure for the storage card and
 * the Storage page (DSK-310), so the two can't disagree.
 *
 * The browser's estimate (`navigator.storage.estimate()`) counts its databases
 * and caches: images and icons, offline copies of workspace documents, sync
 * data, the app's files for offline use. It leaves out localStorage, where
 * personal documents, the Trash and settings live, so that is measured here and
 * added. Images and icons are counted by their own sizes, and the rest of the
 * estimate is everything else; where the browser reports nothing (the desktop
 * app's web view), the images still count, so the parts always add up to the
 * total.
 *
 * The allowance is the browser's own figure or nothing. `getStorageStats`
 * substitutes 5 GB in the desktop app for its upload check; that number is
 * made up, so it isn't shown as an allowance.
 */

import { blobStorage } from './BlobStorage';

export interface DeviceStorage {
  /** The browser's allowance for DocuShark on this device, or null where it reports none. Not the disk. */
  allowance: number | null;
  /** localStorage: personal documents, the Trash and settings. */
  localBytes: number;
  /** The images and icons kept here, by their own sizes. */
  imageBytes: number;
  imageCount: number;
  /** The rest of what the browser holds: offline copies, sync data, the app's files. */
  otherBytes: number;
  /** Everything DocuShark keeps here: the three parts added up. */
  total: number;
}

/**
 * The bytes in this origin's localStorage, keys and values, at two bytes a
 * character (browsers keep it as UTF-16). Zero where localStorage can't be read.
 */
export function localStorageBytes(storage: Storage | undefined = globalThis.localStorage): number {
  if (!storage) return 0;
  try {
    let chars = 0;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key === null) continue;
      chars += key.length + (storage.getItem(key)?.length ?? 0);
    }
    return chars * 2;
  } catch {
    return 0;
  }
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

/** Measure what DocuShark keeps on this device. Never throws: what it can't read counts as nothing. */
export async function measureDeviceStorage(): Promise<DeviceStorage> {
  const [estimate, images] = await Promise.all([
    browserEstimate(),
    blobStorage.listAllBlobs().catch(() => []),
  ]);
  const localBytes = localStorageBytes();
  const imageBytes = images.reduce((sum, image) => sum + (image.size > 0 ? image.size : 0), 0);
  const otherBytes = Math.max(0, estimate.usage - imageBytes);
  return {
    allowance: estimate.quota,
    localBytes,
    imageBytes,
    imageCount: images.length,
    otherBytes,
    total: localBytes + imageBytes + otherBytes,
  };
}
