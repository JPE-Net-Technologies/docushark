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

  it('leaves a workspace’s documents to each tab', () => {
    const { registerRemote } = first.registry.getState();
    registerRemote(metadata('w1', { isRelayDocument: true }), 'relay', 'owner');
    second.registry.getState().registerRemote(metadata('w2', { isRelayDocument: true }), 'relay', 'owner');
    add(first, 'a');
    tell();
    expect(listed(first).registry).toEqual(['a', 'w1']);
    expect(listed(second).registry).toEqual(['a', 'w2']);
    // Moved to the workspace here, it isn't a personal one again because another tab still has it so.
    second.registry.getState().registerRemote(metadata('a', { isRelayDocument: true }), 'relay', 'owner');
    first.registry.getState().updateRecord('a', { name: 'Renamed there' });
    tell();
    expect(second.registry.getState().getRecord('a')?.type).toBe('remote');
  });
});

describe('style profiles', () => {
  const names = (tab: Tab) => tab.styles.getState().profiles.filter((p) => !p.id.startsWith('default-')).map((p) => p.name).sort();
  const KEY = 'docushark-style-profiles';

  it('has the personal ones of both, and of the workspace’s only this tab’s own', () => {
    first.styles.getState().addProfile('First', LOOK, 'local');
    first.styles.getState().addProfile('Harbour', LOOK, 'workspace');
    second.styles.getState().addProfile('Second', LOOK, 'local');
    second.styles.getState().addProfile('Observatory', LOOK, 'workspace');
    tellOthers(KEY);
    expect(names(first)).toEqual(['First', 'Harbour', 'Second']);
    expect(names(second)).toEqual(['First', 'Observatory', 'Second']);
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
