/**
 * The storage card and the Storage page read one measure of this device, so
 * they agree, even side by side as the page measures again; and the card
 * measures again on the way back from the page, where files may have been
 * deleted (DSK-310). A workspace whose usage can't be read says so, rather than
 * calculating for ever.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DeviceStorage } from '../../storage/deviceStorage';

const MB = 1024 * 1024;

const h = vi.hoisted(() => ({
  device: null as DeviceStorage | null,
  measure: vi.fn(),
  getUsage: vi.fn(),
  provider: null as object | null,
}));

vi.mock('../../storage/deviceStorage', () => ({
  measureDeviceStorage: h.measure,
}));

// The Storage page's file list, which jsdom has no IndexedDB for.
vi.mock('../../storage/BlobStorage', () => ({
  blobStorage: { listAllBlobs: async () => [], setUsageCount: async () => undefined },
}));
vi.mock('../../storage/BlobGarbageCollector', () => ({
  BlobGarbageCollector: class {
    async getOrphanedBlobs() {
      return [];
    }
  },
}));

vi.mock('../../store/relayDocumentStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../store/relayDocumentStore')>()),
  getDocProvider: () => h.provider,
}));

import { DocumentsHome } from './DocumentsHome';
import { useConnectionStore } from '../../store/connectionStore';
import { useDeviceStorageStore } from '../../store/deviceStorageStore';
import { formatStoragePair, formatStorageSize } from '../../utils/byteSize';

const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  h.device = {
    allowance: 4096 * MB,
    localBytes: 2 * MB,
    imageBytes: 5 * MB,
    imageCount: 3,
    otherBytes: 10 * MB,
    total: 17 * MB,
  };
  h.measure.mockReset();
  h.measure.mockImplementation(async () => h.device);
  h.getUsage.mockReset();
  h.provider = { getUsage: h.getUsage };
  useDeviceStorageStore.setState({ device: null });
});

afterEach(() => {
  cleanup();
  useConnectionStore.getState().reset();
});

const card = () => screen.getByTitle('Manage storage');
const signIn = () => useConnectionStore.getState().setToken('tok', Date.now() + HOUR);
const openStoragePage = () => fireEvent.click(card());

describe('the storage card and the Storage page (DSK-310)', () => {
  it('state the same total for this device, the card with its allowance', async () => {
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    const total = formatStorageSize(17 * MB);
    await waitFor(() => expect(card().textContent).toContain(formatStoragePair(17 * MB, 4096 * MB)));

    openStoragePage();
    const page = await screen.findByRole('region', { name: 'This device' });
    await waitFor(() => expect(within(page).getByText(`${total} used`)).toBeTruthy());
  });

  it('agree side by side when the page measures again', async () => {
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    openStoragePage();
    const page = await screen.findByRole('region', { name: 'This device' });
    await waitFor(() => expect(within(page).getByText(`${formatStorageSize(17 * MB)} used`)).toBeTruthy());

    h.device = { ...h.device!, imageBytes: 0, imageCount: 0, total: 12 * MB };
    fireEvent.click(screen.getByRole('button', { name: 'Recalculate Usage' }));

    await waitFor(() => expect(within(page).getByText(`${formatStorageSize(12 * MB)} used`)).toBeTruthy());
    expect(card().textContent).toContain(formatStorageSize(12 * MB));
  });

  it('ask for one more measure a while after each view change, for Firefox, which lowers its estimate late', async () => {
    const later = vi.spyOn(useDeviceStorageStore.getState(), 'measureLater');
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    await waitFor(() => expect(later).toHaveBeenCalledTimes(1));

    openStoragePage();
    await screen.findByRole('region', { name: 'This device' });
    await waitFor(() => expect(later).toHaveBeenCalledTimes(2));
    later.mockRestore();
  });

  it('measure again on the way back from the page', async () => {
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    await waitFor(() => expect(card().textContent).toContain(formatStorageSize(17 * MB)));

    openStoragePage();
    await screen.findByRole('region', { name: 'This device' });
    h.device = { ...h.device!, imageBytes: 0, imageCount: 0, total: 12 * MB };
    fireEvent.click(screen.getByTitle('Back to documents'));

    await waitFor(() => expect(card().textContent).toContain(formatStorageSize(12 * MB)));
  });
});

describe('the cloud workspace on the Storage page (DSK-310)', () => {
  it('is left out when signed out', async () => {
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    openStoragePage();
    await screen.findByRole('region', { name: 'This device' });
    expect(screen.queryByRole('region', { name: 'Cloud workspace' })).toBeNull();
  });

  it("says so when the usage can't be read, rather than calculating for ever", async () => {
    signIn();
    h.getUsage.mockRejectedValue(new Error('offline'));
    render(<DocumentsHome onLeaveToEditor={() => {}} />);

    await waitFor(() => expect(h.getUsage).toHaveBeenCalled());
    await waitFor(() => expect(card().textContent).not.toContain('Calculating'));

    openStoragePage();
    const page = await screen.findByRole('region', { name: 'Cloud workspace' });
    expect(within(page).getByText("Couldn't be read just now.")).toBeTruthy();
  });

  it('says so too when there is nothing to ask yet (no provider)', async () => {
    signIn();
    h.provider = {};
    render(<DocumentsHome onLeaveToEditor={() => {}} />);

    openStoragePage();
    const page = await screen.findByRole('region', { name: 'Cloud workspace' });
    expect(within(page).getByText("Couldn't be read just now.")).toBeTruthy();
  });

  it('forgets a failed read on sign-out: signed in again, it is calculating, not failed', async () => {
    signIn();
    h.getUsage.mockRejectedValueOnce(new Error('offline'));
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    await waitFor(() => expect(h.getUsage).toHaveBeenCalled());
    await waitFor(() => expect(card().textContent).not.toContain('Calculating'));

    useConnectionStore.getState().reset(); // signed out
    await waitFor(() => expect(screen.queryByText(/Cloud workspace/i)).toBeNull());
    h.getUsage.mockImplementation(() => new Promise(() => undefined)); // a read that's still out
    signIn();

    openStoragePage();
    const page = await screen.findByRole('region', { name: 'Cloud workspace' });
    expect(within(page).getByText('Calculating…')).toBeTruthy();
  });
});
