/**
 * What DocuShark keeps on this device, measured in one place for the storage
 * card and the Storage page (DSK-310). Each used to keep its own measurement,
 * and the page measures again after every delete, so the two disagreed side by
 * side until the card's next measure.
 */

import { create } from 'zustand';
import { measureDeviceStorage, type DeviceStorage } from '../storage/deviceStorage';

/**
 * When to measure once more after data is removed: Firefox lowers its estimate
 * a while after a delete (seen at up to 16 s), so a measure at once can still
 * count what's gone.
 */
export const MEASURE_AGAIN_AFTER_MS = 15_000;

export interface DeviceStorageState {
  /** The latest measurement; null until the first one lands. */
  device: DeviceStorage | null;
  /** Measure again. A measurement that lands after a newer one started is dropped. */
  measure: () => Promise<void>;
  /**
   * Measure once more in MEASURE_AGAIN_AFTER_MS. Asked again meanwhile, the
   * wait starts over. Held here, not in a page, so closing the page doesn't
   * cancel it.
   */
  measureLater: () => void;
}

let latest = 0;
let later: ReturnType<typeof setTimeout> | undefined;

export const useDeviceStorageStore = create<DeviceStorageState>((set) => ({
  device: null,
  measure: async () => {
    const mine = ++latest;
    const device = await measureDeviceStorage();
    if (mine === latest) set({ device });
  },
  measureLater: () => {
    clearTimeout(later);
    later = setTimeout(() => {
      later = undefined;
      void useDeviceStorageStore.getState().measure();
    }, MEASURE_AGAIN_AFTER_MS);
  },
}));
