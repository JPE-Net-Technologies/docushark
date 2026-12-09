/**
 * What each entry of the Documents sidebar lists.
 *
 * The choice used to live in two places. The sidebar started at "All documents"
 * on every visit, while the registry kept, and saved, the types of the last
 * choice. After Local, "All documents" listed only local documents, even after
 * a reload, and "Shared with me" listed offline copies only.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

import { useDocumentBrowserModel, type FilterMode } from './useDocumentBrowserModel';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { useConnectionStore } from '../../store/connectionStore';
import { useUserStore } from '../../store/userStore';
import { clearRememberedWorkspaceId } from '../../store/activeWorkspace';
import type { DocumentMetadata } from '../../types/Document';

const REGISTRY_KEY = 'docushark-document-registry';
const RELAY = 'relay.example:9876';

/** An unsigned token naming one workspace: the registry stamps and lists by it. */
function tokenForWs(id: string): string {
  const b64 = (o: unknown) =>
    btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'RS256' })}.${b64({ wsp: [{ id, role: 'member' }] })}.sig`;
}

function meta(id: string, ownerId?: string): DocumentMetadata {
  return { id, name: id, pageCount: 1, createdAt: 0, modifiedAt: 0, ...(ownerId ? { ownerId } : {}) };
}

const EVERYTHING = ['cloud-mine', 'cloud-theirs', 'local', 'offline-mine', 'offline-theirs'];

/** The ids the browser lists, sorted. */
function listed(result: { current: ReturnType<typeof useDocumentBrowserModel> }): string[] {
  return result.current.documentList.map((d) => d.id).sort();
}

describe('what each sidebar entry lists', () => {
  beforeEach(() => {
    cleanup();
    localStorage.removeItem(REGISTRY_KEY);
    const registry = useDocumentRegistry.getState();
    registry.reset();
    useConnectionStore.getState().reset();
    clearRememberedWorkspaceId();
    useConnectionStore.getState().setToken(tokenForWs('ws-a'));
    useUserStore.setState({ currentUser: { id: 'me', displayName: 'Me', username: 'me', role: 'user' } });

    registry.registerLocal(meta('local'));
    registry.registerRemote(meta('cloud-mine', 'me'), RELAY, 'owner', 'synced');
    registry.registerRemote(meta('cloud-theirs', 'them'), RELAY, 'editor', 'synced');
    registry.registerRemote(meta('offline-mine', 'me'), RELAY, 'owner', 'synced');
    registry.registerRemote(meta('offline-theirs', 'them'), RELAY, 'editor', 'synced');
    registry.convertToCached('offline-mine');
    registry.convertToCached('offline-theirs');
  });

  it('"All documents" lists everything again on the next visit, after Local', () => {
    const first = renderHook(() => useDocumentBrowserModel());
    act(() => first.result.current.setFilterMode('local'));
    expect(listed(first.result)).toEqual(['local']);
    first.unmount();

    const second = renderHook(() => useDocumentBrowserModel());
    expect(second.result.current.filterMode).toBe('all');
    expect(listed(second.result)).toEqual(EVERYTHING);
  });

  it('ignores a choice an earlier version saved', async () => {
    const saved = JSON.parse(localStorage.getItem(REGISTRY_KEY) ?? 'null') as { state: Record<string, unknown> };
    expect(saved.state['entries']).toBeDefined();
    saved.state['filter'] = { types: ['local'] };
    useDocumentRegistry.getState().reset();
    localStorage.setItem(REGISTRY_KEY, JSON.stringify(saved));
    await useDocumentRegistry.persist.rehydrate();

    const { result } = renderHook(() => useDocumentBrowserModel());
    expect(listed(result)).toEqual(EVERYTHING);
  });

  it('leaves out a type of document this version does not know', () => {
    const { entries } = useDocumentRegistry.getState();
    const later = { ...entries['local']!, record: { ...entries['local']!.record, id: 'later', type: 'later' } } as never;
    useDocumentRegistry.setState({ entries: { ...entries, later } });

    const { result } = renderHook(() => useDocumentBrowserModel());
    expect(listed(result)).toEqual(EVERYTHING);
  });

  it('"Shared with me" lists other people\'s documents, with or without an offline copy', () => {
    const { result } = renderHook(() => useDocumentBrowserModel());
    act(() => result.current.setFilterMode('shared'));
    expect(listed(result)).toEqual(['cloud-theirs', 'offline-theirs']);
  });

  it('every entry lists as many documents as it counts', () => {
    const { result } = renderHook(() => useDocumentBrowserModel());
    const counts = result.current.documentCounts;
    const expected: Record<FilterMode, number> = {
      all: counts.total,
      local: counts.local,
      relay: counts.relay,
      cached: counts.cached,
      shared: counts.shared,
    };
    const modes: FilterMode[] = ['shared', 'local', 'cached', 'relay', 'all'];
    for (const mode of modes) {
      act(() => result.current.setFilterMode(mode));
      expect([mode, listed(result).length]).toEqual([mode, expected[mode]]);
    }
  });
});
