/**
 * The version history panel (DSK-272): Restore for those who can use it,
 * "Restoring…" until the restored copy opens, and Save to local through the
 * local index with the version's own images. DSK-43: a relay that restores in
 * place says so with the list, and its ack carries the document's own id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { DiagramDocument } from '../types/Document';

/** Whether doc-1 is live: owned by an active collaboration session's CRDT. */
const collab = vi.hoisted(() => ({ live: false }));

const provider = vi.hoisted(() => ({
  listRecovery: vi.fn(),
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
vi.mock('../collaboration/collaborationStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../collaboration/collaborationStore')>()),
  isCollabContentDoc: (docId: string) => collab.live && docId === 'doc-1',
}));

import {
  RESTORE_AS_NEW_COPY_DETAILS,
  RESTORE_IN_PLACE_DETAILS,
  RESTORE_OWNERS_ONLY,
  RESTORED_IN_PLACE,
  VersionHistoryPanel,
} from './VersionHistoryPanel';
import { confirmDialog } from './confirm/confirmStore';
import { repointShareLink } from '../share/publishFlow';
import { webClient } from '../api/webClient';
import { useNotificationStore } from '../store/notificationStore';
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

const messages = () => useNotificationStore.getState().notifications.map((n) => n.message);

beforeEach(() => {
  vi.clearAllMocks();
  collab.live = false;
  useNotificationStore.setState({ notifications: [] });
  provider.listRecovery.mockResolvedValue({ points: [POINT], restoreInPlace: false });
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
    expect(onRestored).toHaveBeenCalledWith('doc-2', { inPlace: false });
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

describe('Restore in place (DSK-43)', () => {
  /** What an in-place relay answers for a published document: the publish fields are for older editors. */
  const PUBLISHED_IN_PLACE_ACK = {
    newDocId: 'doc-1',
    serverVersion: 9,
    publishCarried: true,
    publishArtifactKey: 'artifact-key',
    publishManifestKey: 'manifest-key',
    publishBytes: 10,
  };

  async function restore(props: Partial<Parameters<typeof VersionHistoryPanel>[0]> = {}) {
    const opened = await openVersion(props);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    });
    return opened;
  }

  it('says, before a restore as a new copy, that everyone else’s copy goes to their Trash', async () => {
    asRemote('owner', 'member');
    provider.restoreRecoveryPoint.mockResolvedValue({ newDocId: 'doc-2', serverVersion: 1 });
    await restore({ onRestored: vi.fn() });
    expect(vi.mocked(confirmDialog)).toHaveBeenCalledWith(
      expect.objectContaining({ details: RESTORE_AS_NEW_COPY_DETAILS }),
    );
  });

  it('says, before an in-place restore, that this document changes for everyone and its current state is kept', async () => {
    asRemote('owner', 'member');
    provider.listRecovery.mockResolvedValue({ points: [POINT], restoreInPlace: true });
    provider.restoreRecoveryPoint.mockResolvedValue(PUBLISHED_IN_PLACE_ACK);
    await restore();
    expect(vi.mocked(confirmDialog)).toHaveBeenCalledWith(
      expect.objectContaining({ details: RESTORE_IN_PLACE_DETAILS }),
    );
  });

  it('in a live session: leaves the share link alone, opens nothing, and closes', async () => {
    asRemote('owner', 'member');
    collab.live = true;
    provider.listRecovery.mockResolvedValue({ points: [POINT], restoreInPlace: true });
    provider.restoreRecoveryPoint.mockResolvedValue(PUBLISHED_IN_PLACE_ACK);
    const onRestored = vi.fn();
    const { onClose } = await restore({ onRestored });

    expect(vi.mocked(repointShareLink)).not.toHaveBeenCalled();
    expect(vi.mocked(webClient.revokeShareLink)).not.toHaveBeenCalled();
    // The relay's sync frame brings the change; a REST reload would fight the CRDT.
    expect(onRestored).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect(messages()).toContain(RESTORED_IN_PLACE);
  });

  it('in a session that isn’t live: reloads this document, then closes', async () => {
    asRemote('owner', 'member');
    provider.listRecovery.mockResolvedValue({ points: [POINT], restoreInPlace: true });
    provider.restoreRecoveryPoint.mockResolvedValue({ newDocId: 'doc-1', serverVersion: 9 });
    let reloaded: () => void = () => {};
    const onRestored = vi.fn(() => new Promise<void>((resolve) => (reloaded = resolve)));
    const { onClose } = await restore({ onRestored });

    expect(onRestored).toHaveBeenCalledWith('doc-1', { inPlace: true });
    expect(vi.mocked(webClient.revokeShareLink)).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => reloaded());
    expect(onClose).toHaveBeenCalled();
    expect(messages()).toContain(RESTORED_IN_PLACE);
  });

  describe('the panel was closed while it restored', () => {
    const ACKS = { 'in place': { newDocId: 'doc-1', serverVersion: 9 }, 'as a new copy': { newDocId: 'doc-2', serverVersion: 1 } };
    /** Restore, close the panel, and be in this document when the workspace answers. */
    async function closeAndBeIn(currentDocumentId: string, ack: object) {
      asRemote('owner', 'member');
      let answer: (ack: object) => void = () => {};
      provider.restoreRecoveryPoint.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const onRestored = vi.fn();
      const { onClose } = await restore({ onRestored });
      cleanup();
      usePersistenceStore.setState({ currentDocumentId });
      await act(async () => answer(ack));
      expect(messages()).toHaveLength(1);
      // It may be open again by now, for another document.
      expect(onClose).not.toHaveBeenCalled();
      return onRestored.mock.calls;
    }
    afterEach(() => usePersistenceStore.setState({ currentDocumentId: null }));

    it.each(Object.entries(ACKS))('%s: it isn’t opened over a document that somebody went on to', async (_, ack) => {
      expect(await closeAndBeIn('another', ack)).toEqual([]);
    });

    it.each(Object.entries(ACKS))('%s: what’s still open is replaced by it', async (how, ack) => {
      expect(await closeAndBeIn('doc-1', ack)).toEqual([[ack.newDocId, { inPlace: how === 'in place' }]]);
    });
  });

  it('follows the ack, not the list: a new id is still opened as a new copy', async () => {
    asRemote('owner', 'member');
    provider.listRecovery.mockResolvedValue({ points: [POINT], restoreInPlace: true });
    provider.restoreRecoveryPoint.mockResolvedValue({ newDocId: 'doc-2', serverVersion: 1 });
    const onRestored = vi.fn();
    await restore({ onRestored });
    expect(onRestored).toHaveBeenCalledWith('doc-2', { inPlace: false });
    // Nothing was carried, so the retired id's link is darkened, as before.
    expect(vi.mocked(webClient.revokeShareLink)).toHaveBeenCalledWith('doc-1');
    expect(messages()).not.toContain(RESTORED_IN_PLACE);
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
