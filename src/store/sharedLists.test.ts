/**
 * DocuShark in two tabs, each with its own copy of the stores: what one makes
 * stays when the other saves something, and shows there.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentMetadata } from '../types/Document';

async function openTab() {
  vi.resetModules();
  return {
    documents: (await import('./persistenceStore')).usePersistenceStore,
    registry: (await import('./documentRegistry')).useDocumentRegistry,
    collections: (await import('./collectionStore')).useCollectionStore,
    styles: (await import('./styleProfileStore')).useStyleProfileStore,
    shapes: (await import('./customShapeLibraryStore')).useCustomShapeLibraryStore,
    icons: (await import('./iconLibraryStore')).useIconLibraryStore,
    presets: (await import('./iconPresetStore')).useIconPresetStore,
    pages: (await import('./pendingSyncPages')).usePendingSyncPages,
    files: (await import('../storage/BlobStorage')).blobStorage,
  };
}
type Tab = Awaited<ReturnType<typeof openTab>>;

const tellOthers = (key: string) => window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage }));
const metadata = (id: string, more: Partial<DocumentMetadata> = {}): DocumentMetadata => ({
  id,
  name: id,
  pageCount: 1,
  createdAt: 1,
  modifiedAt: 1,
  ...more,
});

const LOOK = { fill: '#fff', stroke: '#000', strokeWidth: 1, opacity: 1 };

let first: Tab;
let second: Tab;
beforeEach(async () => {
  localStorage.clear();
  [first, second] = [await openTab(), await openTab()];
});

describe('the document list', () => {
  const add = (tab: Tab, id: string, more?: Partial<DocumentMetadata>) => {
    tab.documents.setState(({ documents }) => ({ documents: { ...documents, [id]: metadata(id, more) } }));
    tab.registry.getState().registerLocal(metadata(id, more));
  };
  const remove = (tab: Tab, id: string) => {
    tab.documents.setState(({ documents: { [id]: _gone, ...documents } }) => ({ documents }));
    tab.registry.getState().removeDocument(id);
  };
  const tell = () => {
    tellOthers('docushark-documents');
    tellOthers('docushark-document-registry');
  };
  const listed = (tab: Tab) => ({
    index: Object.keys(tab.documents.getState().documents).sort(),
    registry: Object.keys(tab.registry.getState().entries).sort(),
  });

  it('has the documents of both, at the next start too', async () => {
    add(first, 'a');
    add(second, 'b');
    tell();
    for (const tab of [first, second, await openTab()]) expect(listed(tab)).toEqual({ index: ['a', 'b'], registry: ['a', 'b'] });
  });

  it('loses what the other tab deleted, but for the one that’s open here', () => {
    for (const id of ['a', 'b', 'c']) add(first, id);
    tell();
    second.documents.setState({ currentDocumentId: 'b' });
    second.registry.getState().setActiveDocument('b');
    remove(first, 'a');
    remove(first, 'b');
    tell();
    expect(listed(first)).toEqual({ index: ['c'], registry: ['c'] });
    expect(listed(second)).toEqual({ index: ['b', 'c'], registry: ['b', 'c'] });
    // Listed here only while it's open: not for the others, nor after that.
    second.registry.getState().registerLocal(metadata('d'));
    second.documents.setState({ currentDocumentId: 'c' });
    second.registry.getState().setActiveDocument('c');
    add(first, 'e');
    tell();
    expect(listed(first).registry).toEqual(['c', 'd', 'e']);
    expect(listed(second)).toEqual({ index: ['c', 'e'], registry: ['c', 'd', 'e'] });
  });

  it('has the open one as another tab last saved it', () => {
    add(first, 'a');
    tell();
    second.documents.setState({ currentDocumentId: 'a' });
    second.registry.getState().setActiveDocument('a');
    add(first, 'a', { name: 'Renamed', modifiedAt: 2 });
    tell();
    expect(second.documents.getState().documents['a']).toMatchObject({ name: 'Renamed', modifiedAt: 2 });
    expect(second.registry.getState().getRecord('a')).toMatchObject({ name: 'Renamed', modifiedAt: 2 });
  });

  it('takes over a new name, and forgets the content it had in memory', () => {
    add(first, 'a');
    add(first, 'b');
    tell();
    const { setDocumentContent, getDocumentContent, getRecord } = second.registry.getState();
    for (const id of ['a', 'b']) setDocumentContent(id, { id } as never);
    first.registry.getState().updateRecord('a', { name: 'Renamed' });
    tell();
    expect(getRecord('a')?.name).toBe('Renamed');
    expect([getDocumentContent('a'), getDocumentContent('b')]).toEqual([undefined, { id: 'b' }]);
  });

  it('leaves a workspace’s documents to each tab', async () => {
    const { registerRemote } = first.registry.getState();
    registerRemote(metadata('w1', { isRelayDocument: true }), 'relay', 'owner');
    second.registry.getState().registerRemote(metadata('w2', { isRelayDocument: true }), 'relay', 'owner');
    add(first, 'a');
    tell();
    expect(listed(first).registry).toEqual(['a', 'w1']);
    expect(listed(second).registry).toEqual(['a', 'w2']);
    // A start without a connection lists what the last tab to write knew of its workspace.
    add(first, 'b');
    expect(listed(await openTab()).registry).toEqual(['a', 'b', 'w1']);
    // Moved to the workspace here, it isn't a personal one again because another tab still has it so.
    second.registry.getState().registerRemote(metadata('a', { isRelayDocument: true }), 'relay', 'owner');
    first.registry.getState().updateRecord('a', { name: 'Renamed there' });
    const written = localStorage.getItem('docushark-document-registry');
    tell();
    expect(second.registry.getState().getRecord('a')?.type).toBe('remote');
    // Nor do the two take turns in writing it their own way.
    expect(localStorage.getItem('docushark-document-registry')).toBe(written);
  });
});

describe('style profiles', () => {
  const names = (tab: Tab) => tab.styles.getState().profiles.filter((p) => !p.id.startsWith('default-')).map((p) => p.name).sort();
  const KEY = 'docushark-style-profiles';
  const storedNames = () => JSON.parse(localStorage.getItem(KEY)!).state.profiles.map((p: { name: string }) => p.name).sort();

  it('has the personal ones of both, and of the workspace’s only this tab’s own', () => {
    first.styles.getState().addProfile('First', LOOK, 'local');
    first.styles.getState().addProfile('Harbour', LOOK, 'workspace');
    second.styles.getState().addProfile('Second', LOOK, 'local');
    second.styles.getState().addProfile('Observatory', LOOK, 'workspace');
    tellOthers(KEY);
    expect(names(first)).toEqual(['First', 'Harbour', 'Second']);
    expect(names(second)).toEqual(['First', 'Observatory', 'Second']);
    expect(storedNames()).toEqual(['First', 'Observatory', 'Second']);
    // Another tab's workspace is no news here.
    const heard = vi.fn();
    second.styles.subscribe(heard);
    first.styles.getState().addProfile('Lighthouse', LOOK, 'workspace');
    tellOthers(KEY);
    expect(storedNames()).toEqual(['First', 'Harbour', 'Lighthouse', 'Second']);
    expect(heard).not.toHaveBeenCalled();
  });

  it('has one that moved to the workspace once', () => {
    const { id } = first.styles.getState().addProfile('Moves', LOOK, 'local');
    tellOthers(KEY);
    second.styles.getState().updateProfile(id, { name: 'Renamed there' });
    first.styles.getState().setProfileScope(id, 'workspace');
    tellOthers(KEY);
    expect(names(first)).toEqual(['Moves']);
    expect(JSON.parse(localStorage.getItem(KEY)!).state.profiles).toHaveLength(1);
  });

  it('shares the favourites, the built-in ones included', () => {
    const builtIn = first.styles.getState().profiles[0]!.id;
    first.styles.getState().toggleFavorite(builtIn);
    second.styles.getState().addProfile('Second', LOOK, 'local');
    tellOthers(KEY);
    expect(second.styles.getState().getProfile(builtIn)?.favorite).toBe(true);
  });
});

describe('collections', () => {
  const KEY = 'docushark-collections';
  /** Each collection by its name, with the documents in it. */
  const shown = ({ collections, assignments }: ReturnType<Tab['collections']['getState']>) =>
    Object.fromEntries(
      Object.values(collections).map(({ id, name }) => [name, Object.keys(assignments).filter((doc) => assignments[doc] === id).sort()]),
    );
  const here = (tab: Tab) => shown(tab.collections.getState());
  const stored = () => shown(JSON.parse(localStorage.getItem(KEY)!).state);
  /** A tab reads its workspace's. */
  const read = (tab: Tab, name: string, documents: string[]) =>
    tab.collections.getState().hydrateFromRelay({
      workspaceId: `ws-${name}`,
      definitions: [{ id: `id-${name}`, name, order: 0 }],
      memberships: Object.fromEntries(documents.map((doc) => [doc, `id-${name}`])),
    });
  const make = (tab: Tab, name: string, ...documents: string[]) => {
    const id = tab.collections.getState().createCollection(name);
    tab.collections.getState().assignMany(documents, id);
    return id;
  };

  it('has the personal ones of both with their documents, and of the workspace’s only this tab’s own', async () => {
    make(first, 'Moorings', 'a');
    read(first, 'Harbour', ['w1']);
    read(second, 'Observatory', ['w2']);
    make(second, 'Telescopes', 'b');
    tellOthers(KEY);
    const personal = { Moorings: ['a'], Telescopes: ['b'] };
    expect(here(first)).toEqual({ ...personal, Harbour: ['w1'] });
    expect(here(second)).toEqual({ ...personal, Observatory: ['w2'] });
    // A start shows the workspace's of the tab that wrote last, and knows which workspace that is.
    const third = await openTab();
    expect(here(third)).toEqual({ ...personal, Observatory: ['w2'] });
    expect([first, second, third].map((tab) => tab.collections.getState().workspaceId)).toEqual(['ws-Harbour', 'ws-Observatory', 'ws-Observatory']);
  });

  it('another tab’s workspace is no news here, nor do the two take turns in writing their own', () => {
    make(first, 'Moorings', 'a');
    read(second, 'Observatory', ['w2']);
    tellOthers(KEY);
    const heard = vi.fn();
    second.collections.subscribe(heard);
    read(first, 'Harbour', ['w1']);
    const written = localStorage.getItem(KEY);
    tellOthers(KEY);
    expect(heard).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBe(written);
    expect(stored()).toEqual({ Moorings: ['a'], Harbour: ['w1'] });
  });

  it('puts together what both did to one', () => {
    const id = make(first, 'Moorings', 'a', 'b', 'c');
    tellOthers(KEY);
    first.collections.getState().renameCollection(id, 'Berths');
    first.collections.getState().assignDocument('a', null);
    second.collections.getState().recolorCollection(id, '#10b981');
    second.collections.getState().assignDocument('d', id);
    tellOthers(KEY);
    for (const tab of [first, second]) {
      expect(here(tab)).toEqual({ Berths: ['b', 'c', 'd'] });
      expect(tab.collections.getState().collections[id]?.color).toBe('#10b981');
    }
  });

  it('one that was deleted in a tab is gone in both, with what the other put into it since', () => {
    const id = make(first, 'Moorings', 'a');
    tellOthers(KEY);
    first.collections.getState().deleteCollection(id);
    second.collections.getState().assignDocument('b', id);
    tellOthers(KEY);
    const all = [first.collections.getState(), second.collections.getState(), JSON.parse(localStorage.getItem(KEY)!).state as ReturnType<Tab['collections']['getState']>];
    expect(all.map(({ collections, assignments }) => [collections, assignments])).toEqual([[{}, {}], [{}, {}], [{}, {}]]);
  });

  it('a document that moved to the workspace in a tab leaves its personal collection in both', () => {
    make(first, 'Moorings', 'a', 'b');
    tellOthers(KEY);
    read(second, 'Harbour', ['a']);
    tellOthers(KEY);
    expect(here(second)).toEqual({ Moorings: ['b'], Harbour: ['a'] });
    expect(here(first)).toEqual({ Moorings: ['b'] });
  });
});

describe('shape libraries', () => {
  const KEY = 'docushark-custom-shape-library';

  it('has those of both, with their shapes, and leaves the choice of one to each tab', async () => {
    const shape = { id: 's1', libraryId: '', name: 'Buoy' };
    vi.spyOn(second.files, 'listAllShapeItems').mockResolvedValue([]);
    await second.shapes.getState().initialize();
    const ofFirst = first.shapes.getState().createLibrary('First');
    const ofSecond = second.shapes.getState().createLibrary('Second');
    vi.spyOn(second.files, 'listAllShapeItems').mockResolvedValue([{ ...shape, libraryId: ofFirst } as never]);
    tellOthers(KEY);
    await vi.waitFor(() => expect(second.shapes.getState().itemsCache).toHaveProperty('s1'));
    expect(second.shapes.getState().libraries.map((l) => l.name).sort()).toEqual(['First', 'Second']);
    expect([first, second].map((tab) => tab.shapes.getState().selectedLibraryId)).toEqual([ofFirst, ofSecond]);
  });

  it('reads no shapes before they’re needed, and lets go of a library that’s gone', async () => {
    const read = vi.spyOn(second.files, 'listAllShapeItems').mockResolvedValue([]);
    const id = first.shapes.getState().createLibrary('First');
    tellOthers(KEY);
    second.shapes.getState().selectLibrary(id);
    expect(read).not.toHaveBeenCalled();
    first.shapes.setState({ libraries: [] });
    tellOthers(KEY);
    expect(second.shapes.getState()).toMatchObject({ libraries: [], selectedLibraryId: null });
  });
});

it('has the icons, icon presets and pages made offline of both', () => {
  const icon = (id: string) => ({ id, name: id, type: 'custom', category: 'custom', blobId: id }) as never;
  for (const [tab, id] of [[first, 'a'], [second, 'b']] as const) {
    tab.icons.setState(({ customIcons }) => ({ customIcons: [...customIcons, icon(id)] }));
    tab.presets.getState().addPreset({ name: id, displayMode: 'inside' });
    tab.pages.getState().markPending(`page-${id}`, 'doc');
  }
  ['docushark-icon-library', 'icon-presets', 'docushark-pending-sync-pages'].forEach(tellOthers);
  for (const { icons, presets, pages } of [first, second]) {
    expect(icons.getState().customIcons.map((i) => i.id).sort()).toEqual(['a', 'b']);
    expect(presets.getState().customPresets.map((p) => p.name).sort()).toEqual(['a', 'b']);
    expect(Object.keys(pages.getState().pending).sort()).toEqual(['page-a', 'page-b']);
  }
});
