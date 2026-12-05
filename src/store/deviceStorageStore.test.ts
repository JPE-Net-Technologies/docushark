/**
 * One measure of this device for the storage card and the Storage page
 * (DSK-310), so the two can't disagree; a measurement that lands after a
 * newer one started is dropped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceStorage } from '../storage/deviceStorage';

const h = vi.hoisted(() => ({ pending: [] as Array<(d: DeviceStorage) => void> }));

vi.mock('../storage/deviceStorage', () => ({
  measureDeviceStorage: () =>
    new Promise<DeviceStorage>((resolve) => {
      h.pending.push(resolve);
    }),
}));

import { useDeviceStorageStore } from './deviceStorageStore';

const device = (total: number): DeviceStorage => ({
  allowance: null,
  localBytes: total,
  imageBytes: 0,
  imageCount: 0,
  otherBytes: 0,
  total,
});

beforeEach(() => {
  h.pending = [];
  useDeviceStorageStore.setState({ device: null });
});

describe('the device measure', () => {
  it('keeps the latest measurement for everyone who reads it', async () => {
    const done = useDeviceStorageStore.getState().measure();
    h.pending[0]!(device(10));
    await done;
    expect(useDeviceStorageStore.getState().device?.total).toBe(10);
  });

  it('drops a measurement that lands after a newer one started', async () => {
    const first = useDeviceStorageStore.getState().measure();
    const second = useDeviceStorageStore.getState().measure();
    h.pending[1]!(device(20)); // the newer lands first
    await second;
    h.pending[0]!(device(10)); // the older, late
    await first;
    expect(useDeviceStorageStore.getState().device?.total).toBe(20);
  });
});
