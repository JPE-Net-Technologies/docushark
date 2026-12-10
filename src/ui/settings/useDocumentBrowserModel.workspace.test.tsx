/**
 * The Documents list follows the workspace (DSK-320). Switching to one without
 * documents changes no entry, and the last workspace's stayed listed and counted.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

import { useDocumentBrowserModel } from './useDocumentBrowserModel';
import { clearRememberedWorkspaceId } from '../../store/activeWorkspace';
import { useConnectionStore } from '../../store/connectionStore';
import { useDocumentRegistry } from '../../store/documentRegistry';

const signInTo = (id: string) =>
  useConnectionStore.getState().setToken(`x.${btoa(JSON.stringify({ wsp: [{ id, role: 'member' }] }))}.x`, null);
const meta = (id: string) => ({ id, name: id, pageCount: 1, createdAt: 0, modifiedAt: 0 });

beforeEach(() => {
  cleanup();
  useDocumentRegistry.getState().reset();
  useConnectionStore.getState().reset();
  clearRememberedWorkspaceId();
});

it('lists and counts the new workspace’s documents after a switch, even when it has none', () => {
  signInTo('ws-a');
  useDocumentRegistry.getState().registerLocal(meta('mine'));
  useDocumentRegistry.getState().registerRemote(meta('plan'), 'relay', 'owner', 'synced');
  const { result } = renderHook(() => useDocumentBrowserModel());
  expect(result.current.documentList.map((d) => d.id).sort()).toEqual(['mine', 'plan']);

  act(() => signInTo('ws-b'));
  expect(result.current.documentList.map((d) => d.id)).toEqual(['mine']);
  expect([result.current.documentCounts.total, result.current.documentCounts.relay]).toEqual([1, 0]);

  act(() => signInTo('ws-a'));
  expect(result.current.documentCounts.total).toBe(2);
});

describe('signed out', () => {
  it('still lists the workspace’s documents', () => {
    signInTo('ws-a');
    useDocumentRegistry.getState().registerRemote(meta('plan'), 'relay', 'owner', 'synced');
    const { result } = renderHook(() => useDocumentBrowserModel());
    act(() => useConnectionStore.getState().reset());
    expect(result.current.documentList.map((d) => d.id)).toEqual(['plan']);
  });
});
