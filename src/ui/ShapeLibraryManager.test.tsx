/**
 * The Shape Library asks through the app's dialog and reports through its
 * notifications, never the browser's `confirm()` / `alert()`, and names each
 * shape's buttons for the shape (DSK-206).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => {
  const library = { id: 'L1', name: 'Network', itemCount: 2, createdAt: 1, modifiedAt: 1 };
  const items = [
    { id: 'S1', libraryId: 'L1', name: 'Router', type: 'shape', createdAt: 1, usageCount: 0, shapeData: {} },
    { id: 'S2', libraryId: 'L1', name: 'Switch', type: 'shape', createdAt: 1, usageCount: 0, shapeData: {} },
  ];
  const api = {
    libraries: [library],
    selectedLibraryId: 'L1' as string | null,
    isLoading: false,
    isInitialized: true,
    error: null,
    createLibrary: vi.fn(),
    renameLibrary: vi.fn(),
    deleteLibrary: vi.fn(async (_id: string) => undefined),
    selectLibrary: vi.fn(),
    getLibraryItems: () => items,
    deleteItem: vi.fn(async (_id: string) => undefined),
    renameItem: vi.fn(async () => undefined),
    exportLibrary: vi.fn(async () => null),
    importLibrary: vi.fn(async (_file: File) => ({ success: true }) as { success: boolean; error?: string }),
    clearError: vi.fn(),
  };
  return { api, library };
});

vi.mock('../store/customShapeLibraryStore', () => ({
  useCustomShapeLibraryStore: () => h.api,
  initializeCustomShapeLibrary: vi.fn(),
}));
vi.mock('./confirm/confirmStore', () => ({ confirmDialog: vi.fn(async () => true) }));

import { ShapeLibraryManager } from './ShapeLibraryManager';
import { confirmDialog } from './confirm/confirmStore';
import { useNotificationStore } from '../store/notificationStore';

const confirmMock = vi.mocked(confirmDialog);
// The browser's own dialogs, watched to prove they're never used.
const spyNative = () => ({
  confirm: vi.spyOn(window, 'confirm').mockImplementation(() => true),
  alert: vi.spyOn(window, 'alert').mockImplementation(() => undefined),
});
let native: ReturnType<typeof spyNative>;

beforeEach(() => {
  h.library.itemCount = 2;
  h.api.deleteLibrary.mockClear();
  h.api.deleteItem.mockClear();
  h.api.importLibrary.mockClear();
  confirmMock.mockReset();
  confirmMock.mockImplementation(async () => true);
  useNotificationStore.getState().dismissAll();
  native = spyNative();
});

afterEach(() => {
  cleanup();
  native.confirm.mockRestore();
  native.alert.mockRestore();
  useNotificationStore.getState().dismissAll();
});

describe('ShapeLibraryManager (DSK-206)', () => {
  it("deletes a library only after the app's dialog says yes, and says what goes with it", async () => {
    render(<ShapeLibraryManager />);
    const del = screen.getByRole('button', { name: 'Delete library' });

    confirmMock.mockResolvedValueOnce(false);
    fireEvent.click(del);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(confirmMock).toHaveBeenCalledWith({
      title: 'Delete the library “Network”?',
      message: 'Its 2 shapes are deleted with it.',
      confirmLabel: 'Delete library',
      danger: true,
    });
    expect(h.api.deleteLibrary).not.toHaveBeenCalled();

    fireEvent.click(del);
    await waitFor(() => expect(h.api.deleteLibrary).toHaveBeenCalledWith('L1'));
    expect(native.confirm).not.toHaveBeenCalled();
  });

  it('counts one shape in words, and says nothing extra for an empty library', async () => {
    h.library.itemCount = 1;
    render(<ShapeLibraryManager />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete library' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(confirmMock.mock.calls[0]?.[0].message).toBe('Its one shape is deleted with it.');

    h.library.itemCount = 0;
    cleanup();
    render(<ShapeLibraryManager />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete library' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(2));
    expect(confirmMock.mock.calls[1]?.[0]).not.toHaveProperty('message');
  });

  it("names each shape's buttons for the shape, and asks before deleting one", async () => {
    render(<ShapeLibraryManager />);
    for (const name of ['Router', 'Switch']) {
      expect(screen.getByRole('button', { name: `Rename ${name}` })).toBeTruthy();
      expect(screen.getByRole('button', { name: `Delete ${name}` })).toBeTruthy();
    }

    fireEvent.click(screen.getByRole('button', { name: 'Delete Switch' }));
    await waitFor(() => expect(h.api.deleteItem).toHaveBeenCalledWith('S2'));
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Delete the shape “Switch”?', danger: true }),
    );
    expect(native.confirm).not.toHaveBeenCalled();
  });

  it('a declined shape delete keeps the shape', async () => {
    confirmMock.mockResolvedValueOnce(false);
    render(<ShapeLibraryManager />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete Router' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(h.api.deleteItem).not.toHaveBeenCalled();
  });

  it('a failed import names the reason in a notification, not an alert', async () => {
    h.api.importLibrary.mockResolvedValueOnce({ success: false, error: 'Invalid library file format' });
    const { container } = render(<ShapeLibraryManager />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    fireEvent.change(input, { target: { files: [new File(['{}'], 'lib.json', { type: 'application/json' })] } });
    await waitFor(() =>
      expect(
        useNotificationStore
          .getState()
          .notifications.filter((n) => n.severity === 'error')
          .map((n) => n.message),
      ).toContain('The library was not imported: Invalid library file format'),
    );
    expect(native.alert).not.toHaveBeenCalled();
  });
});
