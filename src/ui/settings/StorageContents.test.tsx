/** What uses the space on the Storage page (DSK-310): the largest documents, and the copies kept here. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { CopyStays, OfflineCopy } from '../../services/offlineCopies';

const mocks = vi.hoisted(() => ({
  copies: [] as OfflineCopy[],
  losesSettings: false,
  confirm: vi.fn<(options: { message?: string }) => Promise<boolean>>(),
  remove: vi.fn<(id: string) => Promise<CopyStays | null>>(),
}));
vi.mock('../../services/offlineCopies', () => ({
  listOfflineCopies: () => [...mocks.copies],
  offlineCopyLoses: () => mocks.losesSettings,
  removeOfflineCopy: mocks.remove,
}));
vi.mock('../../store/activeWorkspace', () => ({ activeWorkspaceId: () => 'ws1' }));
vi.mock('../confirm/confirmStore', () => ({ confirmDialog: mocks.confirm }));

import { useDocumentRegistry } from '../../store/documentRegistry';
import { formatStorageSize } from '../../utils/byteSize';
import { LargestDocuments, OfflineCopies, ROWS_SHOWN } from './StorageContents';

const MB = 1024 * 1024;
const names = (list: HTMLElement) => within(list).getAllByRole('listitem').map((row) => row.firstElementChild!.textContent);

/** Registry entries for documents of these sizes, each with what `over` says. */
function documents(...rows: { name: string; sizeBytes?: number; type?: string; workspaceId?: string }[]) {
  const entries = Object.fromEntries(
    rows.map((row) => [row.name, { record: { id: row.name, type: 'remote', workspaceId: 'ws1', ...row }, isLoading: false }]),
  );
  useDocumentRegistry.setState({ entries: entries as never });
}

afterEach(cleanup);

describe('the largest documents', () => {
  it("lists the workspace's five largest, with their sizes, and opens one", () => {
    documents(
      { name: 'Small', sizeBytes: 1 },
      ...[5, 3, 6, 4, 2].map((mb) => ({ name: `${mb} MB`, sizeBytes: mb * MB })),
      { name: 'Personal', type: 'local', sizeBytes: 9 * MB },
      { name: 'Elsewhere', workspaceId: 'ws2', sizeBytes: 9 * MB },
      { name: 'Unknown size' },
    );
    const onOpen = vi.fn();
    render(<LargestDocuments onOpen={onOpen} />);
    const list = screen.getByRole('list', { name: 'Largest documents' });
    expect(names(list)).toEqual(['6 MB', '5 MB', '4 MB', '3 MB', '2 MB']);
    expect(within(list).getByText(formatStorageSize(6 * MB), { selector: '.storage-contents__size' })).toBeTruthy();
    fireEvent.click(within(list).getByRole('button', { name: '4 MB' }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('4 MB');
  });

  it('shows nothing until a size is known', () => {
    documents({ name: 'Unknown size' });
    const { container } = render(<LargestDocuments />);
    expect(container.innerHTML).toBe('');
  });
});

describe('the copies kept here', () => {
  beforeEach(() => {
    mocks.copies = ['Plan', 'Notes'].map((name) => ({ id: name.toLowerCase(), name, size: MB }));
    mocks.losesSettings = false;
    mocks.confirm.mockReset();
    mocks.remove.mockReset().mockImplementation(async (id) => {
      mocks.copies = mocks.copies.filter((copy) => copy.id !== id);
      return null;
    });
  });
  const removePlan = () =>
    act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remove the offline copy of Plan' }));
    });

  it('removes one, says so, and puts focus on the answer', async () => {
    render(<OfflineCopies />);
    await removePlan();
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith('plan');
    expect(names(screen.getByRole('list'))).toEqual(['Notes']);
    expect(screen.getByRole('heading').textContent).toBe('Offline copies (1)');
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('Removed the offline copy of “Plan”.');
    expect(document.activeElement).toBe(status);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('keeps the answer after the last one is gone', async () => {
    mocks.copies = mocks.copies.slice(0, 1);
    render(<OfflineCopies />);
    await removePlan();
    expect(screen.getByRole('status').textContent).toContain('Removed');
  });

  it.each([
    ['open', 'is open'],
    ['unsynced', "doesn't have yet"],
    ['unreachable', "can't be reached"],
    ['notes', 'whiteboard notes'],
  ] as const)('says why a copy stays: %s', async (why, text) => {
    mocks.remove.mockResolvedValue(why);
    render(<OfflineCopies />);
    await removePlan();
    expect(screen.getByRole('status').textContent).toContain(text);
    expect(names(screen.getByRole('list'))).toEqual(['Plan', 'Notes']);
  });

  it("says when it couldn't be removed", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.remove.mockRejectedValue(new Error('the database is gone'));
    render(<OfflineCopies />);
    await removePlan();
    expect(screen.getByRole('status').textContent).toBe("The offline copy of “Plan” couldn't be removed.");
  });

  it.each([
    [false, 0],
    [true, 1],
  ])('asks before PDF settings go with it, and does as told: %s', async (sure, removals) => {
    mocks.losesSettings = true;
    mocks.confirm.mockResolvedValue(sure);
    render(<OfflineCopies />);
    await removePlan();
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.confirm.mock.calls[0]![0].message).toContain('PDF settings');
    expect(mocks.remove).toHaveBeenCalledTimes(removals);
  });

  it('removes one at a time', async () => {
    let finish!: (value: null) => void;
    mocks.remove.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(<OfflineCopies />);
    await removePlan();
    const notes = screen.getByRole('button', { name: /Notes/ });
    expect(notes.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(notes);
    expect(mocks.remove).toHaveBeenCalledOnce();
    await act(async () => finish(null));
    expect(notes.getAttribute('aria-disabled')).toBe('false');
  });

  it('shows the first few, and all of them when asked', () => {
    mocks.copies = Array.from({ length: ROWS_SHOWN + 2 }, (_, i) => ({ id: `d${i}`, name: `Doc ${i}`, size: MB }));
    render(<OfflineCopies />);
    expect(screen.getAllByRole('listitem')).toHaveLength(ROWS_SHOWN);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 7' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(ROWS_SHOWN + 2);
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(ROWS_SHOWN);
  });

  it('is absent when there are none', () => {
    mocks.copies = [];
    const { container } = render(<OfflineCopies />);
    expect(container.innerHTML).toBe('');
  });
});
