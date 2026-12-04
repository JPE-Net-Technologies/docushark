/**
 * The version history panel's states (DSK-273): what the restore confirmation
 * says, figures read after the capture, errors in words with Retry, live
 * regions, pages named as their tabs are, and late answers dropped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { DiagramDocument } from '../types/Document';

const provider = vi.hoisted(() => ({
  listRecovery: vi.fn(),
  captureRecoveryPoint: vi.fn(async (): Promise<undefined> => undefined),
  getRecoveryPointContent: vi.fn(),
  restoreRecoveryPoint: vi.fn(),
  getDocument: vi.fn(),
  downloadBlobs: vi.fn(async () => undefined),
}));

vi.mock('../store/relayDocumentStore', () => ({
  getDocProvider: () => provider,
  useRelayDocumentStore: { getState: () => ({ fetchDocumentList: async () => {} }) },
}));
vi.mock('./confirm/confirmStore', () => ({ confirmDialog: vi.fn(async () => true) }));
vi.mock('../share/publishFlow', () => ({ repointShareLink: vi.fn(), stashPendingRepoint: vi.fn() }));
vi.mock('../api/webClient', () => ({ webClient: { revokeShareLink: vi.fn(async () => undefined) } }));

import { describeVersionError, VersionHistoryPanel } from './VersionHistoryPanel';
import { confirmDialog } from './confirm/confirmStore';
import { RelayError } from '../api/relayClient';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { useUserStore } from '../store/userStore';
import { createDocument } from '../types/Document';
import type { DocumentRegistryEntry } from '../types/DocumentRegistry';

const POINT = { id: '1000-v3', createdAt: Date.UTC(2026, 10, 28, 9, 30), serverVersion: 3, sizeBytes: 2048 };

function asOwner() {
  useDocumentRegistry.setState({
    entries: {
      'doc-1': {
        record: { id: 'doc-1', name: 'Plan', type: 'remote', permission: 'owner', ownerId: 'u-me' },
        isLoading: false,
      } as unknown as DocumentRegistryEntry,
    },
  });
  useUserStore.setState({ currentUser: { id: 'u-me', username: 'me', displayName: 'Me', role: 'member' } });
}

function withProse(doc: DiagramDocument, pages: Array<[id: string, name: string, html: string]>): DiagramDocument {
  return {
    ...doc,
    richTextPages: {
      pages: Object.fromEntries(
        pages.map(([id, name, content], order) => [id, { id, name, content, order, createdAt: 1, modifiedAt: 1 }]),
      ),
      pageOrder: pages.map(([id]) => id),
      activePageId: pages[0]![0],
    },
  };
}

function renderPanel(docId = 'doc-1') {
  const onClose = vi.fn();
  const view = render(<VersionHistoryPanel docId={docId} docName="Plan" onClose={onClose} />);
  return { ...view, onClose };
}

async function openVersion() {
  const view = renderPanel();
  fireEvent.click(await screen.findByRole('button', { name: /v3/ }));
  await screen.findByRole('button', { name: 'Save to local' });
  return view;
}

const messages = () => useNotificationStore.getState().notifications.map((n) => n.message);

beforeEach(() => {
  vi.clearAllMocks();
  useNotificationStore.setState({ notifications: [] });
  provider.listRecovery.mockResolvedValue({ points: [POINT], restoreInPlace: false });
  provider.getRecoveryPointContent.mockResolvedValue(createDocument('Plan', 'doc-1', 'p1'));
  provider.getDocument.mockResolvedValue(createDocument('Plan', 'doc-1', 'p1'));
});

afterEach(cleanup);

describe('the restore confirmation', () => {
  it("says everyone else's copy goes to their Trash, and is marked destructive", async () => {
    asOwner();
    vi.mocked(confirmDialog).mockResolvedValueOnce(false);
    await openVersion();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    });
    expect(confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({ danger: true, details: expect.stringContaining('their copy goes to their Trash') }),
    );
    expect(vi.mocked(confirmDialog).mock.calls[0]![0].details).not.toMatch(/keep/i);
    expect(provider.restoreRecoveryPoint).not.toHaveBeenCalled();
  });

  it('says what comes back with the version and what stays as it is now (DSK-16)', async () => {
    asOwner();
    vi.mocked(confirmDialog).mockResolvedValueOnce(false);
    await openVersion();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    });
    const details = vi.mocked(confirmDialog).mock.calls[0]![0].details ?? '';
    expect(details).toMatch(/pages, writing, diagrams, references, fields and document settings as they were/);
    expect(details).toMatch(/tags, collection, whiteboard notes and PDF settings stay as they are now/);
  });
});

describe('the figures it compares against', () => {
  it('are read after the capture has saved the live state', async () => {
    let saved: () => void = () => {};
    provider.captureRecoveryPoint.mockImplementationOnce(
      () => new Promise<undefined>((resolve) => (saved = () => resolve(undefined))),
    );
    renderPanel();
    await act(async () => {});
    expect(provider.getDocument).not.toHaveBeenCalled();
    await act(async () => saved());
    expect(provider.getDocument).toHaveBeenCalledWith('doc-1');
  });

  it('say "Same pages and counts" only when every page matches', async () => {
    provider.getRecoveryPointContent.mockResolvedValue(withProse(createDocument('Plan', 'doc-1', 'p1'), [['r1', 'Notes', '<p>a b</p>']]));
    provider.getDocument.mockResolvedValue(withProse(createDocument('Plan', 'doc-1', 'p1'), [['r1', 'Notes', '<p>c d</p>']]));
    await openVersion();
    expect(screen.getByText('Same pages and counts as current.')).toBeTruthy();
  });

  it("don't say so when a page's count differs", async () => {
    provider.getRecoveryPointContent.mockResolvedValue(withProse(createDocument('Plan', 'doc-1', 'p1'), [['r1', 'Notes', '<p>a b</p>']]));
    provider.getDocument.mockResolvedValue(withProse(createDocument('Plan', 'doc-1', 'p1'), [['r1', 'Notes', '<p>a b c</p>']]));
    await openVersion();
    expect(screen.queryByText('Same pages and counts as current.')).toBeNull();
    expect(screen.getByText(/−1 words vs current/)).toBeTruthy();
  });

  it("don't say so when words moved between pages, though the totals match", async () => {
    const pages = (first: string, second: string) =>
      withProse(createDocument('Plan', 'doc-1', 'p1'), [
        ['r1', 'One', first],
        ['r2', 'Two', second],
      ]);
    provider.getRecoveryPointContent.mockResolvedValue(pages('<p>a b</p>', '<p>c</p>'));
    provider.getDocument.mockResolvedValue(pages('<p>a</p>', '<p>b c</p>'));
    await openVersion();
    expect(screen.queryByText('Same pages and counts as current.')).toBeNull();
  });
});

describe('pages', () => {
  it('are named as their tabs name them', async () => {
    provider.getRecoveryPointContent.mockResolvedValue(
      withProse(createDocument('Plan', 'doc-1', 'p1'), [
        ['r1', 'Prose p.2', '<h1>Budget</h1><p>Two words</p>'],
        ['r2', 'Notes', '<p>x</p>'],
      ]),
    );
    await openVersion();
    const names = [...document.querySelectorAll('.version-history__page-name')].map((n) => n.textContent);
    expect(names).toEqual(expect.arrayContaining(['Budget', 'Notes']));
    expect(names).not.toContain('Prose p.2');
  });
});

describe('errors', () => {
  it('say what went wrong loading the list, in words, with Retry', async () => {
    provider.listRecovery.mockRejectedValueOnce(new RelayError(503, '/recovery', 'upstream connect error 503'));
    renderPanel();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The server had a problem. Try again in a moment.');
    expect(alert.textContent).not.toMatch(/503|upstream/);

    const retry = within(alert).getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    // The button goes as the list reloads; focus stays in the panel.
    expect(document.activeElement).toBe(document.querySelector('.version-history__content'));
    expect(await screen.findByRole('button', { name: /v3/ })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it("say a version's contents couldn't load, with a Retry for that version", async () => {
    provider.getRecoveryPointContent.mockRejectedValueOnce(new RelayError(404, '/content', 'not found'));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /v3/ }));
    expect(await screen.findByText(/This version is no longer kept\./)).toBeTruthy();

    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    // The button goes as the retry starts; focus stays on the version's row.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /v3/ }));
    expect(await screen.findByRole('button', { name: 'Save to local' })).toBeTruthy();
  });

  it('say a restore already under way in words, not its code', async () => {
    asOwner();
    provider.restoreRecoveryPoint.mockRejectedValue(new RelayError(409, '/restore', 'RESTORE_IN_PROGRESS: busy'));
    await openVersion();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    });
    expect(messages()).toContain('This document is being restored already. Try again in a moment.');
    expect(messages().join(' ')).not.toContain('RESTORE_IN_PROGRESS');
  });
});

describe('describeVersionError', () => {
  const err = (status: number) => new RelayError(status, '/x', `RAW_CODE_${status}`);
  it.each([
    [err(403), 'restore' as const, "You can't restore this document: only its owner or a workspace owner can."],
    [err(403), 'load' as const, "You don't have access to this document's versions."],
    [err(404), 'load' as const, "This document's versions couldn't be found."],
    [err(404), 'open' as const, 'This version is no longer kept.'],
    [err(409), 'restore' as const, 'This document is being restored already. Try again in a moment.'],
    [err(410), 'save' as const, 'This document has been deleted.'],
    [err(502), 'open' as const, 'The server had a problem. Try again in a moment.'],
    [new Error('TypeError: Failed to fetch'), 'save' as const, "Couldn't save a local copy."],
  ])('%s while trying to %s', (e, action, expected) => {
    expect(describeVersionError(e, action)).toBe(expected);
  });

  it('says so when offline, whatever failed', () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      expect(describeVersionError(err(503), 'load')).toBe("You're offline. Version history needs a connection.");
    } finally {
      onLine.mockRestore();
    }
  });
});

describe('announcements', () => {
  it('announce loading, and keep the open version in a live region while it loads', async () => {
    let listed: (listing: unknown) => void = () => {};
    provider.listRecovery.mockImplementationOnce(() => new Promise((resolve) => (listed = resolve)));
    renderPanel();
    expect(screen.getByRole('status').textContent).toBe('Loading versions…');
    // The list is asked for once the capture has settled.
    await act(async () => {});
    expect(provider.listRecovery).toHaveBeenCalled();
    await act(async () => listed({ points: [POINT], restoreInPlace: false }));

    fireEvent.click(await screen.findByRole('button', { name: /v3/ }));
    const region = document.querySelector('.version-history__detail');
    expect(region?.getAttribute('aria-live')).toBe('polite');
    const save = await screen.findByRole('button', { name: 'Save to local' });
    // The same region holds the summary once it has loaded.
    expect(document.querySelector('.version-history__detail')).toBe(region);
    expect(region?.contains(save)).toBe(true);
  });
});

describe('late answers', () => {
  it('are dropped when the panel has moved on to another document', async () => {
    let late: (listing: unknown) => void = () => {};
    provider.listRecovery
      .mockImplementationOnce(() => new Promise((resolve) => (late = resolve)))
      .mockResolvedValueOnce({ points: [{ ...POINT, id: '2000-v7', serverVersion: 7 }], restoreInPlace: false });
    const { rerender } = renderPanel('doc-1');
    await act(async () => {});
    rerender(<VersionHistoryPanel docId="doc-2" docName="Other" onClose={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /v7/ })).toBeTruthy();

    await act(async () => late({ points: [POINT], restoreInPlace: false }));
    expect(screen.queryByRole('button', { name: /v3/ })).toBeNull();
    expect(screen.getByRole('button', { name: /v7/ })).toBeTruthy();
  });
});
