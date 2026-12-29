/**
 * Move to Cloud on the open document (DSK-308). The move swaps the document's
 * local entry for the workspace one, and dropping the local entry cleared the
 * active document. The list doesn't set it again, so everything that asks
 * which document is open saw none: Share said "Open a document to share it."
 * for the document just moved so that it could be shared.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

vi.mock('../../store/relayDocumentStore', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../store/relayDocumentStore')>();
  return { ...mod, useIsCloudSignedIn: () => true };
});
vi.mock('../../store/connectionStore', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../store/connectionStore')>();
  return { ...mod, useRelaySessionUsable: () => true };
});
const { transferToRelay } = vi.hoisted(() => ({ transferToRelay: vi.fn(async () => ({ success: true })) }));
vi.mock('../../services/DocumentTransferService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../services/DocumentTransferService')>();
  return { ...mod, getTransferService: () => ({ transferToRelay }) };
});
vi.mock('../../collaboration/ensureCollabSession', () => ({ ensureCollabSessionForDoc: vi.fn(async () => {}) }));
vi.mock('../../collaboration', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../collaboration')>();
  return { ...mod, purgeLocalDocRoom: vi.fn(async () => {}) };
});

import { useDocumentBrowserModel } from './useDocumentBrowserModel';
import { usePersistenceStore } from '../../store/persistenceStore';
import { useRelayDocumentStore } from '../../store/relayDocumentStore';
import { useDocumentRegistry, getActiveDocumentRecord } from '../../store/documentRegistry';
import { useConnectionStore } from '../../store/connectionStore';
import { useNotificationStore } from '../../store/notificationStore';
import { useUserStore } from '../../store/userStore';

describe('Move to Cloud on the open document (DSK-308)', () => {
  beforeEach(() => {
    cleanup();
    localStorage.clear();
    useDocumentRegistry.getState().clearAll();
    useUserStore.setState({
      currentUser: { id: 'user-1', username: 'test-user', displayName: 'Test User', role: 'user' },
    });
  });

  it('leaves the moved document the open one', async () => {
    const persistence = usePersistenceStore.getState();
    persistence.newDocument('Field notes');
    usePersistenceStore.getState().saveDocument();
    const id = usePersistenceStore.getState().currentDocumentId!;
    expect(useDocumentRegistry.getState().activeDocumentId).toBe(id);

    // The workspace lists the moved document, as the relay does.
    useRelayDocumentStore.setState({
      fetchDocumentList: async () => {
        const meta = usePersistenceStore.getState().documents[id]!;
        useDocumentRegistry.getState().registerRemote({ ...meta, isRelayDocument: true }, 'relay-a', 'owner', 'synced');
        return true;
      },
    });

    const { result } = renderHook(() => useDocumentBrowserModel());
    await act(async () => {
      await result.current.handlePublishToRelay(id);
    });

    expect(useDocumentRegistry.getState().activeDocumentId).toBe(id);
    expect(getActiveDocumentRecord()?.type).toBe('remote');
  });

  it('waits for room: moved to a full workspace, it could no longer be edited', async () => {
    usePersistenceStore.getState().newDocument('Field notes');
    usePersistenceStore.getState().saveDocument();
    const id = usePersistenceStore.getState().currentDocumentId!;
    transferToRelay.mockClear();
    // The user store follows the connection's user, so they're named there.
    useConnectionStore.setState({ user: { id: 'user-1', username: 'test-user', role: 'member' }, refusedForRoomAt: Date.now() });

    const { result } = renderHook(() => useDocumentBrowserModel());
    await act(() => result.current.handlePublishToRelay(id));
    useConnectionStore.setState({ user: null, refusedForRoomAt: null });

    expect(transferToRelay).not.toHaveBeenCalled();
    expect(getActiveDocumentRecord()?.type).toBe('local');
    expect(useNotificationStore.getState().notifications.map((n) => n.message)).toContain(
      "Your workspace is full right now. Move the document when there's room.",
    );
  });
});
