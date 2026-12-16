/**
 * Move to Personal fetches the workspace's latest copy and stores it before
 * the transfer reads it as the source. When this browser's storage has no room
 * for that copy, the move must stop: the transfer deletes the workspace's
 * document first, then saves the stored copy as the personal one, so carrying
 * on would keep an older copy and delete the newer document (DSK-315).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

const transferToPersonal = vi.hoisted(() => vi.fn(async () => ({ success: true })));
vi.mock('../../services/DocumentTransferService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../services/DocumentTransferService')>();
  return { ...mod, getTransferService: () => ({ transferToPersonal }) };
});
// The delete path purges the doc's local CRDT room (y-indexeddb), which jsdom lacks.
vi.mock('../../collaboration', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../collaboration')>();
  return { ...mod, purgeLocalDocRoom: vi.fn().mockResolvedValue(undefined) };
});

import { useDocumentBrowserModel } from './useDocumentBrowserModel';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { useRelayDocumentStore } from '../../store/relayDocumentStore';
import { useNotificationStore } from '../../store/notificationStore';
import { resetHeadroomPause } from '../../store/storageRoom';
import type { DiagramDocument } from '../../types/Document';

const key = (id: string) => `docushark-doc-${id}`;

/** A workspace document whose one shape holds `size` characters of text. */
function doc(id: string, size: number, modifiedAt: number): DiagramDocument {
  const shape = { id: 's1', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, rotation: 0, text: 'x'.repeat(size) };
  return {
    id,
    name: 'W',
    version: 2,
    createdAt: 1,
    modifiedAt,
    isRelayDocument: true,
    pages: { p1: { id: 'p1', name: 'P', shapes: { s1: shape }, shapeOrder: ['s1'], createdAt: 1, modifiedAt } },
    pageOrder: ['p1'],
    activePageId: 'p1',
  } as unknown as DiagramDocument;
}

describe('Move to Personal when the latest copy does not fit (DSK-315)', () => {
  beforeEach(() => {
    cleanup();
    resetHeadroomPause();
    localStorage.clear();
    transferToPersonal.mockClear();
    useNotificationStore.getState().dismissAll();
  });

  it('stops before the transfer: the workspace keeps the newer document, and the older copy stays as it was', async () => {
    // This device opened W before, so an older copy is stored. W has grown past
    // what the browser can store.
    const older = doc('w', 10, 1);
    localStorage.setItem(key('w'), JSON.stringify(older));
    useDocumentRegistry.setState({
      entries: { w: { record: { id: 'w', name: 'W', type: 'remote' }, isLoading: false } },
    } as never);
    const original = useRelayDocumentStore.getState().loadRelayDocument;
    useRelayDocumentStore.setState({ loadRelayDocument: vi.fn(async () => doc('w', 5_100_000, 5)) } as never);

    try {
      const { result } = renderHook(() => useDocumentBrowserModel());
      await act(async () => {
        await result.current.handleMoveToPersonal('w');
      });
    } finally {
      useRelayDocumentStore.setState({ loadRelayDocument: original } as never);
    }

    expect(transferToPersonal).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(key('w'))!).pages.p1.shapes.s1.text).toBe('x'.repeat(10));
    const messages = useNotificationStore.getState().notifications.map((n) => n.message);
    expect(
      messages.some(
        (m) => m.startsWith('Move to Personal failed') && m.includes('latest copy of “W”') && m.includes('Settings → Storage'),
      ),
    ).toBe(true);
  });
});
