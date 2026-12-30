/**
 * The sidebar says whose each collection is: the workspace's own, under its name, or this device's. Signed in
 * and switched as the app does it, against a relay that keeps two workspaces apart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const h = vi.hoisted(() => ({ phone: false }));
vi.mock('../layout/useMobileAdaptation', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../layout/useMobileAdaptation')>();
  return { ...mod, readMobileActive: () => h.phone };
});

import { useCollaborationStore } from '../../collaboration/collaborationStore';
import { switchWorkspace } from '../../services/switchWorkspace';
import { useCollectionStore } from '../../store/collectionStore';
import { useConnectionStore } from '../../store/connectionStore';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { useNotificationStore } from '../../store/notificationStore';
import { useRelayDocumentStore } from '../../store/relayDocumentStore';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { collectionsAsked, collectionsHere } from '../../store/workspaceCollections';
import { closeWorkspaces, holdBack, openWorkspaces, relay, settled, signInTo, takeOnSessionIn } from '../../test/twoWorkspaces';
import { useCloudSignInStore } from '../cloud/cloudSignInStore';
import { ConfirmDialogHost } from '../confirm/ConfirmDialog';
import { useConfirmStore } from '../confirm/confirmStore';
import { DOCUMENTS_COMPACT_QUERY } from '../layout/useMediaQuery';
import { DocumentsHome } from './DocumentsHome';

const known = () => waitFor(() => expect(collectionsHere()).toBe('known'));
const signIn = async (id = 'ws-a') => {
  await act(() => signInTo(id));
  await known();
};
const switchTo = (id: string) => act(() => switchWorkspace(id));
const readAgain = () => act(async () => {
  await useRelayDocumentStore.getState().fetchDocumentList();
  await settled();
});
const open = () => render(<><DocumentsHome onLeaveToEditor={() => {}} /><ConfirmDialogHost /></>);
const mine = (name: string) => {
  let id = '';
  act(() => void (id = useCollectionStore.getState().createCollection(name, undefined, 'local')));
  return id;
};
const has = (id: string) => useCollectionStore.getState().collections[id] !== undefined;

/** The sidebar's collections with their counts, those of one place or all. */
const listed = (within: Element = document.querySelector('.dh-nav')!) =>
  [...within.querySelectorAll('.dh-collection-row')].map(
    (row) => `${row.querySelector('.dh-nav-label')!.textContent} ${row.querySelector('.dh-nav-count')!.textContent}`,
  );
const place = (name: string) => screen.getByRole('group', { name });
const places = () => screen.queryAllByRole('group').filter((group) => group.closest('.dh-nav')).map((group) => group.getAttribute('aria-labelledby') && document.getElementById(group.getAttribute('aria-labelledby')!)!.textContent);
const choose = (name: string, inside: HTMLElement = document.querySelector('.dh-nav')!) =>
  fireEvent.click(within(inside).getByRole('button', { name: new RegExp(`^${name}`) }));
/** What the page over the list is called, and where it says that lives. */
const title = () => document.querySelector('.dh-crumb strong')!.textContent;
const where = () => document.querySelector('.dh-crumb-place')?.textContent;
const actionsOf = (name: string) =>
  [...document.querySelectorAll('.dh-collection-row')]
    .find((row) => row.querySelector('.dh-nav-label')!.textContent === name)!
    .querySelector<HTMLElement>('[title="Collection actions"]');
/** Ask for a new collection, and answer what's asked. */
const start = () => fireEvent.click(screen.getByRole('button', { name: 'New collection' }));
const name = (value: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Collection name' }), { target: { value } });
const create = () => act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Create' })));
const messages = () => useNotificationStore.getState().notifications.map((n) => n.message);
const localDocument = (id: string) =>
  act(() => useDocumentRegistry.getState().registerLocal({ id, name: id, pageCount: 1, createdAt: 1, modifiedAt: 1 }));

beforeEach(() => {
  h.phone = false;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: h.phone && query === DOCUMENTS_COMPACT_QUERY, media: query, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  }));
  useDocumentRegistry.getState().reset();
  useUIPreferencesStore.getState().setDocumentBrowserGroupBy('none');
  useConfirmStore.setState({ current: null, queue: [] });
  openWorkspaces();
});
afterEach(async () => {
  await act(settled);
  cleanup();
  await closeWorkspaces();
});

describe('the sidebar', () => {
  it('has the workspace’s collections under its name and this device’s under theirs, each in their own order', async () => {
    relay.workspaces['ws-a']!.collections = [
      { id: 'late', name: 'Late', order: 7 }, { id: 'ca', name: 'Early', order: 2 },
    ];
    await signIn();
    mine('Ideas');
    mine('Reading');
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    expect(places()).toEqual(['Harbour Survey', 'This device']);
    expect(listed(place('Harbour Survey'))).toEqual(['Early 1', 'Late 0']);
    expect(listed(place('This device'))).toEqual(['Ideas 0', 'Reading 0']);
    expect(screen.getAllByRole('button', { name: 'New collection' })).toHaveLength(1);
    expect(screen.queryByText('No collections yet')).toBeNull();
    // Whole, in tooltips, for a name that's cut short.
    expect(['Harbour Survey', 'Early', 'Ideas'].map((whole) => screen.queryAllByTitle(whole).length > 0)).toEqual([true, true, true]);
  });

  it('goes before the list’s own sections, when it’s grouped, in the same order', async () => {
    relay.workspaces['ws-a']!.collections = [{ id: 'ca', name: 'A collection', order: 5 }];
    const ideas = mine('Ideas');
    localDocument('note');
    act(() => useCollectionStore.getState().assignDocument('note', ideas));
    await signIn();
    useUIPreferencesStore.getState().setDocumentBrowserGroupBy('collection');
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    const sections = [...document.querySelectorAll('.document-browser__section-title')].map((section) => section.textContent);
    expect(sections).toEqual(['A collection', 'Ideas', 'Unassigned']);
  });

  it('has nothing for this device while there are no personal ones', async () => {
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    expect(places()).toEqual(['Harbour Survey']);
  });

  it('is one plain list for somebody signed out', () => {
    mine('Ideas');
    mine('Reading');
    open();
    expect(places()).toEqual([]);
    expect(listed()).toEqual(['Ideas 0', 'Reading 0']);
    expect(screen.queryByText('No collections yet')).toBeNull();
  });

  it('shows none that an earlier version stored without saying whose they are, until they’re read', async () => {
    await signIn();
    const theirs = { id: 'theirs', name: 'Whose?', order: 0, createdAt: 1, scope: 'workspace' as const };
    act(() => useCollectionStore.setState({ workspaceId: null, collections: { theirs } }));
    const held = holdBack(({ path }) => path === '/api/collections');
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    expect(listed()).toEqual([]);
    expect(within(place('Harbour Survey')).getByRole('status').textContent).toBe('Loading…');
    held.release();
    await waitFor(() => expect(listed()).toEqual(['A collection 1']));
  });

  it('keeps the workspace’s, with its documents, when the session has lapsed', async () => {
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    act(() => {
      useRelayDocumentStore.getState().setProvider(null);
      useRelayDocumentStore.setState({ authenticated: false });
      useConnectionStore.setState({ tokenExpiresAt: 1 });
    });
    expect(places()).toEqual(['Harbour Survey']);
    expect([listed(), actionsOf('A collection')]).toEqual([['A collection 1'], null]);
  });

  it('says what the icon of each place means', async () => {
    await signIn();
    mine('Ideas');
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    expect(within(place('Harbour Survey')).getByTitle('Everyone in this workspace sees these')).toBeTruthy();
    expect(within(place('This device')).getByTitle('Only on this device')).toBeTruthy();
  });

  it('counts the documents the row opens, not those of other workspaces or ones that are gone', async () => {
    const ideas = mine('Ideas');
    localDocument('note');
    act(() => ['note', 'deleted long ago'].forEach((id) => useCollectionStore.getState().assignDocument(id, ideas)));
    await signIn();
    // One listed in the other workspace, as registries keep them, with the same collection's id.
    act(() => {
      const { entries } = useDocumentRegistry.getState();
      const theirs = entries['doc-a']!;
      useDocumentRegistry.setState({
        entries: { ...entries, stray: { ...theirs, record: { ...theirs.record, id: 'stray', workspaceId: 'ws-b' } as typeof theirs.record } },
      });
      useCollectionStore.setState((s) => ({ assignments: { ...s.assignments, stray: 'ca' } }));
    });
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    expect(listed()).toEqual(['A collection 1', 'Ideas 1']);
    for (const name of ['A collection', 'Ideas']) {
      choose(name);
      expect(document.querySelector('.dh-crumb-count')!.textContent).toBe('1 item');
    }
  });

  it('draws a collection’s colour, and nothing for a value that isn’t one', async () => {
    relay.workspaces['ws-a']!.collections = [
      { id: 'ca', name: 'Red', order: 0, color: '#ef4444' }, { id: 'odd', name: 'Odd', order: 1, color: 'url(//example.test/x)' },
    ];
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    const [red, odd] = [...document.querySelectorAll<HTMLElement>('.dh-collection-dot')];
    expect(red!.style.backgroundColor).toBe('rgb(239, 68, 68)');
    expect(odd!.style.cssText).toBe('');
  });
});

describe('a chosen collection', () => {
  it('says over its documents where it lives, so that two of one name can be told apart', async () => {
    relay.workspaces['ws-a']!.collections[0]!.name = 'Specs';
    await signIn();
    mine('Specs');
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    expect(where()).toBeUndefined();
    choose('Specs', place('Harbour Survey'));
    expect([title(), where()]).toEqual(['Specs', 'in Harbour Survey']);
    expect(document.querySelector<HTMLElement>('.dh-crumb strong')!.title).toBe('Specs');
    choose('Specs', place('This device'));
    expect([title(), where()]).toEqual(['Specs', 'on this device']);
  });

  it('is marked in the sidebar while its documents are on the screen, not the Trash', () => {
    mine('Ideas');
    open();
    choose('Ideas');
    const marked = () => document.querySelectorAll('.dh-collection[aria-current="page"]').length;
    expect(marked()).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: /^Trash/ }));
    expect(marked()).toBe(0);
  });

  it('keeps its own capitals in the search field', async () => {
    mine('Q3 Planning');
    open();
    choose('Q3 Planning');
    expect(screen.getByPlaceholderText('Search Q3 Planning…')).toBeTruthy();
  });

  it.each([
    ['is deleted elsewhere', async () => {
      relay.workspaces['ws-a']!.collections = [];
      await readAgain();
    }],
    ['is another workspace’s after a switch', () => switchTo('ws-b')],
    ['is a workspace’s that was signed out of', async () => act(() => useCollaborationStore.getState().stopSession())],
    ['is deleted here', async () => {
      fireEvent.click(actionsOf('A collection')!);
      fireEvent.click(screen.getByRole('menuitem', { name: /^Delete collection/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete collection' }));
      await act(settled);
    }],
  ])('returns the list to All documents when it %s', async (_, goes) => {
    localDocument('note');
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    fireEvent.click(screen.getByRole('button', { name: /^Local/ }));
    choose('A collection');
    expect([title(), screen.queryByText('note')]).toEqual(['A collection', null]);
    await goes();
    await waitFor(() => expect(has('ca')).toBe(false));
    expect([title(), where()]).toEqual(['All documents', undefined]);
    expect(screen.getByText('note')).toBeTruthy();
    const on = [...document.querySelectorAll('.dh-nav .dh-nav-item--on .dh-nav-label')].map((label) => label.textContent);
    expect(on).toEqual(['All documents']);
  });

  it('doesn’t take the list back when it couldn’t be deleted after all', async () => {
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    choose('A collection');
    relay.instead = ({ method }) => (method === 'PUT' ? 403 : undefined);
    fireEvent.click(actionsOf('A collection')!);
    fireEvent.click(screen.getByRole('menuitem', { name: /^Delete collection/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete collection' }));
    await waitFor(() => expect(messages()).toHaveLength(1));
    expect(listed()).toEqual(['A collection 1']);
    expect(title()).toBe('All documents');
  });
});

describe('after a switch', () => {
  it('says B’s are loading, under B’s name, and shows none of A’s', async () => {
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    const held = holdBack(({ path }) => path === '/api/collections');
    await switchTo('ws-b');
    await screen.findByRole('group', { name: 'North Pier' });
    expect(places()).toEqual(['North Pier']);
    expect(within(place('North Pier')).getByRole('status').textContent).toBe('Loading…');
    expect(listed()).toEqual([]);
    expect(screen.queryByText('No collections yet')).toBeNull();
    await held.asked();
    held.release();
    await waitFor(() => expect(listed(place('North Pier'))).toEqual(['B collection 1']));
    expect(screen.queryByText('Loading…')).toBeNull();
  });

  it('never has anything under the name of the one just left, however late the new name is read', async () => {
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    const seen = new Set<string>();
    const watch = new MutationObserver(() => {
      const [first] = places();
      if (useCollectionStore.getState().workspaceId !== 'ws-a') seen.add(String(first));
    });
    watch.observe(document.querySelector('.dh-nav')!, { subtree: true, childList: true, characterData: true });
    await switchTo('ws-b');
    await screen.findByRole('group', { name: 'North Pier' });
    watch.disconnect();
    expect([...seen].filter((name) => name !== 'North Pier' && name !== 'Cloud workspace')).toEqual([]);
  });

  it('has none of A’s chosen either, when another tab made the switch', async () => {
    await signIn();
    open();
    choose('A collection', await screen.findByRole('group', { name: 'Harbour Survey' }));
    expect([title(), where()]).toEqual(['A collection', 'in Harbour Survey']);
    await act(() => takeOnSessionIn('ws-b'));
    await screen.findByRole('group', { name: 'North Pier' });
    expect([title(), where()]).toEqual(['All documents', undefined]);
  });

  it('says they couldn’t be loaded, and has them after Try again', async () => {
    await signIn();
    open();
    await act(settled);
    let asked = 0;
    relay.instead = ({ path }) => {
      if (path === '/api/docs') asked += 1;
      return path === '/api/collections' ? 503 : undefined;
    };
    await switchTo('ws-b');
    await screen.findByText('These couldn’t be loaded.');
    await act(settled);
    expect(asked).toBe(1);
    expect(screen.queryByText('No collections yet')).toBeNull();
    relay.instead = () => undefined;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listed(place('North Pier'))).toEqual(['B collection 1']));
    expect(screen.queryByText('These couldn’t be loaded.')).toBeNull();
  });

  it('has them all once the workspace answers a change, when its documents couldn’t be read', async () => {
    await signIn();
    open();
    relay.instead = ({ path }) => (path === '/api/docs' ? 503 : undefined);
    await switchTo('ws-b');
    await screen.findByText('These couldn’t be loaded.');
    const add = async (called: string) => {
      start();
      name(called);
      await create();
      await waitFor(() => expect(relay.workspaces['ws-b']!.collections.map((c) => c.name)).toContain(called));
      await act(settled);
    };
    await add('Tenders');
    // The documents still can't be read, so which are in it isn't known, and none is passed off as empty.
    expect(listed()).toEqual([]);
    expect(screen.getByText('These couldn’t be loaded.')).toBeTruthy();
    relay.instead = () => undefined;
    await add('Drawings');
    await waitFor(() => expect(listed(place('North Pier'))).toEqual(['B collection 1', 'Tenders 0', 'Drawings 0']));
  });

  it('asks for them itself when nothing has, as while there’s no connection at the start', async () => {
    await signIn();
    // Stored by a version that didn't say whose they are, and not read since.
    act(() => {
      useCollectionStore.setState({ workspaceId: null });
      useRelayDocumentStore.getState().setHostConnected(false);
    });
    collectionsAsked('another');
    relay.instead = () => 'unreachable';
    open();
    await screen.findByText('These couldn’t be loaded.');
    relay.instead = () => undefined;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(listed(place('Harbour Survey'))).toEqual(['A collection 1']));
  });

  it('asks for a new sign-in when the workspace refuses this one', async () => {
    await signIn();
    open();
    relay.instead = () => 401;
    await switchTo('ws-b');
    const signInAgain = await screen.findByRole('button', { name: 'Sign in' });
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    fireEvent.click(signInAgain);
    expect(useCloudSignInStore.getState().isOpen).toBe(true);
    act(() => useCloudSignInStore.setState({ isOpen: false }));
  });

  it('asks for a new sign-in when there’s no way to the workspace, rather than load for ever', async () => {
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    act(() => useRelayDocumentStore.getState().setProvider(null));
    await act(() => takeOnSessionIn('ws-b'));
    expect(collectionsHere()).toBe('loading');
    expect(within(place('North Pier')).getByRole('status').textContent).toBe('Sign in again to see these.');
  });

  it('says there are none only once that’s known', async () => {
    relay.workspaces['ws-b']!.collections = [];
    await signIn();
    open();
    await switchTo('ws-b');
    await waitFor(() => expect(collectionsHere()).toBe('known'));
    expect(within(place('North Pier')).getByText('No collections yet')).toBeTruthy();
  });
});

describe('a document that has become the workspace’s, or is no longer', () => {
  it('is in none of this device’s collections, however it got there', async () => {
    await signIn();
    open();
    localDocument('packing');
    const id = mine('Reading list');
    act(() => useCollectionStore.getState().assignDocument('packing', id));
    expect(listed(place('This device'))).toEqual(['Reading list 1']);
    relay.workspaces['ws-a']!.docs['packing'] = null; // another tab moved it, or the answer to this one's move was lost
    await readAgain();
    expect(listed(place('This device'))).toEqual(['Reading list 0']);
  });

  it('keeps its place on this device once it’s personal, whatever the workspace’s last list said', async () => {
    await signIn();
    open();
    await act(settled); // the page reads the list once more
    act(() => {
      useDocumentRegistry.getState().removeDocument('loose');
      useRelayDocumentStore.setState(({ relayDocuments: { loose: _moved, ...relayDocuments } }) => ({ relayDocuments }));
    });
    localDocument('loose');
    const id = mine('Reading list');
    act(() => useCollectionStore.getState().assignDocument('loose', id));
    expect(listed(place('This device'))).toEqual(['Reading list 1']);
    fireEvent.click(actionsOf('A collection')!);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Pink' }));
    await waitFor(() => expect(relay.workspaces['ws-a']!.collections[0]!.color).toBe('#ec4899'));
    expect(listed(place('This device'))).toEqual(['Reading list 1']);
  });
});

describe('a new collection', () => {
  it('goes to the workspace, named in the question, or to this device, and is then the chosen one', async () => {
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    start();
    const options = await screen.findAllByRole('radio');
    expect(options.map((option) => option.textContent)).toEqual(['Harbour Survey', 'This device']);
    name('Specs');
    await create();
    expect([title(), where()]).toEqual(['Specs', 'in Harbour Survey']);
    await waitFor(() => expect(relay.workspaces['ws-a']!.collections.map((c) => c.name)).toEqual(['A collection', 'Specs']));

    start();
    fireEvent.click(await screen.findByRole('radio', { name: 'This device' }));
    name('Ideas');
    await create();
    expect([title(), where()]).toEqual(['Ideas', 'on this device']);
    expect(listed(place('This device'))).toEqual(['Ideas 0']);
  });

  it('leaves the list grouped as it was', async () => {
    open();
    start();
    await screen.findByRole('textbox', { name: 'Collection name' });
    name('Ideas');
    await create();
    expect(title()).toBe('Ideas');
    expect(useUIPreferencesStore.getState().documentBrowserGroupBy).toBe('none');
  });

  it('has a name no longer than a workspace takes, as has one that’s renamed', async () => {
    mine('Ideas');
    open();
    const longest = async () => (await screen.findByRole<HTMLInputElement>('textbox', { name: 'Collection name' })).maxLength;
    start();
    expect(await longest()).toBe(120);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(actionsOf('Ideas')!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    expect(await longest()).toBe(120);
  });

  it('goes again, with the list, when it couldn’t be created', async () => {
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    relay.instead = ({ method }) => (method === 'PUT' ? 403 : undefined);
    start();
    await screen.findByRole('textbox', { name: 'Collection name' });
    name('Specs');
    await create();
    await waitFor(() => expect(messages()).toEqual(['“Specs” wasn’t created. You can’t change this workspace’s collections.']));
    expect([title(), listed().join()]).toEqual(['All documents', 'A collection 1']);
  });
});

describe('a selection', () => {
  const select = (name: string) => {
    const card = [...document.querySelectorAll<HTMLElement>('.document-card')].find((c) => c.textContent!.includes(name))!;
    fireEvent.click(within(card).getByTitle('Select'));
  };

  it('goes by the documents in it that they can change, and so does a new collection for it', async () => {
    relay.workspaces['ws-a']!.viewOnly = ['loose'];
    localDocument('note');
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    select('loose');
    expect(screen.queryByRole('button', { name: 'Add to collection' })).toBeNull();
    select('note');
    fireEvent.click(screen.getByRole('button', { name: 'Add to collection' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '+ New collection…' }));
    await screen.findByRole('textbox', { name: 'Collection name' });
    name('Notes');
    await create();
    const { collections, assignments } = useCollectionStore.getState();
    const made = Object.values(collections).find((c) => c.name === 'Notes')!;
    expect([made.scope, assignments['note'], assignments['loose']]).toEqual(['local', made.id, undefined]);
  });
});

describe('on a phone, where the sidebar is a drawer', () => {
  const drawer = () => screen.getByRole('button', { name: /navigation$/ }).getAttribute('aria-expanded') === 'true';
  const escape = () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' });

  it.each<[string, () => unknown, () => HTMLElement | null]>([
    ['a collection’s actions', () => fireEvent.click(actionsOf('Ideas')!), () => screen.queryByRole('dialog', { name: 'Ideas' })],
    ['a question', () => fireEvent.click(screen.getByRole('button', { name: 'New collection' })), () => screen.queryByRole('textbox', { name: 'Collection name' })],
  ])('Escape closes %s, and only the next one the drawer', async (_, ask, asked) => {
    h.phone = true;
    mine('Ideas');
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    ask();
    await waitFor(() => expect(asked()).toBeTruthy());
    escape();
    expect([asked(), drawer()]).toEqual([null, true]);
    escape();
    expect(drawer()).toBe(false);
  });
});

describe('what somebody may do with a collection', () => {
  it.each([['member', true], ['viewer', false]] as const)('for a %s of the workspace', async (role, may) => {
    relay.workspaces['ws-a']!.role = role;
    await signIn();
    mine('Ideas');
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    expect(Boolean(actionsOf('A collection'))).toBe(may);
    expect(actionsOf('Ideas')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'New collection' }));
    await screen.findByRole('textbox', { name: 'Collection name' });
    expect(screen.queryAllByRole('radio')).toHaveLength(may ? 2 : 0);
  });

  it('is nothing with the workspace’s once the session has ended', async () => {
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    expect(actionsOf('A collection')).toBeTruthy();
    relay.instead = () => 401;
    await act(async () => {
      await useRelayDocumentStore.getState().fetchDocumentList().catch(() => undefined);
      await settled();
    });
    expect(listed()).toEqual(['A collection 1']);
    expect(actionsOf('A collection')).toBeNull();
  });

  it.each<[string, () => void]>([
    ['drops', () => useRelayDocumentStore.getState().setHostConnected(false)],
    ['has no room', () => useConnectionStore.getState().setStatus('error', 'full', 'connections')],
  ])('stays while only the connection for live editing %s: changes don’t go over that', async (_, happen) => {
    await signIn();
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    act(happen);
    fireEvent.click(actionsOf('A collection')!);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Pink' }));
    await waitFor(() => expect(relay.workspaces['ws-a']!.collections[0]!.color).toBe('#ec4899'));
    expect(messages()).toEqual([]);
  });

  it('says of the workspace’s that it goes for everyone there, and of both that the documents stay', async () => {
    await signIn();
    mine('Ideas');
    open();
    await screen.findByRole('group', { name: 'Harbour Survey' });
    const question = async (name: string) => {
      fireEvent.click(actionsOf(name)!);
      fireEvent.click(screen.getByRole('menuitem', { name: /^Delete collection/ }));
      const asked = (await screen.findByRole('alertdialog')).querySelector('p')!.textContent;
      await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Cancel' })));
      expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'New collection' }));
      return asked;
    };
    expect(await question('A collection')).toBe('It goes for everyone in Harbour Survey. The documents in it stay.');
    expect(await question('Ideas')).toBe('The documents in it stay.');
    expect([has('ca'), listed().length]).toEqual([true, 2]);
  });

  it('and the keyboard stays with the collections when one is deleted', async () => {
    mine('Ideas');
    open();
    fireEvent.click(actionsOf('Ideas')!);
    fireEvent.click(screen.getByRole('menuitem', { name: /^Delete collection/ }));
    await screen.findByRole('alertdialog');
    const add = screen.getByRole('button', { name: 'New collection' });
    const focus = vi.spyOn(add, 'focus');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Delete collection' })));
    expect(listed()).toEqual([]);
    expect(document.activeElement).toBe(add);
    // The sidebar can be scrolled to its end, and stays there.
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
  });
});
