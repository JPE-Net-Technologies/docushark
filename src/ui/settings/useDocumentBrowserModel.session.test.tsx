/**
 * The workspace's views follow the session, not the socket (DSK-94). The
 * socket is connected only while a workspace document is open, and drops with
 * the network: Cloud, Shared with me and Offline were hidden meanwhile, and a
 * dropped connection emptied Cloud, its documents having become offline ones.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

import { useDocumentBrowserModel } from './useDocumentBrowserModel';
import { clearRememberedWorkspaceId } from '../../store/activeWorkspace';
import { useConnectionStore } from '../../store/connectionStore';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { useRelayDocumentStore } from '../../store/relayDocumentStore';

const signInTo = (id: string) =>
  useConnectionStore.getState().setToken(`x.${btoa(JSON.stringify({ wsp: [{ id, role: 'member' }] }))}.x`, null);
const meta = (id: string) => ({ id, name: id, pageCount: 1, createdAt: 0, modifiedAt: 0 });

beforeEach(() => {
  cleanup();
  useDocumentRegistry.getState().reset();
  useConnectionStore.getState().reset();
  clearRememberedWorkspaceId();
});

describe("the workspace's views (DSK-94)", () => {
  it('show with a usable session and no live connection, and go with the session', () => {
    signInTo('ws-a');
    expect(useConnectionStore.getState().status).not.toBe('authenticated');
    const { result } = renderHook(() => useDocumentBrowserModel());
    expect(result.current.isInRelayMode).toBe(true);
    act(() => useConnectionStore.getState().reset());
    expect(result.current.isInRelayMode).toBe(false);
  });

  it('Cloud lists and counts the documents a dropped connection made offline', () => {
    signInTo('ws-a');
    useDocumentRegistry.getState().registerLocal(meta('mine'));
    useDocumentRegistry.getState().registerRemote(meta('plan'), 'relay', 'owner', 'synced');
    useDocumentRegistry.getState().registerRemote(meta('notes'), 'relay', 'owner', 'synced');
    const { result } = renderHook(() => useDocumentBrowserModel());
    act(() => result.current.setFilterMode('relay'));
    act(() => useDocumentRegistry.getState().convertToCached('plan'));
    expect(result.current.documentList.map((d) => d.id).sort()).toEqual(['notes', 'plan']);
    expect([result.current.documentCounts.relay, result.current.documentCounts.cached]).toEqual([2, 1]);
  });

  it('offer Edit permissions only while the provider is up: a session that ended keeps its token a while', () => {
    signInTo('ws-a');
    useRelayDocumentStore.setState({ authenticated: true });
    const { result } = renderHook(() => useDocumentBrowserModel());
    expect(result.current.cloudSignedIn).toBe(true);
    // A failed renewal ends the session and drops the provider; the token stays until it lapses.
    act(() => useRelayDocumentStore.setState({ authenticated: false }));
    expect(result.current.cloudSignedIn).toBe(false);
    expect(result.current.isInRelayMode).toBe(true);
  });
});
