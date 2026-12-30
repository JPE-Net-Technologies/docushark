/**
 * The Storage page asks through the app's dialog and reports through its
 * notifications, never the browser's `confirm()` / `alert()`, and names its
 * delete buttons (DSK-206).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BlobMetadata } from '../../storage/BlobTypes';
import type { IconMetadata } from '../../storage/IconTypes';

const h = vi.hoisted(() => {
  const state = {
    blobs: [] as BlobMetadata[],
    orphans: [] as BlobMetadata[],
    icons: [] as IconMetadata[],
  };
  // Stable identities: the page's icon loader is a useCallback on these.
  const iconApi = {
    getAllIcons: () => state.icons,
    loadIconData: async () => null,
    uploadIcon: vi.fn(async () => ({ success: true })),
    deleteIcon: vi.fn(async () => undefined),
  };
  return { state, iconApi, deleteBlob: vi.fn(async (_id: string) => undefined), collect: vi.fn(async (_options: { only: Set<string> }) => ({ blobsDeleted: 1, bytesFreed: 1024, durationMs: 1 })) };
});

vi.mock('../../storage/BlobStorage', () => ({
  blobStorage: {
    listAllBlobs: async () => [...h.state.blobs],
    getStorageStats: async () => ({ used: 4096, available: 1048576, percentUsed: 0.4 }),
    deleteBlob: h.deleteBlob,
    setUsageCount: async () => undefined,
  },
}));
vi.mock('../../storage/BlobGarbageCollector', () => ({
  BlobGarbageCollector: class {
    async getOrphanedBlobs() {
      return [...h.state.orphans];
    }
    collectGarbageIncremental = h.collect;
  },
}));
vi.mock('../../store/iconLibraryStore', () => ({
  useIconLibraryStore: () => h.iconApi,
  initializeIconLibrary: async () => undefined,
}));
vi.mock('../confirm/confirmStore', () => ({ confirmDialog: vi.fn(async () => true) }));

import { StorageSettings } from './StorageSettings';
import { MEASURE_AGAIN_AFTER_MS, useDeviceStorageStore } from '../../store/deviceStorageStore';
import { confirmDialog } from '../confirm/confirmStore';
import { useNotificationStore } from '../../store/notificationStore';
import { formatFileSize } from '../../utils/byteSize';

const confirmMock = vi.mocked(confirmDialog);

function blob(id: string, name: string, size: number, usageCount = 1): BlobMetadata {
  return { id, name, size, usageCount, type: 'image/png', createdAt: 1 };
}

function messages(severity: 'error' | 'warning') {
  return useNotificationStore
    .getState()
    .notifications.filter((n) => n.severity === severity)
    .map((n) => n.message);
}

// The browser's own dialogs, watched to prove they're never used.
const spyNative = () => ({
  confirm: vi.spyOn(window, 'confirm').mockImplementation(() => true),
  alert: vi.spyOn(window, 'alert').mockImplementation(() => undefined),
});
let native: ReturnType<typeof spyNative>;

beforeEach(() => {
  h.state.blobs = [];
  h.state.orphans = [];
  h.state.icons = [];
  h.deleteBlob.mockClear();
  h.deleteBlob.mockImplementation(async () => undefined);
  h.iconApi.deleteIcon.mockClear();
  h.iconApi.uploadIcon.mockClear();
  confirmMock.mockReset();
  confirmMock.mockImplementation(async () => true);
  useNotificationStore.getState().dismissAll();
  useDeviceStorageStore.setState({ device: null });
  native = spyNative();
});

afterEach(() => {
  cleanup();
  native.confirm.mockRestore();
  native.alert.mockRestore();
  useNotificationStore.getState().dismissAll();
});

describe('StorageSettings (DSK-206)', () => {
  it("deletes an image only after the app's dialog says yes", async () => {
    h.state.blobs = [blob('b1', 'photo.png', 2048)];
    render(<StorageSettings />);
    const del = await screen.findByRole('button', { name: 'Delete photo.png' });

    confirmMock.mockResolvedValueOnce(false);
    fireEvent.click(del);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Delete the image “photo.png”?', danger: true }),
    );
    expect(h.deleteBlob).not.toHaveBeenCalled();

    fireEvent.click(del);
    await waitFor(() => expect(h.deleteBlob).toHaveBeenCalledWith('b1'));
    expect(native.confirm).not.toHaveBeenCalled();
  });

  it('a failed delete says so in a notification, not an alert', async () => {
    h.state.blobs = [blob('b1', 'photo.png', 2048)];
    h.deleteBlob.mockRejectedValueOnce(new Error('disk'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<StorageSettings />);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete photo.png' }));
    await waitFor(() => expect(messages('error')).toContain('“photo.png” was not deleted.'));
    expect(native.alert).not.toHaveBeenCalled();
  });

  it('Clean Up asks with the count and the total, then deletes those of what it counted that are still unused', async () => {
    const a = blob('a', 'a.png', 1024, 0);
    const b = blob('b', 'b.png', 2048, 0);
    h.state.blobs = [a, b];
    h.state.orphans = [a, b];
    render(<StorageSettings />);
    const cleanUp = await screen.findByRole('button', { name: 'Clean Up (2)' });

    confirmMock.mockResolvedValueOnce(false);
    fireEvent.click(cleanUp);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Delete 2 orphaned images?',
        message: `Total: ${formatFileSize(3072)}`,
        danger: true,
      }),
    );
    expect(h.collect).not.toHaveBeenCalled();

    fireEvent.click(cleanUp);
    await screen.findByText(`Freed ${formatFileSize(1024)} (1 image)`);
    expect(h.collect.mock.calls).toEqual([[{ only: new Set(['a', 'b']) }]]);
    expect(h.deleteBlob).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Confirm Cleanup' })).toBeNull();
    expect(native.confirm).not.toHaveBeenCalled();
  });

  it('names an icon’s delete button for its icon, and asks first', async () => {
    h.state.icons = [{ id: 'i1', name: 'Logo', type: 'custom' } as IconMetadata];
    render(<StorageSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Icons (1)' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Delete the icon Logo' }));
    await waitFor(() => expect(h.iconApi.deleteIcon).toHaveBeenCalledWith('i1'));
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Delete the icon “Logo”?', danger: true }),
    );
    expect(native.confirm).not.toHaveBeenCalled();
  });

  it("deleting an icon drops its image from the Images tab, which lists it", async () => {
    h.state.blobs = [blob('s1', 'logo.svg', 512)];
    h.state.icons = [{ id: 's1', name: 'Logo', type: 'custom' } as IconMetadata];
    h.iconApi.deleteIcon.mockImplementationOnce(async () => {
      h.state.blobs = [];
      h.state.icons = [];
    });
    render(<StorageSettings />);
    await screen.findByRole('button', { name: 'Delete logo.svg' });

    fireEvent.click(screen.getByRole('button', { name: /^Icons/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete the icon Logo' }));
    await waitFor(() => expect(h.iconApi.deleteIcon).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /^Files/ }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete logo.svg' })).toBeNull());
  });

  it("an uploaded icon's image appears under Images without leaving the page", async () => {
    h.iconApi.uploadIcon.mockImplementationOnce(async () => {
      h.state.blobs = [blob('n1', 'new.svg', 256)];
      return { success: true };
    });
    const { container } = render(<StorageSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /^Icons/ }));
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    fireEvent.change(input, {
      target: { files: [new File(['<svg/>'], 'new.svg', { type: 'image/svg+xml' })] },
    });
    await waitFor(() => expect(h.iconApi.uploadIcon).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /^Files/ }));
    expect(await screen.findByRole('button', { name: 'Delete new.svg' })).toBeTruthy();
  });

  it('a file that is not an SVG gets a warning, not an alert', async () => {
    const { container } = render(<StorageSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /^Icons/ }));
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    fireEvent.change(input, { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
    expect(messages('warning')).toContain('Icons must be SVG files.');
    expect(h.iconApi.uploadIcon).not.toHaveBeenCalled();
    expect(native.alert).not.toHaveBeenCalled();
  });

  it('a refused upload names the reason in a notification', async () => {
    h.iconApi.uploadIcon.mockResolvedValueOnce({ success: false, error: 'Invalid SVG' } as never);
    const { container } = render(<StorageSettings />);
    fireEvent.click(await screen.findByRole('button', { name: /^Icons/ }));
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    fireEvent.change(input, {
      target: { files: [new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' })] },
    });
    await waitFor(() => expect(messages('error')).toContain('The icon was not added: Invalid SVG'));
    expect(native.alert).not.toHaveBeenCalled();
  });
});

describe('the Storage page overview (DSK-310)', () => {
  /** The overview's file count for this device, as the Images tab counts them. */
  const deviceFiles = (label: string) =>
    within(screen.getByRole('region', { name: 'This device' })).findByText(
      (_, el) => el?.tagName === 'DT' && (el.textContent ?? '').startsWith(label),
    );
  const workspace = {
    usage: { storageBytes: 10, storageQuota: 100, activeEditors: 0, editorLimit: null },
  };

  it('shows the cloud workspace when there is one, and this device always', async () => {
    h.state.blobs = [blob('b1', 'photo.png', 2048)];
    render(<StorageSettings workspace={workspace} />);
    expect(screen.getByRole('region', { name: 'Cloud workspace' })).toBeTruthy();
    expect(await deviceFiles('Files (1)')).toBeTruthy();
  });

  it('has no workspace section when signed out', () => {
    render(<StorageSettings />);
    expect(screen.queryByRole('region', { name: 'Cloud workspace' })).toBeNull();
    expect(screen.getByRole('region', { name: 'This device' })).toBeTruthy();
  });

  it('folds the image and icon tools away until asked for', () => {
    const { container } = render(<StorageSettings />);
    const details = container.querySelector<HTMLDetailsElement>('details.storage-advanced')!;
    expect(details.open).toBe(false);
    expect(within(details).getByText('Manage files and icons on this device').tagName).toBe('SUMMARY');
    expect(within(details).getByRole('button', { name: /^Files/ })).toBeTruthy();
  });

  it('measures the device again after an image is deleted', async () => {
    h.state.blobs = [blob('b1', 'photo.png', 2048)];
    h.deleteBlob.mockImplementation(async () => {
      h.state.blobs = [];
    });
    render(<StorageSettings />);
    expect(await deviceFiles('Files (1)')).toBeTruthy();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete photo.png' }));
    expect(await deviceFiles('Files (0)')).toBeTruthy();
  });

  for (const leave of [false, true]) {
    it(`measures once more a while after a delete, once Firefox has caught up${leave ? ', even after leaving the page' : ''}`, async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        h.state.blobs = [blob('b1', 'photo.png', 2048)];
        const { unmount } = render(<StorageSettings />);
        fireEvent.click(await screen.findByRole('button', { name: 'Delete photo.png' }));
        await waitFor(() => expect(h.deleteBlob).toHaveBeenCalledWith('b1'));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10);
        });
        const measured = vi.spyOn(useDeviceStorageStore.getState(), 'measure');
        // The store copies the spied function into each new state, and Vitest
        // 4 hands back the same spy, still counting, when it's spied on again.
        measured.mockClear();
        if (leave) unmount();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(MEASURE_AGAIN_AFTER_MS);
        });
        expect(measured).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        vi.resetAllMocks();
        vi.restoreAllMocks();
      }
    });
  }
});
