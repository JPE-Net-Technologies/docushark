/**
 * The version history panel (DSK-272): Restore for those who can use it,
 * "Restoring…" until the restored copy opens, and Save to local through the
 * local index with the version's own images.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { DiagramDocument } from '../types/Document';

const provider = vi.hoisted(() => ({
  listRecoveryPoints: vi.fn(),
  captureRecoveryPoint: vi.fn(async () => undefined),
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

import { RESTORE_OWNERS_ONLY, VersionHistoryPanel } from './VersionHistoryPanel';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useUserStore } from '../store/userStore';
import { loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { createDocument } from '../types/Document';
import type { DocumentRegistryEntry } from '../types/DocumentRegistry';

const IMAGE_NOW = 'a'.repeat(64);
const IMAGE_THEN = 'b'.repeat(64);
const POINT = { id: '1000-v3', createdAt: Date.UTC(2026, 10, 28, 9, 30), serverVersion: 3, sizeBytes: 2048 };

/** The version: an image shape referring to IMAGE_THEN, served over a body whose array names IMAGE_NOW. */
function versionContent(): DiagramDocument {
  const doc = createDocument('Plan', 'doc-1', 'p1');
  const page = doc.pages['p1']!;
  page.shapes = {
    img: { id: 'img', type: 'image', x: 0, y: 0, width: 10, height: 10, blobRef: IMAGE_THEN } as never,
  };
  page.shapeOrder = ['img'];
  return { ...doc, blobReferences: [IMAGE_NOW] };
}

function asRemote(permission: 'owner' | 'editor', role: string) {
  useDocumentRegistry.setState({
    entries: {
      'doc-1': {
        record: { id: 'doc-1', name: 'Plan', type: 'remote', permission, ownerId: 'u-owner' },
        isLoading: false,
      } as unknown as DocumentRegistryEntry,
    },
  });
  useUserStore.setState({ currentUser: { id: 'u-me', username: 'me', displayName: 'Me', role } });
}

beforeEach(() => {
  vi.clearAllMocks();
  provider.listRecoveryPoints.mockResolvedValue([POINT]);
  provider.getRecoveryPointContent.mockResolvedValue(versionContent());
  provider.getDocument.mockResolvedValue(createDocument('Plan', 'doc-1', 'p1'));
});

afterEach(cleanup);

async function openVersion(props: Partial<Parameters<typeof VersionHistoryPanel>[0]> = {}) {
  const onClose = vi.fn();
  render(<VersionHistoryPanel docId="doc-1" docName="Plan" onClose={onClose} {...props} />);
  fireEvent.click(await screen.findByRole('button', { name: /v3/ }));
  // The actions show once the version's contents have loaded.
  await screen.findByRole('button', { name: 'Save to local' });
  return { onClose };
}

describe('Restore', () => {
  it('is offered to the owner', async () => {
    asRemote('owner', 'member');
    await openVersion();
    expect((screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(RESTORE_OWNERS_ONLY)).toBeNull();
  });

  it('is offered to a workspace owner', async () => {
    asRemote('editor', 'owner');
    await openVersion();
    expect((screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('is not offered to an editor who doesn’t own the document, and says why', async () => {
    asRemote('editor', 'member');
    await openVersion();
    expect((screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(RESTORE_OWNERS_ONLY)).toBeTruthy();
    // Save to local stays: it makes a copy of their own.
    expect((screen.getByRole('button', { name: 'Save to local' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('says "Restoring…" until the restored copy has opened, then closes', async () => {
    asRemote('owner', 'member');
    provider.restoreRecoveryPoint.mockResolvedValue({ newDocId: 'doc-2' });
    let opened: () => void = () => {};
    const onRestored = vi.fn(() => new Promise<void>((resolve) => (opened = resolve)));
    const onRestoreStart = vi.fn();
    const { onClose } = await openVersion({ onRestored, onRestoreStart });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    });
    expect(onRestoreStart).toHaveBeenCalled();
    expect(onRestored).toHaveBeenCalledWith('doc-2');
    expect(screen.getByRole('status').textContent).toContain('Restoring');
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => opened());
    expect(onClose).toHaveBeenCalled();
  });

  it('reports a failed restore as ended, and stays open without "Restoring…"', async () => {
    asRemote('owner', 'member');
    provider.restoreRecoveryPoint.mockRejectedValue(new Error('conflict'));
    const onRestoreEnd = vi.fn();
    const { onClose } = await openVersion({ onRestoreEnd });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    });
    expect(onRestoreEnd).toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Save to local', () => {
  it('adds the copy to the local index, with the version’s own images', async () => {
    asRemote('owner', 'member');
    await openVersion();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save to local' }));
    });

    const listed = usePersistenceStore.getState().getDocumentList();
    const copy = listed.find((m) => m.id !== 'doc-1' && m.name === 'Plan');
    expect(copy, 'the copy is in the index that cleanup and backups read').toBeDefined();
    const stored = loadDocumentFromStorage(copy!.id);
    // Cleanup keeps what the copy's own references name: the version's image,
    // not the current document's.
    expect(stored?.blobReferences).toEqual([IMAGE_THEN]);
    expect(provider.downloadBlobs).toHaveBeenCalledWith([IMAGE_THEN]);
  });
});
