/**
 * The storage card and the Storage page read one measure of this device, so
 * they agree, and the card measures again on the way back from the page, where
 * images may have been deleted (DSK-310). A workspace whose usage can't be read
 * says so, rather than calculating for ever.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DeviceStorage } from '../../storage/deviceStorage';

const MB = 1024 * 1024;

const h = vi.hoisted(() => ({
  device: null as DeviceStorage | null,
  measure: vi.fn(),
  getUsage: vi.fn(),
}));

vi.mock('../../storage/deviceStorage', () => ({
  measureDeviceStorage: h.measure,
}));

// The Storage page's image list, which jsdom has no IndexedDB for.
vi.mock('../../storage/BlobStorage', () => ({
  blobStorage: { listAllBlobs: async () => [] },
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
  getDocProvider: () => ({ getUsage: h.getUsage }),
}));

import { DocumentsHome } from './DocumentsHome';
import { useConnectionStore } from '../../store/connectionStore';
import { formatStorageSize } from '../../utils/byteSize';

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
});

afterEach(() => {
  cleanup();
  useConnectionStore.getState().reset();
});

const card = () => screen.getByTitle('Manage storage');

describe('the storage card and the Storage page (DSK-310)', () => {
  it('state the same total for this device', async () => {
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    const total = formatStorageSize(17 * MB);
    await waitFor(() => expect(card().textContent).toContain(total));

    fireEvent.click(card());
    const page = await screen.findByRole('region', { name: 'This device' });
    await waitFor(() => expect(within(page).getByText(`${total} used`)).toBeTruthy());
  });

  it('measure again on the way back from the page', async () => {
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    await waitFor(() => expect(card().textContent).toContain(formatStorageSize(17 * MB)));

    fireEvent.click(card());
    await screen.findByRole('region', { name: 'This device' });
    h.device = { ...h.device!, imageBytes: 0, imageCount: 0, total: 12 * MB };
    fireEvent.click(screen.getByTitle('Back to documents'));

    await waitFor(() => expect(card().textContent).toContain(formatStorageSize(12 * MB)));
  });

  it("say so when the workspace's usage can't be read, rather than calculating for ever", async () => {
    useConnectionStore.getState().setToken('tok', Date.now() + 60 * 60 * 1000);
    h.getUsage.mockRejectedValue(new Error('offline'));
    render(<DocumentsHome onLeaveToEditor={() => {}} />);

    await waitFor(() => expect(h.getUsage).toHaveBeenCalled());
    await waitFor(() => expect(card().textContent).not.toContain('Calculating'));

    fireEvent.click(card());
    const page = await screen.findByRole('region', { name: 'Cloud workspace' });
    expect(within(page).getByText(/Couldn't be read just now/)).toBeTruthy();
  });
});
