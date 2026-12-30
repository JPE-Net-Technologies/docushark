/**
 * What somebody who only views a workspace is offered: nothing that the workspace would refuse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';

vi.mock('../store/relayDocumentStore', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../store/relayDocumentStore')>();
  return { ...mod, isCloudSignedIn: () => true, useIsCloudSignedIn: () => true };
});
vi.mock('../store/connectionStore', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../store/connectionStore')>();
  return { ...mod, useRelaySessionUsable: () => true };
});

import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { useStyleProfileStore, type StyleProfile } from '../store/styleProfileStore';
import { useCollectionStore } from '../store/collectionStore';
import { useConfirmStore } from './confirm/confirmStore';
import { DocumentsHome } from './home/DocumentsHome';
import { useDocumentBrowserModel } from './settings/useDocumentBrowserModel';
import { StyleProfilePanel } from './StyleProfilePanel';
import { useProfileActions } from './styleProfile/useProfileActions';

const said = () => useNotificationStore.getState().notifications.map((n) => n.message);
const style = (id: string, scope: 'local' | 'workspace'): StyleProfile => ({
  id, name: id, scope, createdAt: 1, favorite: false, properties: { fill: '#dbe7f5', stroke: '#4a6fa5', strokeWidth: 2, opacity: 1 },
});
const signInAs = (role: 'member' | 'viewer') =>
  useConnectionStore.setState({ user: { id: 'dev', username: 'dev', role } });

describe.each([
  ['member', true],
  ['viewer', false],
] as const)('a %s', (role, adds) => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false, onchange: null,
    }));
    signInAs(role);
    // A way to the workspace, which nothing here waits for an answer from.
    const unanswered = () => new Promise(() => {});
    useRelayDocumentStore.getState().setProvider({ getCollections: unanswered, setCollections: unanswered } as never);
  });
  afterEach(() => {
    cleanup();
    useRelayDocumentStore.getState().setProvider(null);
    vi.unstubAllGlobals();
    useConnectionStore.setState({ user: null });
  });

  it(`is ${adds ? '' : 'not '}asked whether a collection is the workspace’s`, async () => {
    const { result } = renderHook(() => useDocumentBrowserModel());
    act(() => void result.current.handleCreateCollection());
    const asked = useConfirmStore.getState().current;
    expect(asked).toMatchObject({ title: 'New collection' });
    expect(Boolean(asked && 'choice' in asked && asked.choice)).toBe(adds);
    await act(async () => useConfirmStore.getState()._resolve(null));
  });

  it(`is ${adds ? '' : 'not '}offered to save a style to the workspace`, () => {
    useStyleProfileStore.setState({ profiles: [style('Buoys', 'local')] });
    render(<StyleProfilePanel />);
    fireEvent.contextMenu(screen.getAllByText('Buoys')[0] as HTMLElement);
    expect(screen.getByText('Duplicate')).toBeTruthy();
    expect(screen.queryAllByText('Sync to workspace')).toHaveLength(adds ? 1 : 0);
  });

  it(`can ${adds ? '' : 'not '}change a style of the workspace’s${adds ? '' : ', and is told'}`, async () => {
    useStyleProfileStore.setState({ profiles: [style('Theirs', 'workspace'), style('Mine', 'local')] });
    useNotificationStore.getState().dismissAll();
    const { result } = renderHook(() => useProfileActions([]));
    const names = () => useStyleProfileStore.getState().profiles.map((p) => `${p.name}${p.favorite ? '*' : ''}`);
    act(() => {
      result.current.renameProfile('Theirs', 'Renamed');
      result.current.toggleFavorite('Theirs');
      result.current.renameProfile('Mine', 'My own');
    });
    expect(names()).toEqual([adds ? 'Renamed*' : 'Theirs', 'My own']);
    act(() => void result.current.deleteProfileById(style('Theirs', 'workspace')));
    expect(Boolean(useConfirmStore.getState().current)).toBe(adds);
    await act(async () => useConfirmStore.getState()._resolve(false));
    expect(new Set(said())).toEqual(new Set(adds ? [] : ['You can only view this workspace, so its styles stay as they are.']));
  });

  it(`can ${adds ? '' : 'not '}make a collection for several of the workspace’s documents`, async () => {
    const meta = (id: string) => ({ id, name: id, pageCount: 1, createdAt: 1, modifiedAt: 1, isRelayDocument: true });
    act(() => ['a', 'b'].forEach((id) => useDocumentRegistry.getState().registerRemote(meta(id), 'relay', adds ? 'editor' : 'viewer')));
    useCollectionStore.getState().reset();
    useNotificationStore.getState().dismissAll();
    const { result } = renderHook(() => useDocumentBrowserModel());
    act(() => ['a', 'b'].forEach((id) => result.current.handleSelectToggle(id, { shift: false, meta: true })));
    act(() => void result.current.handleBulkAssignNewCollection());
    await act(async () => useConfirmStore.getState()._resolve('Spring cruise'));
    const made = Object.values(useCollectionStore.getState().collections).map((c) => `${c.name} (${c.scope})`);
    expect(made).toEqual(adds ? ['Spring cruise (workspace)'] : []);
    expect(said()).toEqual(adds ? [] : ['You can only view this workspace, so its collections stay as they are.']);
    act(() => ['a', 'b'].forEach((id) => useDocumentRegistry.getState().removeDocument(id)));
  });

  it(`is ${adds ? '' : 'not '}offered to move a document of their own to the workspace`, () => {
    act(() => useDocumentRegistry.getState().registerLocal({ id: 'mine', name: 'Mine', pageCount: 1, createdAt: 1, modifiedAt: 1 }));
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    expect(screen.getAllByText('Mine').length).toBeGreaterThan(0);
    expect(screen.queryAllByRole('button', { name: 'Move to Cloud' })).toHaveLength(adds ? 1 : 0);
    act(() => useDocumentRegistry.getState().removeDocument('mine'));
  });

  it('sees in the menu beside New what can be made', () => {
    render(<DocumentsHome onLeaveToEditor={() => {}} />);
    fireEvent.click(screen.getByTitle('Choose where to create the document'));
    const name = adds ? 'New workspace document' : 'New workspace document (you can only view this workspace)';
    expect(screen.getByRole('menuitem', { name })).toHaveProperty('disabled', !adds);
    expect(screen.getByRole('menuitem', { name: 'New local document' })).toHaveProperty('disabled', false);
  });
});
