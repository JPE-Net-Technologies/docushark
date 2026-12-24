/** What uses the space on the Storage page (DSK-310): the largest documents, and the copies kept here. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { AskedFirst, CopyStays, OfflineCopy } from '../../services/offlineCopies';

const mocks = vi.hoisted(() => ({
  workspace: 'ws1',
  copies: [] as OfflineCopy[],
  confirm: vi.fn<(options: { message?: string }) => Promise<boolean>>(),
  remove: vi.fn<(id: string, agreed?: Partial<Record<AskedFirst, boolean>>) => Promise<CopyStays | null>>(),
}));
vi.mock('../../services/offlineCopies', () => ({
  listOfflineCopies: () => [...mocks.copies],
  removeOfflineCopy: mocks.remove,
}));
vi.mock('../../store/activeWorkspace', async (original) => ({
  ...(await original<typeof import('../../store/activeWorkspace')>()),
  activeWorkspaceId: () => mocks.workspace,
}));
vi.mock('../confirm/confirmStore', () => ({ confirmDialog: mocks.confirm }));

import { useConnectionStore } from '../../store/connectionStore';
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
    documents();
    mocks.workspace = 'ws1';
    mocks.copies = ['Plan', 'Notes'].map((name) => ({ id: name.toLowerCase(), name, size: MB }));
    mocks.confirm.mockReset();
    mocks.remove.mockReset().mockImplementation(async (id) => {
      mocks.copies = mocks.copies.filter((copy) => copy.id !== id);
      return null;
    });
  });
  const removePlan = () =>
    act(async () => {
      const button = screen.getByRole('button', { name: 'Remove the offline copy of Plan' });
      button.focus();
      fireEvent.click(button);
    });

  it('removes one, says so, and puts focus on the answer', async () => {
    const onRemoved = vi.fn();
    render(<OfflineCopies onRemoved={onRemoved} />);
    await removePlan();
    expect(onRemoved).toHaveBeenCalledOnce();
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith('plan');
    expect(names(screen.getByRole('list'))).toEqual(['Notes']);
    expect(screen.getByRole('heading').textContent).toBe('Offline copies (1)');
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('Removed the offline copy of “Plan”.');
    expect(document.activeElement).toBe(status);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('follows a switch to another workspace', () => {
    render(<OfflineCopies />);
    mocks.workspace = 'ws2';
    mocks.copies = [{ id: 'theirs', name: 'Theirs', size: MB }];
    act(() => useConnectionStore.setState({ host: { address: 'elsewhere' } as never }));
    expect(names(screen.getByRole('list'))).toEqual(['Theirs']);
  });

  it('shows a name that arrives later', () => {
    documents();
    mocks.copies = [{ id: 'Plan', name: 'A document no longer listed', size: MB }];
    render(<OfflineCopies />);
    expect(names(screen.getByRole('list'))).toEqual(['A document no longer listed']);
    act(() => documents({ name: 'Plan' }));
    expect(names(screen.getByRole('list'))).toEqual(['Plan']);
  });

  it('leaves focus where the person has moved it meanwhile', async () => {
    let finish!: () => void;
    mocks.remove.mockImplementation((id) => {
      mocks.copies = mocks.copies.filter((copy) => copy.id !== id);
      return new Promise((resolve) => (finish = () => resolve(null)));
    });
    render(
      <>
        <OfflineCopies />
        <button>Elsewhere</button>
      </>,
    );
    await removePlan();
    screen.getByText('Elsewhere').focus();
    await act(async () => finish());
    expect(screen.getByRole('status').textContent).toContain('Removed');
    expect(document.activeElement).toBe(screen.getByText('Elsewhere'));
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
    ['files', 'may be full'],
    ['unreachable', "can't be reached"],
    ['gone', 'may be the only one'],
  ] as const)('says why a copy stays, and leaves focus on its button: %s', async (why, text) => {
    mocks.remove.mockResolvedValue(why);
    const onRemoved = vi.fn();
    render(<OfflineCopies onRemoved={onRemoved} />);
    await removePlan();
    expect(screen.getByRole('status').textContent).toContain(text);
    expect(names(screen.getByRole('list'))).toEqual(['Plan', 'Notes']);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove the offline copy of Plan');
    expect(onRemoved).not.toHaveBeenCalled();
  });

  it("says when it couldn't be removed", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.remove.mockRejectedValue(new Error('the database is gone'));
    render(<OfflineCopies />);
    await removePlan();
    expect(screen.getByRole('status').textContent).toBe("The offline copy of “Plan” couldn't be removed.");
  });

  it.each([
    ['settings', /^Its PDF settings .* go with it\.$/],
    ['notes', /^Its whiteboard .* notes written or changed here are lost, and any deleted here come back\.$/],
    ['whiteboard', /^Its whiteboard .* no note is lost, and any deleted here come back\.$/],
  ] as const)('asks before %s go with it, says what happens, and does as told', async (what, message) => {
    render(<OfflineCopies />);
    mocks.remove.mockResolvedValueOnce(what);
    mocks.confirm.mockResolvedValueOnce(false);
    await removePlan();
    expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringMatching(message) }));
    expect(mocks.remove.mock.calls).toEqual([['plan']]);
    // They know: they've just said no.
    expect(screen.getByRole('status').textContent).toBe('');
    expect(names(screen.getByRole('list'))).toEqual(['Plan', 'Notes']);

    mocks.remove.mockClear().mockResolvedValueOnce(what);
    mocks.confirm.mockResolvedValueOnce(true);
    await removePlan();
    expect(mocks.remove.mock.calls).toEqual([['plan'], ['plan', { [what]: true }]]);
    expect(screen.getByRole('status').textContent).toBe('Removed the offline copy of “Plan”.');
    expect(names(screen.getByRole('list'))).toEqual(['Notes']);
  });

  it.each([
    [true, 'Removed the offline copy of “Plan”.'],
    [false, ''],
  ])('asks about notes and then about PDF settings, and removes nothing on one no: %s', async (sure, said) => {
    mocks.remove.mockResolvedValueOnce('notes').mockResolvedValueOnce('settings');
    mocks.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(sure);
    render(<OfflineCopies />);
    await removePlan();
    expect(mocks.confirm.mock.calls.map(([asked]) => asked.message)).toEqual([expect.stringContaining('notes'), expect.stringContaining('PDF settings')]);
    expect(mocks.remove.mock.calls).toEqual([['plan'], ['plan', { notes: true }], ...(sure ? [['plan', { notes: true, settings: true }]] : [])]);
    expect(screen.getByRole('status').textContent).toBe(said);
  });

  it('says why it stays after all, when that’s the answer to a yes', async () => {
    mocks.remove.mockResolvedValueOnce('notes').mockResolvedValueOnce('open');
    mocks.confirm.mockResolvedValue(true);
    render(<OfflineCopies />);
    await removePlan();
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(screen.getByRole('status').textContent).toContain('is open');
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
