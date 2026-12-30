/** One personal document open in two tabs, and the list of documents at a start. The other tab is what it leaves in storage. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { useAutoSave } from '../hooks/useAutoSave';
import { cancelPendingAutoSave, requestSaveNow, withAutoSaveSuppressed } from '../store/autoSaveGuard';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { usePageStore } from '../store/pageStore';
import { loadDocumentFromStorage, saveDocumentPdfSettings, usePersistenceStore } from '../store/persistenceStore';
import { useReferenceStore } from '../store/referenceStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { useRichTextStore } from '../store/richTextStore';
import { useSessionStore } from '../store/sessionStore';
import { DOCUMENT_VERSION, getDocumentMetadata, STORAGE_KEYS, type DiagramDocument } from '../types/Document';
import { blobStorage } from '../storage/BlobStorage';
import { followOpenDocument, listStoredDocuments } from './otherTabs';

function Harness() {
  useAutoSave();
  return null;
}

const documents = () => usePersistenceStore.getState();
const open = () => documents().currentDocumentId!;
const keyOf = (id: string) => `${STORAGE_KEYS.DOCUMENT_PREFIX}${id}`;
const stored = (id = open()) => loadDocumentFromStorage(id)!;
const titlesIn = (doc: DiagramDocument) => Object.values(doc.references?.items ?? {}).map((r) => r.title).sort();
const shownTitles = () => Object.values(useReferenceStore.getState().items).map((r) => r.title).sort();
const notices = () => useNotificationStore.getState().notifications;
const listed = () => Object.keys(documents().documents).sort();
const registered = () => Object.keys(useDocumentRegistry.getState().entries).sort();
const write = (title: string) => useReferenceStore.getState().addReference({ id: title, type: 'book', title });

/** As a tab stores it that has looked at what's stored before. */
const asTabsStoreIt = (doc: object) => ` ${JSON.stringify(doc)}`;

/** What a save in another tab leaves: the document in storage, and word of it here. */
function otherTabSaves(title: string, more: Partial<DiagramDocument> = {}, id = open()): void {
  const doc = stored(id);
  const references = { ...doc.references!, items: { ...doc.references!.items, [title]: { id: title, type: 'book', title } } };
  localStorage.setItem(keyOf(id), asTabsStoreIt({ ...doc, references, modifiedAt: doc.modifiedAt + 5000, ...more }));
  tell(keyOf(id));
}
const tell = (key: string, newValue = localStorage.getItem(key)) => window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage }));

const visibility = vi.spyOn(document, 'visibilityState', 'get');
function setVisible(isVisible: boolean): void {
  visibility.mockReturnValue(isVisible ? 'visible' : 'hidden');
  document.dispatchEvent(new Event('visibilitychange'));
}

/** The open page's text, as the document has it once more. */
const mirror = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

/** Open a writing page as its editor does: the text is mirrored, and an empty page gets a paragraph. */
function openWritingPage(id: string): void {
  const { pages, setActivePage, updatePageContent } = useRichTextPagesStore.getState();
  const content = pages[id]!.content || '<p></p>';
  withAutoSaveSuppressed(() => {
    setActivePage(id);
    updatePageContent(id, content);
    useRichTextStore.getState().loadContent({ content: mirror(content), version: 1 });
  });
}

let stop: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  cancelPendingAutoSave();
  localStorage.clear();
  useDocumentRegistry.setState({ entries: {}, activeDocumentId: null });
  usePersistenceStore.setState({ documents: {}, currentDocumentId: null, isDirty: false, autoSaveEnabled: true });
  useNotificationStore.setState({ notifications: [] });
  useSessionStore.setState({ isInteracting: false, editingTextId: null });
  useRichTextStore.getState().clearDirty();
  visibility.mockReturnValue('visible');
  render(<Harness />);
  documents().newDocument('Field notes');
  withAutoSaveSuppressed(() => write('Tides'));
  documents().saveDocument();
  stop = followOpenDocument();
});
afterEach(() => {
  stop();
  cleanup();
  vi.useRealTimers();
});

describe('a document saved in another tab', () => {
  it('is shown here as it is there, and nothing is stored for it', () => {
    vi.advanceTimersByTime(60_000);
    const before = localStorage.getItem(keyOf(open()));
    otherTabSaves('Kelp');
    expect(shownTitles()).toEqual(['Kelp', 'Tides']);
    vi.advanceTimersByTime(60_000);
    expect(titlesIn(stored())).toEqual(['Kelp', 'Tides']);
    expect(localStorage.getItem(keyOf(open()))).not.toBe(before);
    expect(notices()).toEqual([]);
    // It goes on from there.
    write('Ropes');
    vi.advanceTimersByTime(60_000);
    expect(titlesIn(stored())).toEqual(['Kelp', 'Ropes', 'Tides']);
    expect(listed()).toEqual([open()]);
  });

  it('leaves this tab at its own pages, where the document still has them', () => {
    const [firstCanvas, firstWriting] = [usePageStore.getState().activePageId!, useRichTextPagesStore.getState().activePageId!];
    const [canvas, writing] = [usePageStore.getState().createPage('Plan'), useRichTextPagesStore.getState().createPage('Log')];
    usePageStore.getState().setActivePage(canvas);
    useRichTextPagesStore.getState().setActivePage(writing);
    documents().saveDocument();
    const doc = stored();
    const atFirst = { activePageId: firstCanvas, richTextPages: { ...doc.richTextPages!, activePageId: firstWriting } };
    otherTabSaves('Kelp', atFirst);
    expect([usePageStore.getState().activePageId, useRichTextPagesStore.getState().activePageId]).toEqual([canvas, writing]);

    const { [canvas]: gone, ...others } = doc.pages;
    const { [writing]: _writing, ...texts } = doc.richTextPages!.pages;
    const pages = { zero: { ...gone!, id: 'zero' }, ...others };
    otherTabSaves('Ropes', {
      pages,
      pageOrder: ['zero', firstCanvas],
      activePageId: firstCanvas,
      richTextPages: { pages: texts, pageOrder: [firstWriting], activePageId: firstWriting },
    });
    expect([usePageStore.getState().activePageId, useRichTextPagesStore.getState().activePageId]).toEqual([firstCanvas, firstWriting]);
  });

  it.each(['writing', 'diagram'])('is shown here though this tab has only opened another %s page since, and has others open than that one', async (kind) => {
    const pages = useRichTextPagesStore.getState();
    const [first, third] = [pages.activePageId!, pages.createPage('Empty')];
    const second = pages.createPage('Log');
    const [canvas, plan] = [usePageStore.getState().activePageId!, usePageStore.getState().createPage('Plan')];
    withAutoSaveSuppressed(() => pages.updatePageContent(first, '<p>Tides</p>'));
    openWritingPage(second);
    documents().saveDocument();
    openWritingPage(third);
    openWritingPage(first);
    if (kind === 'diagram') usePageStore.getState().setActivePage(usePageStore.getState().activePageId === plan ? canvas : plan);
    // The other one has the first page open, and has never opened the empty one.
    const doc = stored();
    const texts = { ...doc.richTextPages!.pages, [first]: { ...doc.richTextPages!.pages[first]!, content: '<p>Tides, and more.</p>' } };
    otherTabSaves('Kelp', { richTextContent: { content: mirror('Tides, and more.'), version: 1 }, richTextPages: { ...doc.richTextPages!, activePageId: first, pages: texts } });
    await vi.advanceTimersByTimeAsync(60_000);
    requestSaveNow();
    await Promise.resolve();
    expect([shownTitles(), listed().length, notices()]).toEqual([['Kelp', 'Tides'], 1, []]);
    expect([useRichTextPagesStore.getState().pages[first]!.content, stored().richTextPages!.pages[first]!.content]).toEqual(['<p>Tides, and more.</p>', '<p>Tides, and more.</p>']);
  });

  it.each([
    ['a shape is dragged', { isInteracting: true }, { isInteracting: false }],
    ['a shape is written in', { editingTextId: 'one' }, { editingTextId: null }],
  ])('is shown once this tab is through when %s here', async (_, begins, ends) => {
    useSessionStore.setState(begins);
    otherTabSaves('Kelp');
    await Promise.resolve();
    expect(shownTitles()).toEqual(['Tides']);
    useSessionStore.setState(ends);
    await Promise.resolve();
    expect(shownTitles()).toEqual(['Kelp', 'Tides']);
  });

  it('is shown here though a save still waits that has nothing to store', () => {
    write('Mine');
    documents().saveDocument();
    otherTabSaves('Kelp');
    vi.advanceTimersByTime(60_000);
    expect(shownTitles()).toEqual(['Kelp', 'Mine', 'Tides']);
    expect(listed()).toEqual([open()]);
  });

  it('isn’t saved over by a tab out of view that has nothing to store, though it’s told to save', () => {
    setVisible(false);
    otherTabSaves('Kelp');
    requestSaveNow();
    expect(titlesIn(stored())).toEqual(['Kelp', 'Tides']);
    expect(listed()).toEqual([open()]);
    expect(notices()).toEqual([]);
  });

  it('isn’t taken over what was just written here, though that isn’t marked as unsaved yet', () => {
    useRichTextStore.getState().markDirty();
    documents().saveDocument();
    otherTabSaves('Kelp');
    expect(shownTitles()).toEqual(['Tides']);
  });

  it('is shown once this tab is in view', () => {
    setVisible(false);
    otherTabSaves('Kelp');
    expect(shownTitles()).toEqual(['Tides']);
    setVisible(true);
    expect(shownTitles()).toEqual(['Kelp', 'Tides']);
  });

  it('is shown when the page comes back from the browser’s cache, which told it nothing', () => {
    const doc = stored();
    localStorage.setItem(keyOf(open()), asTabsStoreIt({ ...doc, modifiedAt: doc.modifiedAt + 1, references: { ...doc.references, items: {}, itemOrder: [] } }));
    setVisible(true);
    expect(shownTitles()).toEqual(['Tides']);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(shownTitles()).toEqual([]);
  });

  it.each([
    ['a shape is being drawn or moved', { isInteracting: true }, { isInteracting: false }],
    ['text on the canvas is being written', { editingTextId: 'shape' }, { editingTextId: null }],
  ])('waits while %s', (_, busy, done) => {
    useSessionStore.setState(busy);
    otherTabSaves('Kelp');
    expect(shownTitles()).toEqual(['Tides']);
    useSessionStore.setState(done);
    setVisible(true);
    expect(shownTitles()).toEqual(['Kelp', 'Tides']);
  });

  it.each<[string, Partial<DiagramDocument>]>([
    ['became a workspace’s', { isRelayDocument: true }],
    ['was saved by a newer DocuShark', { version: DOCUMENT_VERSION + 1 }],
  ])('isn’t shown here if it %s', (_, more) => {
    const load = vi.spyOn(documents(), 'loadDocument');
    otherTabSaves('Kelp', more);
    expect(load).not.toHaveBeenCalled();
    expect(shownTitles()).toEqual(['Tides']);
    expect(notices()).toEqual([]);
    load.mockRestore();
  });

  it('is shown here after a mark for a change that was none, such as another page being open', () => {
    const page = usePageStore.getState().createPage('Plan');
    vi.advanceTimersByTime(60_000);
    usePageStore.getState().setActivePage(page);
    usePageStore.getState().setActivePage(usePageStore.getState().pageOrder[0]!);
    expect(documents().isDirty).toBe(true);
    otherTabSaves('Kelp');
    expect(shownTitles()).toEqual(['Tides']);
    return vi.advanceTimersByTimeAsync(60_000).then(() => {
      expect(shownTitles()).toEqual(['Kelp', 'Tides']);
      expect(listed()).toEqual([open()]);
      expect(notices()).toEqual([]);
    });
  });

  it('is none of this tab’s concern when it isn’t the open one, or it has stopped following', () => {
    const other = open();
    documents().newDocument('Another');
    write('Mine');
    documents().saveDocument();
    otherTabSaves('Kelp', {}, other);
    expect(shownTitles()).toEqual(['Mine']);
    stop();
    otherTabSaves('Ropes');
    expect(shownTitles()).toEqual(['Mine']);
  });
});

describe('a document changed in both tabs', () => {
  it('stays as the other tab saved it, and this tab’s version is a document of its own', async () => {
    const original = open();
    // Once a workspace's, by somebody else.
    localStorage.setItem(keyOf(original), asTabsStoreIt({ ...stored(), tags: ['sea'], createdAt: 7, ownerId: 'ana', isRelayDocument: false }));
    documents().loadDocument(original);
    write('Mine');
    // Its picture is still that one's, and nobody lets go of it here.
    otherTabSaves('Kelp', { blobReferences: ['picture'] });
    expect(shownTitles()).toEqual(['Mine', 'Tides']);
    const letGo = vi.spyOn(blobStorage, 'decrementUsageCount').mockResolvedValue(undefined);
    const { loadDocument } = documents();
    const opened = vi.fn(loadDocument);
    usePersistenceStore.setState({ loadDocument: opened });
    await vi.advanceTimersByTimeAsync(60_000);
    usePersistenceStore.setState({ loadDocument });
    expect([letGo.mock.calls, opened.mock.calls]).toEqual([[], []]); // what's on the screen stays
    letGo.mockRestore();

    expect(open()).not.toBe(original);
    expect(documents().currentDocumentName).toBe('Field notes (other version)');
    expect(titlesIn(stored(original))).toEqual(['Kelp', 'Tides']);
    expect(titlesIn(stored())).toEqual(['Mine', 'Tides']);
    expect(stored()).toMatchObject({ id: open(), name: 'Field notes (other version)', tags: ['sea'], createdAt: 7 });
    expect(stored()).not.toHaveProperty('ownerId');
    expect(listed()).toEqual([original, open()].sort());
    expect(registered()).toEqual([original, open()].sort());
    expect(localStorage.getItem(STORAGE_KEYS.CURRENT_DOCUMENT)).toBe(open());

    // Once. This tab goes on in its own document.
    write('More');
    vi.advanceTimersByTime(60_000);
    expect(titlesIn(stored())).toEqual(['Mine', 'More', 'Tides']);
    expect(listed()).toHaveLength(2);
    expect(notices()).toHaveLength(1);
  });

  it('says so, and opens the other version from there', () => {
    const original = open();
    write('Mine');
    otherTabSaves('Kelp');
    vi.advanceTimersByTime(60_000);
    const [notice] = notices();
    expect(notice).toMatchObject({
      message: '“Field notes” was changed in another tab. This tab’s version is now a document of its own, “Field notes (other version)”.',
      actionLabel: 'Open the other version',
      duration: 0,
    });
    notice!.onAction!();
    expect(open()).toBe(original);
    expect(shownTitles()).toEqual(['Kelp', 'Tides']);
  });

  it('is two documents also when this tab never heard of the other’s save', () => {
    const original = open();
    const doc = stored();
    localStorage.setItem(keyOf(original), asTabsStoreIt({ ...doc, name: 'Renamed there', modifiedAt: doc.modifiedAt + 1 }));
    write('Mine');
    vi.advanceTimersByTime(60_000);
    expect(stored(original).name).toBe('Renamed there');
    expect(open()).not.toBe(original);
  });

  it('is two documents also when this tab only changed its settings after the other’s save', () => {
    const original = open();
    write('Mine');
    otherTabSaves('Kelp');
    vi.advanceTimersByTime(1);
    saveDocumentPdfSettings(original, { paper: 'a4' } as never);
    vi.advanceTimersByTime(60_000);
    expect(titlesIn(stored(original))).toEqual(['Kelp', 'Tides']);
    expect(titlesIn(stored())).toEqual(['Mine', 'Tides']);
  });
});

describe('a document that only this tab changes stays one', () => {
  const isStillOne = () => {
    write('Mine');
    vi.advanceTimersByTime(60_000);
    expect(titlesIn(stored())).toContain('Mine');
    expect(listed()).toEqual([open()]);
  };

  it('after its settings or tags were changed apart from a save', async () => {
    vi.advanceTimersByTime(1);
    saveDocumentPdfSettings(open(), { paper: 'a4' } as never);
    vi.advanceTimersByTime(1);
    await documents().setDocumentTags(open(), ['sea']);
    isStillOne();
    expect(stored()).toMatchObject({ tags: ['sea'], pdfSettings: { paper: 'a4' } });
  });

  it('after a change to it found no room', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.advanceTimersByTime(1);
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(() => saveDocumentPdfSettings(open(), { paper: 'a4' } as never)).toThrow();
    full.mockRestore();
    isStillOne();
  });

  it('after another tab deleted it: a change stores it again', () => {
    localStorage.removeItem(keyOf(open()));
    tell(keyOf(open()));
    isStillOne();
  });

  it('and saving it by hand stores it again too', () => {
    localStorage.removeItem(keyOf(open()));
    requestSaveNow();
    expect(titlesIn(stored())).toEqual(['Tides']);
  });

  it('after it was opened again', () => {
    documents().loadDocument(open());
    isStillOne();
  });

  it('after it was saved under another name', () => {
    documents().saveDocumentAs('Copy');
    otherTabSaves('Kelp');
    expect(shownTitles()).toEqual(['Kelp', 'Tides']);
    write('Mine');
    vi.advanceTimersByTime(60_000);
    expect(titlesIn(stored())).toEqual(['Kelp', 'Mine', 'Tides']);
    expect(listed()).toHaveLength(2);
    expect(documents().currentDocumentName).toBe('Copy');
  });
});

describe('leaving a document that this tab has saved', () => {
  const settle = () => vi.advanceTimersByTimeAsync(60_000);
  /** Written in and saved, so that leaving it saves once more. */
  const openSaved = async () => {
    write('Mine');
    await settle();
    return stored();
  };

  it('is no change to it for another tab, and keeps the page that was open', async () => {
    const { id, modifiedAt } = await openSaved();
    const page = usePageStore.getState().createPage('Plan');
    await settle();
    const saved = stored().modifiedAt;
    expect(saved).toBeGreaterThan(modifiedAt);
    usePageStore.getState().setActivePage(usePageStore.getState().pageOrder[0]!);
    useRichTextPagesStore.getState().setActivePage(useRichTextPagesStore.getState().pageOrder[0]!);
    documents().newDocument('Another');
    await settle();
    expect(stored(id).activePageId).not.toBe(page);
    expect(stored(id).modifiedAt).toBe(saved);
  });

  it('dates it anew for a change that nothing marked as one', async () => {
    const { id, modifiedAt } = await openSaved();
    withAutoSaveSuppressed(() => write('Quiet'));
    documents().newDocument('Another');
    expect(titlesIn(stored(id))).toEqual(['Mine', 'Quiet', 'Tides']);
    expect(stored(id).modifiedAt).toBeGreaterThan(modifiedAt);
  });

  it('stores a workspace’s once more, with what others changed since', async () => {
    const { id } = await openSaved();
    localStorage.setItem(keyOf(id), JSON.stringify({ ...stored(id), isRelayDocument: true }));
    usePersistenceStore.setState(({ documents: all }) => ({ documents: { ...all, [id]: getDocumentMetadata(stored(id)) } }));
    const { modifiedAt } = stored(id);
    withAutoSaveSuppressed(() => write('Theirs'));
    documents().newDocument('Another');
    expect(titlesIn(stored(id))).toEqual(['Mine', 'Theirs', 'Tides']);
    expect(stored(id).modifiedAt).toBeGreaterThan(modifiedAt);
  });

  it('stores a workspace’s also when another tab let go of this device’s copy, and keeps it in the list', async () => {
    const { id } = await openSaved();
    const doc = { ...stored(id), isRelayDocument: true };
    usePersistenceStore.setState(({ documents: all }) => ({ documents: { ...all, [id]: getDocumentMetadata(doc) } }));
    localStorage.removeItem(keyOf(id));
    tell(keyOf(id));
    documents().newDocument('Another');
    expect(titlesIn(stored(id))).toEqual(['Mine', 'Tides']);
    // And when it goes after that.
    documents().loadDocument(id);
    await settle();
    cancelPendingAutoSave();
    localStorage.removeItem(keyOf(id));
    usePersistenceStore.setState({ currentDocumentId: null });
    await settle();
    expect(listed()).toContain(id);
  });

  it('dates a workspace’s anew though nothing in it changed, as the workspace’s list goes by that', async () => {
    const { id } = await openSaved();
    localStorage.setItem(keyOf(id), JSON.stringify({ ...stored(id), isRelayDocument: true }));
    usePersistenceStore.setState(({ documents: all }) => ({ documents: { ...all, [id]: getDocumentMetadata(stored(id)) } }));
    documents().saveDocument();
    const { modifiedAt } = stored(id);
    await settle();
    documents().saveDocument();
    expect(stored(id).modifiedAt).toBeGreaterThan(modifiedAt);
  });

  it('leaves one deleted that another tab deleted, and lists it no longer', async () => {
    const { id } = await openSaved();
    localStorage.removeItem(keyOf(id));
    tell(keyOf(id));
    documents().newDocument('Another');
    await settle();
    expect(loadDocumentFromStorage(id)).toBeNull();
    expect(listed()).not.toContain(id);
    expect(registered()).not.toContain(id);
  });

  it('leaves it deleted also when its last change was saved by hand, with the autosave of that still due', async () => {
    const id = open();
    write('Ropes');
    documents().saveDocument();
    localStorage.removeItem(keyOf(id));
    tell(keyOf(id));
    documents().newDocument('Next');
    await vi.advanceTimersByTimeAsync(60_000);
    expect([localStorage.getItem(keyOf(id)), listed().includes(id)]).toEqual([null, false]);
  });

  it('keeps one that’s stored in the lists', async () => {
    const { id } = await openSaved();
    documents().newDocument('Another');
    await settle();
    expect(listed()).toEqual([id]);
    expect(registered()).toEqual([id]);
  });
});

it('a workspace’s document changed in both tabs stays one: its tabs merge', () => {
  const id = open();
  const doc = { ...stored(), isRelayDocument: true };
  localStorage.setItem(keyOf(id), JSON.stringify(doc));
  usePersistenceStore.setState(({ documents: all }) => ({ documents: { ...all, [id]: getDocumentMetadata(doc) } }));
  documents().loadDocument(id);
  write('Mine');
  otherTabSaves('Kelp');
  vi.advanceTimersByTime(60_000);
  expect(open()).toBe(id);
  expect(listed()).toEqual([id]);
  expect(notices()).toEqual([]);
});

it('an imported document that another tab changes is followed like any other', () => {
  const before = open();
  expect(documents().importJSON(JSON.stringify({ ...stored(), name: 'Imported' }))).toBe(true);
  expect(open()).not.toBe(before);
  otherTabSaves('Kelp');
  expect(shownTitles()).toEqual(['Kelp', 'Tides']);
});

describe('a tab of an earlier DocuShark, which stores what it has without looking', () => {
  /** It has the document as it was before what was written here. */
  function putsItsOwnOver(more: Partial<DiagramDocument> = {}): void {
    const doc = stored();
    const references = { ...doc.references!, items: Object.fromEntries(Object.entries(doc.references!.items).filter(([, { title }]) => title === 'Tides')) };
    localStorage.setItem(keyOf(open()), JSON.stringify({ ...doc, references, modifiedAt: doc.modifiedAt + 5000, ...more }));
    tell(keyOf(open()));
  }

  it('what’s shown here is kept, as a document of its own', () => {
    write('A whole afternoon');
    documents().saveDocument();
    const id = open();
    putsItsOwnOver();
    expect([shownTitles(), titlesIn(stored()), titlesIn(stored(id))]).toEqual([['A whole afternoon', 'Tides'], ['A whole afternoon', 'Tides'], ['Tides']]);
    expect([open() === id, documents().currentDocumentName, notices().length]).toEqual([false, 'Field notes (other version)', 1]);
    expect(localStorage.getItem(STORAGE_KEYS.CURRENT_DOCUMENT)).toBe(open());
  });

  it('it’s told from this one, which begins what it stores with a space', () => {
    documents().saveDocument();
    expect(localStorage.getItem(keyOf(open()))!.slice(0, 2)).toBe(' {');
    expect(stored().id).toBe(open());
  });

  it('what’s shown here is kept too when this tab is out of view, and that one is reloaded and goes on as one that looks', () => {
    write('A whole afternoon');
    documents().saveDocument();
    const id = open();
    setVisible(false);
    putsItsOwnOver();
    // At once: this tab can be closed before anyone looks at it again.
    expect(listed()).toHaveLength(2);
    // That one shows its own version, also once it's reloaded: it's what the next start opens.
    vi.advanceTimersByTime(60_000);
    expect(localStorage.getItem(STORAGE_KEYS.CURRENT_DOCUMENT)).toBe(id);
    otherTabSaves('Evening', {}, id);
    setVisible(true);
    expect([shownTitles(), titlesIn(stored()), titlesIn(stored(id))]).toEqual([['A whole afternoon', 'Tides'], ['A whole afternoon', 'Tides'], ['Evening', 'Tides']]);
    expect([open() === id, notices().length]).toEqual([false, 1]);
    write('And on in this one');
    vi.advanceTimersByTime(60_000);
    expect(localStorage.getItem(STORAGE_KEYS.CURRENT_DOCUMENT)).toBe(open());
  });

  it('what’s shown here is kept too when this tab hears of both only later', () => {
    write('A whole afternoon');
    documents().saveDocument();
    const id = open();
    const doc = stored();
    const theirs = { ...doc, name: 'Theirs', references: { ...doc.references!, items: {} }, modifiedAt: doc.modifiedAt + 5000 };
    const wentOn = asTabsStoreIt({ ...theirs, name: 'Theirs, and more', modifiedAt: doc.modifiedAt + 9000 });
    localStorage.setItem(keyOf(id), wentOn);
    tell(keyOf(id), JSON.stringify(theirs));
    tell(keyOf(id), wentOn);
    expect([shownTitles(), open() === id, stored(id).name, notices().length]).toEqual([['A whole afternoon', 'Tides'], false, 'Theirs, and more', 1]);
  });

  it('what’s shown here is kept too when the page comes back from the browser’s cache', () => {
    write('A whole afternoon');
    documents().saveDocument();
    const id = open();
    const doc = stored();
    localStorage.setItem(keyOf(id), JSON.stringify({ ...doc, name: 'Theirs', references: { ...doc.references!, items: {} }, modifiedAt: doc.modifiedAt + 5000 }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect([shownTitles(), open() === id, stored(id).name]).toEqual([['A whole afternoon', 'Tides'], false, 'Theirs']);
  });

  describe('what it goes on writing is followed, where this tab has nothing else', () => {
    /** It stores the document with just this in it, or as it is. */
    const puts = (id: string, title?: string) => {
      const doc = stored(id);
      const references = title ? { ...doc.references!, items: { [title]: { id: title, type: 'book', title } } } : doc.references;
      localStorage.setItem(keyOf(id), JSON.stringify({ ...doc, references, modifiedAt: doc.modifiedAt + 5000 }));
      tell(keyOf(id));
    };

    it.each([
      ['opened here', (id: string) => {
        documents().newDocument();
        puts(id);
        documents().loadDocument(id);
      }],
      ['shown here already', (id: string) => puts(id)],
    ])('with its version %s, and stored again as it was', (_, getsIt) => {
      const id = open();
      getsIt(id);
      documents().saveDocument();
      expect(localStorage.getItem(keyOf(id))![0]).toBe(' ');
      puts(id, 'Kelp');
      puts(id, 'Ropes');
      expect([shownTitles(), open(), notices()]).toEqual([['Ropes'], id, []]);

      // And from here on it can lack something.
      write('A whole afternoon');
      documents().saveDocument();
      puts(id, 'Kelp');
      expect([shownTitles(), open() === id, titlesIn(stored(id)), notices().length]).toEqual([['A whole afternoon', 'Ropes'], false, ['Kelp'], 1]);
    });
  });

  it('nothing is kept twice if it’s the same', () => {
    const id = open();
    putsItsOwnOver();
    vi.advanceTimersByTime(60_000);
    expect([open(), listed(), notices()]).toEqual([id, [id], []]);
    otherTabSaves('Kelp');
    expect([shownTitles(), open()]).toEqual([['Kelp', 'Tides'], id]);
  });

  const unmark = () => {
    try {
      usePersistenceStore.setState({ isDirty: false });
    } catch {
      // It's changed all the same: only the list found no room.
    }
  };

  it.each(['the next change', 'the window left', 'the next look at it'])('without room for both, this tab stays as it is, and keeps it with %s', (how) => {
    write('A whole afternoon');
    documents().saveDocument();
    const id = open();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    const doc = stored();
    const references = { ...doc.references!, items: {}, itemOrder: [] };
    full.mockRestore();
    localStorage.setItem(keyOf(id), JSON.stringify({ ...doc, references, modifiedAt: doc.modifiedAt + 5000 }));
    const again = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    tell(keyOf(id));
    const look = () => {
      // The save that failed marks the document. Here nothing else tries again.
      if (how === 'the next look at it') unmark();
      setVisible(true);
    };
    look();
    expect([open(), shownTitles()]).toEqual([id, ['A whole afternoon', 'Tides']]);
    again.mockRestore();
    if (how === 'the next change') {
      write('Evening');
      vi.advanceTimersByTime(60_000);
    } else if (how === 'the window left') window.dispatchEvent(new Event('blur'));
    else look();
    expect([titlesIn(stored()), titlesIn(stored(id)), open() === id]).toEqual([['A whole afternoon', ...(how === 'the next change' ? ['Evening'] : []), 'Tides'], [], false]);
    expect(shownTitles()).toEqual(titlesIn(stored()));
  });
});

it('the same change made in both tabs is no reason for a second document', () => {
  const id = open();
  const put = (name: string) => {
    const doc = stored(id);
    localStorage.setItem(keyOf(id), asTabsStoreIt({ ...doc, name, modifiedAt: doc.modifiedAt + 5000 }));
    tell(keyOf(id));
  };
  documents().renameDocument('Harbour');
  put('Harbour');
  documents().saveDocument();
  expect([open(), listed(), notices(), documents().isDirty]).toEqual([id, [id], [], false]);
  documents().renameDocument('Quay');
  put('Pier');
  documents().saveDocument();
  expect([open() === id, listed().length]).toEqual([false, 2]);
});

describe('leaving the window', () => {
  it('stores a new name too, which no save waits for', () => {
    vi.advanceTimersByTime(60_000);
    documents().renameDocument('Spring tides');
    vi.advanceTimersByTime(60_000);
    expect(stored().name).toBe('Field notes');
    window.dispatchEvent(new Event('blur'));
    expect(stored().name).toBe('Spring tides');
  });

  it('stores nothing by itself with autosave off', () => {
    write('Mine');
    usePersistenceStore.setState({ autoSaveEnabled: false });
    window.dispatchEvent(new Event('blur'));
    expect(titlesIn(stored())).toEqual(['Tides']);
  });

  it('stores what was just written, for the window that’s next', () => {
    write('Mine');
    expect(titlesIn(stored())).toEqual(['Tides']);
    window.dispatchEvent(new Event('blur'));
    expect(titlesIn(stored())).toEqual(['Mine', 'Tides']);
  });

  it('stores nothing if nothing was, or if the document is a workspace’s', () => {
    cancelPendingAutoSave();
    const save = vi.spyOn(documents(), 'saveDocument');
    window.dispatchEvent(new Event('blur'));
    usePersistenceStore.setState(({ documents: all }) => ({ documents: { ...all, [open()]: { ...all[open()]!, isRelayDocument: true } } }));
    write('Mine');
    window.dispatchEvent(new Event('blur'));
    expect(save).not.toHaveBeenCalled();
    save.mockRestore();
  });
});

describe('the list of documents at a start', () => {
  const put = (id: string, more: Partial<DiagramDocument> = {}) =>
    localStorage.setItem(keyOf(id), JSON.stringify({ ...stored(), id, name: id, ...more }));

  it('has a stored document that no list had', () => {
    put('lost');
    listStoredDocuments();
    expect(listed()).toEqual([open(), 'lost'].sort());
    expect(registered()).toEqual([open(), 'lost'].sort());
    expect(useDocumentRegistry.getState().getRecord('lost')).toMatchObject({ type: 'local', name: 'lost' });
    expect(notices()).toMatchObject([{ message: '“lost” was missing from your documents. It’s listed again.', actionLabel: 'Open Documents', duration: 0 }]);
    const opened = vi.fn();
    window.addEventListener('docushark:open-documents', opened, { once: true });
    notices()[0]!.onAction!();
    expect(opened).toHaveBeenCalled();
    // The next start has nothing to say.
    useNotificationStore.setState({ notifications: [] });
    listStoredDocuments();
    expect(notices()).toEqual([]);
  });

  it('says how many there were', () => {
    put('one');
    put('two');
    listStoredDocuments();
    expect(notices()[0]?.message).toBe('2 documents were missing from your documents. They’re listed again.');
  });

  it('leaves out what isn’t a personal document with something in it', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    put('workspace’s', { isRelayDocument: true });
    put('listed by the workspace');
    useDocumentRegistry.getState().registerRemote({ ...getDocumentMetadata(stored()), id: 'listed by the workspace' }, 'relay', 'owner');
    put('empty', { references: undefined, richTextPages: undefined, richTextContent: undefined } as never);
    put('under another id');
    localStorage.setItem(keyOf('copied by hand'), localStorage.getItem(keyOf('under another id'))!);
    localStorage.setItem(keyOf('damaged'), '{');
    localStorage.setItem(keyOf('no document'), '{"id":"no document"}');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    listStoredDocuments();
    expect(listed()).toEqual([open(), 'under another id'].sort());
    expect(notices()[0]?.message).toBe('“under another id” was missing from your documents. It’s listed again.');
  });

  it('loses a personal document that isn’t stored, and no workspace’s', () => {
    const metadata = getDocumentMetadata(stored());
    usePersistenceStore.setState(({ documents: all }) => ({
      documents: { ...all, ghost: { ...metadata, id: 'ghost' }, w1: { ...metadata, id: 'w1', isRelayDocument: true } },
    }));
    useDocumentRegistry.getState().registerLocal({ ...metadata, id: 'ghost' });
    useDocumentRegistry.getState().registerLocal({ ...metadata, id: 'only registered' });
    useDocumentRegistry.getState().registerRemote({ ...metadata, id: 'w2' }, 'relay', 'owner');
    listStoredDocuments();
    expect(listed()).toEqual([open(), 'w1'].sort());
    expect(registered()).toEqual([open(), 'w2'].sort());
    expect(notices()).toEqual([]);
  });

  it('is right in this tab, though a full storage can’t take it', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    put('lost');
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    listStoredDocuments();
    full.mockRestore();
    expect(listed()).toContain('lost');
    expect(registered()).toContain('lost');
  });
});
