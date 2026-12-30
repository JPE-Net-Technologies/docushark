/**
 * New in a workspace, and the app is closed before the workspace has everything that
 * was done in the document: it goes on with the next start, from what this device has.
 *
 * A start is a new set of the app's modules over the same localStorage and databases,
 * and the same workspace.
 */
import { act, cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeStateAsUpdate } from 'yjs';
import { device, plugInDatabases, roomOf } from '../test/deviceDatabases';

vi.mock('y-indexeddb', () => import('../test/deviceDatabases'));
vi.mock('../ui/DocumentEditorToolbar', () => ({ DocumentEditorToolbar: () => null }));
vi.mock('../ui/mobile/MobileProseToolbar', () => ({ MobileProseToolbar: () => null }));
vi.mock('../ui/ProseSelectionBubble', () => ({ ProseSelectionBubble: () => null }));

async function load() {
  const [workspace, persistence, pages, beingMade, registry, notices, addPage, { openDocumentById }, { DocumentEditorPanel }] = await Promise.all([
    import('../test/workspaceRelay'), import('../store/persistenceStore'), import('../store/richTextPagesStore'), import('../store/beingMade'),
    import('../store/documentRegistry'), import('../store/notificationStore'), import('../ui/pages/addPage'), import('../services/openDocument'),
    import('../ui/DocumentEditorPanel'),
  ]);
  const [{ useRelayDocumentStore }, { usePageStore }, { useReferenceStore }, { pendingPagesForDoc }, { __resetProseSchemaForTests }] = await Promise.all([
    import('../store/relayDocumentStore'), import('../store/pageStore'), import('../store/referenceStore'), import('../store/pendingSyncPages'),
    import('./proseSchema'),
  ]);
  return {
    ...workspace, ...persistence, ...pages, ...beingMade, ...registry, ...notices, ...addPage,
    openDocumentById, DocumentEditorPanel, useRelayDocumentStore, usePageStore, useReferenceStore, pendingPagesForDoc, __resetProseSchemaForTests,
  };
}
let app: Awaited<ReturnType<typeof load>>;

/** The panel is on the screen, with its editor, or Documents is. */
let showsPanel = true;
/** What's done as soon as the app has started, before anything else has happened. */
let first = () => {};
async function start(...before: Parameters<(typeof app)['startApp']>): Promise<void> {
  vi.resetModules();
  app = await load();
  plugInDatabases(before.length > 0);
  await app.startApp(...before);
  if (showsPanel) render(<app.DocumentEditorPanel />);
  first();
  await app.settle(500);
}

/**
 * The tab closes, and with it goes everything that isn't kept on this device. Then
 * the app starts again. What the page is waiting for fails as it closes, and it can
 * still react to that.
 */
async function restart({ isSignedIn = true, isRestored = true, refuses = 0 } = {}): Promise<void> {
  act(() => void window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  act(() => void window.dispatchEvent(new Event('pagehide')));
  await act(async () => {
    waiting.forEach((fails) => fails(new TypeError('Failed to fetch')));
    waiting.clear();
    await vi.advanceTimersByTimeAsync(5);
  });
  const [stored, kept, docs] = [{ ...localStorage } as Record<string, string>, structuredClone(device), new Map(app.relay.docs)];
  // Whatever the old one still does as it's taken down here isn't kept.
  app.closeApp();
  cleanup();
  localStorage.clear();
  Object.entries(stored).forEach(([key, value]) => localStorage.setItem(key, value));
  Object.assign(device, kept);
  if (!isRestored) device.rooms.clear();
  await start(docs, isSignedIn, refuses);
}

const store = () => app.usePersistenceStore.getState();
const editor = () => (window as unknown as { __tiptapEditor?: Editor }).__tiptapEditor;
const type = (text: string) => act(() => void editor()!.chain().focus('end').insertContent({ type: 'text', text }).run());
const recordOf = (id: string) => app.useDocumentRegistry.getState().getRecord(id);

/** Press New, while the workspace does this with the requests to make a document. */
async function make(answer: () => Promise<number | undefined>, isTaken = false): Promise<string> {
  app.relay.rest = (path, method) => {
    if (method !== 'PUT') return undefined;
    const body = isTaken && app.loadDocumentFromStorage(path.split('/').pop()!);
    if (body) app.relay.docs.set(body.id, { live: null, body, permission: 'owner', version: 1, modifiedAt: body.modifiedAt });
    return answer();
  };
  void store().newWorkspaceDocument();
  await app.settle(100);
  return store().currentDocumentId!;
}
const waiting = new Set<(error: Error) => void>();
const never = () => new Promise<never>((_, fails) => waiting.add(fails));
const atOnce = async () => undefined;

/** Go on with another document. */
async function leave(): Promise<void> {
  act(() => store().newDocument('Elsewhere'));
  await app.settle(100);
  type('Moorings');
  await app.autosave();
}

/** It's all in the workspace, once, and here. */
async function expectAllThere(id: string, text: string, shapes = ['mine']): Promise<void> {
  expect([app.textInWorkspace(id), app.inWorkspace(id), app.isBeingMade(id), recordOf(id)?.type]).toEqual([text, shapes, false, 'remote']);
  if (store().currentDocumentId !== id) {
    await act(() => app.openDocumentById(id));
    await app.settle(1000);
  }
  type(', and more');
  await app.autosave();
  expect([editor()!.getText(), app.textInWorkspace(id), app.drawn()]).toEqual([`${text}, and more`, `${text}, and more`, shapes]);
}

beforeEach(async () => {
  showsPanel = true;
  first = () => {};
  localStorage.clear();
  waiting.clear();
  await start();
}, 30_000);
afterEach(() => {
  cleanup();
  app.closeApp();
});

describe.each([
  ['before the workspace heard of it', never, false, {}],
  ['before the answer came', never, true, {}],
  ['before the first sync', atOnce, false, { knows: false }],
  ['while the workspace had no room for a live connection', atOnce, false, { letsIn: false }],
])('the app closed %s', (_, answer, isTaken, refusal) => {
  it.each([true, false])('with it open, it’s open again with all that was done in it, and gets there (its sync data was kept: %s)', async (isRestored) => {
    Object.assign(app.relay, refusal);
    const id = await make(answer, isTaken);
    type('Notes of today');
    app.draw('mine');
    await app.autosave();
    await restart({ isRestored });
    expect([store().currentDocumentId, editor()!.getText(), app.drawn()]).toEqual([id, 'Notes of today', ['mine']]);
    await app.settle(1000);
    await expectAllThere(id, 'Notes of today');
  }, 30_000);

  it('after it was left, it gets there in the background', async () => {
    Object.assign(app.relay, refusal);
    const id = await make(answer, isTaken);
    type('Notes of today');
    app.draw('mine');
    await leave();
    await restart();
    await app.settle(1000);
    expect(store().currentDocumentId).not.toBe(id);
    await expectAllThere(id, 'Notes of today');
  }, 30_000);
});

it('it gets there from the saved copy, too, with no editor loaded', async () => {
  const id = await make(never);
  type('Notes of today');
  app.draw('mine');
  await leave();
  showsPanel = false;
  first = () => app.__resetProseSchemaForTests();
  await restart({ isRestored: false });
  await app.settle(1000);
  expect([app.textInWorkspace(id), app.inWorkspace(id), app.isBeingMade(id)]).toEqual(['Notes of today', ['mine'], false]);
}, 30_000);

it('open again with only the saved copy, it has what’s drawn at once', async () => {
  const id = await make(never);
  type('Notes of today');
  app.draw('mine');
  await app.autosave();
  showsPanel = false; // the editor's code hasn't loaded yet
  first = () => app.draw('tide');
  await restart({ isRestored: false });
  await app.settle(1000);
  expect([app.textInWorkspace(id), app.inWorkspace(id), app.drawn()]).toEqual(['Notes of today', ['mine', 'tide'], ['mine', 'tide']]);
}, 30_000);

it.each([
  ['it has started again', () => restart({ isSignedIn: false })],
  ['and nothing else', async () => {
    await app.signOut();
    await app.settle(500);
  }],
])('signed out before the workspace had it all, it’s listed, and can be worked on: %s', async (_, meanwhile) => {
  Object.assign(app.relay, { knows: false });
  const id = await make(atOnce);
  type('Notes');
  await leave();
  await meanwhile();
  expect(recordOf(id)).toBeDefined();
  await act(() => app.openDocumentById(id));
  await app.settle(500);
  type(' of today');
  await app.autosave();
  app.relay.knows = true;
  await app.signInAgain();
  await app.settle(1000);
  await expectAllThere(id, 'Notes of today', []);
}, 30_000);

it('when the saved copy is behind the sync data, the sync data counts', async () => {
  const id = await make(never);
  type('Notes');
  await app.autosave();
  const earlier = app.loadDocumentFromStorage(id)!;
  type(' of today');
  app.draw('mine');
  const { pageOrder, renamePage } = app.useRichTextPagesStore.getState();
  act(() => renamePage(pageOrder[0]!, 'Tides'));
  await leave();
  app.saveDocumentToStorage(earlier); // as when there was no room for the later one
  await restart();
  await app.settle(1000);
  expect([app.writingInWorkspace(id), app.inWorkspace(id), app.isBeingMade(id)]).toEqual([[['Tides', 'Notes of today']], ['mine'], false]);
}, 30_000);

it.each((['highest', 'lowest'] as const).flatMap((number) => [[number, true], [number, false]] as const))(
  'closed as soon as the blank one had merged here, it’s put right with the next start (the workspace’s number is the %s; open: %s)',
  async (number, isOpen) => {
    Object.assign(app.relay, { number, letsIn: false });
    const id = await make(never, true);
    type('Notes of today');
    app.draw('mine');
    const [writing, diagrams] = [app.useRichTextPagesStore.getState(), app.usePageStore.getState()];
    act(() => {
      writing.renamePage(writing.pageOrder[0]!, 'Tides');
      writing.renamePage(app.addPage('prose'), 'Log');
      writing.reorderPages(1, 0);
      diagrams.renamePage(diagrams.pageOrder[0]!, 'Depths');
      app.useReferenceStore.getState().setStyle('mla');
    });
    await app.autosave();
    if (!isOpen) await leave();
    expect(app.isBeingMade(id)).toBe(true);
    device.rooms.get(roomOf(id)!)!.push(encodeStateAsUpdate(app.ydocOf(id)));
    await restart();
    await app.settle(1000);
    const there = app.ydocOf(id);
    const names = [...there.getMap<{ name: string }>('canvasPages').values()].map((page) => page.name);
    expect([app.writingInWorkspace(id), names, there.getMap('metadata').get('citationStyle'), app.inWorkspace(id), app.isBeingMade(id)]).toEqual([
      [['Log', ''], ['Tides', 'Notes of today']], ['Depths'], 'mla', ['mine'], false,
    ]);
  },
  30_000,
);

it('what was typed in the last moment is there, too, and what’s typed in the first', async () => {
  const id = await make(never);
  type('Notes');
  await restart();
  type(' of today');
  await app.settle(1000);
  expect([editor()!.getText(), app.textInWorkspace(id)]).toEqual(['Notes of today', 'Notes of today']);
}, 30_000);

it('deleted here before the workspace heard of it, it isn’t made there', async () => {
  const id = await make(never);
  type('Notes');
  await leave();
  await restart({ isSignedIn: false });
  act(() => void store().deleteDocument(id));
  await app.signInAgain();
  await app.settle(3000);
  expect([app.relay.docs.has(id), app.isBeingMade(id), store().documents[id]]).toEqual([false, false, undefined]);
}, 30_000);

it('that the workspace is busy isn’t a refusal: it’s asked again with the next list', async () => {
  const id = await make(never);
  type('Notes');
  await leave();
  await restart({ refuses: 503 });
  await app.settle(3000);
  expect([app.isBeingMade(id), app.relay.docs.has(id), app.notices().filter((notice) => notice.includes('local document'))]).toEqual([true, false, []]);
  app.relay.rest = null;
  await act(() => app.useRelayDocumentStore.getState().fetchDocumentList().then(() => undefined));
  await app.settle(1000);
  expect([app.isBeingMade(id), app.textInWorkspace(id)]).toEqual([false, 'Notes']);
}, 30_000);

// Chance decides which of the two numbers is the higher one.
it.each([
  ['highest', true], ['lowest', true], ['highest', false], ['lowest', false],
] as const)('its name is kept, and a page that was deleted stays deleted (the workspace’s number is the %s, it’s open: %s)', async (number, isOpen) => {
  Object.assign(app.relay, { letsIn: false, number });
  const id = await make(atOnce);
  act(() => {
    store().renameDocument('Harbour');
    const pages = app.useRichTextPagesStore.getState;
    const [first] = pages().pageOrder;
    const second = app.addPage('prose');
    pages().renamePage(second, 'Tides');
    pages().setActivePage(second);
    pages().deletePage(first!);
  });
  await app.settle(100);
  type('High at noon');
  app.ydocOf(id); // made of the blank one, with this number
  if (!isOpen) await leave();
  await restart();
  await app.settle(1000);
  await app.autosave();
  expect([recordOf(id)?.name, app.isBeingMade(id)]).toEqual(['Harbour', false]);
  if (!isOpen) await act(() => app.openDocumentById(id));
  await app.settle(1000);
  const pages = app.useRichTextPagesStore.getState();
  expect([store().currentDocumentName, recordOf(id)?.name, pages.pageOrder.map((page) => pages.pages[page]!.name)]).toEqual(['Harbour', 'Harbour', ['Tides']]);
  expect([app.ydocOf(id).getMap('metadata').get('title'), app.writingInWorkspace(id)]).toEqual(['Harbour', [['Tides', 'High at noon']]]);
}, 30_000);

it.each([true, false])('refused at the next start, it goes on as a personal one, and that’s said (open: %s)', async (isOpen) => {
  const id = await make(never);
  act(() => store().renameDocument('Harbour'));
  type('Notes of today');
  if (!isOpen) await leave();
  await restart({ refuses: 507 });
  await app.settle(1000);
  const [kept] = Object.values(store().documents).filter((listed) => listed.name === 'Harbour');
  const text = JSON.stringify(app.loadDocumentFromStorage(kept!.id)!.richTextPages);
  expect([kept!.isRelayDocument, recordOf(kept!.id)?.type, text.includes('Notes of today')]).toEqual([false, 'local', true]);
  expect([app.loadDocumentFromStorage(id), recordOf(id), app.isBeingMade(id), app.relay.docs.size]).toEqual([null, undefined, false, 0]);
  expect(roomOf(id)).toBeUndefined();
  expect([store().currentDocumentName, editor()!.getText()]).toEqual(isOpen ? ['Harbour', 'Notes of today'] : ['Elsewhere', 'Moorings']);
  expect(app.notices().filter((notice) => notice.includes('“Harbour”'))).toHaveLength(1);
}, 30_000);

it('worked on signed out, and left, it goes there in the background, and nothing of it is still to be sent', async () => {
  const id = await make(never);
  type('Notes of today');
  await restart({ isSignedIn: false });
  act(() => void app.addPage('prose'));
  await app.autosave();
  await leave();
  expect(app.pendingPagesForDoc(id)).toHaveLength(1);
  await app.signInAgain();
  await app.settle(1000);
  expect([app.isBeingMade(id), app.textInWorkspace(id), app.pendingPagesForDoc(id)]).toEqual([false, 'Notes of today|', []]);
}, 30_000);

it('worked on signed out, it goes there with the next sign-in', async () => {
  const id = await make(never);
  type('Notes of today');
  app.draw('mine');
  await restart({ isSignedIn: false });
  type(' and yesterday');
  await app.autosave();
  await restart({ isSignedIn: false });
  expect([editor()!.getText(), app.isBeingMade(id), app.relay.docs.has(id)]).toEqual(['Notes of today and yesterday', true, false]);
  await app.signInAgain();
  await app.settle(1000);
  await expectAllThere(id, 'Notes of today and yesterday');
}, 30_000);

it.each([true, false])('signed out, another diagram takes the place of the first, and goes there after the next start (with a shape: %s)', async (hasShape) => {
  const id = await make(never);
  await restart({ isSignedIn: false });
  const { pageOrder: [first], setActivePage } = app.usePageStore.getState();
  act(() => setActivePage(app.addPage('canvas')));
  act(() => app.usePageStore.getState().deletePage(first!));
  if (hasShape) app.draw('mine');
  await app.autosave();
  await restart({ isSignedIn: false });
  expect(app.drawn()).toEqual(hasShape ? ['mine'] : []);
  await app.signInAgain();
  await app.settle(1000);
  app.draw('boat');
  await app.autosave();
  const shapes = hasShape ? ['boat', 'mine'] : ['boat'];
  expect([app.inWorkspace(id), app.drawn(), app.isBeingMade(id)]).toEqual([shapes, shapes, false]);
}, 30_000);

it('another tab that’s done with it says so, and one that begins with one', async () => {
  const id = await make(never);
  act(() => store().newDocument());
  const key = `docushark-being-made-${id}`;
  const mark = localStorage.getItem(key)!;
  const changed = () => window.dispatchEvent(new StorageEvent('storage', { key }));
  localStorage.removeItem(key);
  changed();
  expect(app.isBeingMade(id)).toBe(false);
  localStorage.setItem(key, mark);
  changed();
  expect(app.isBeingMade(id)).toBe(true);
  // One that can't be read doesn't stop anything.
  localStorage.setItem(`${key}-broken`, '{');
  changed();
  expect([app.isBeingMade(id), localStorage.getItem(`${key}-broken`)]).toEqual([true, null]);
  // The one that's open here finds out by itself.
  await act(() => app.openDocumentById(id));
  localStorage.removeItem(key);
  changed();
  expect(app.isBeingMade(id)).toBe(true);
});
