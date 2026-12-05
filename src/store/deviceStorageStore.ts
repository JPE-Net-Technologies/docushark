/**
 * What DocuShark keeps on this device, measured in one place for the storage
 * card and the Storage page (DSK-310). Each used to keep its own measurement,
 * and the page measures again after every delete, so the two disagreed side by
 * side until the card's next measure.
 */

import { create } from 'zustand';
import { measureDeviceStorage, type DeviceStorage } from '../storage/deviceStorage';

export interface DeviceStorageState {
  /** The latest measurement; null until the first one lands. */
  device: DeviceStorage | null;
  /** Measure again. A measurement that lands after a newer one started is dropped. */
  measure: () => Promise<void>;
}

let latest = 0;

export const useDeviceStorageStore = create<DeviceStorageState>((set) => ({
  device: null,
  measure: async () => {
    const mine = ++latest;
    const device = await measureDeviceStorage();
    if (mine === latest) set({ device });
  },
}));
