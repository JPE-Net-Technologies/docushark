/**
 * New in a workspace: what's done in the new document before the workspace has
 * it is all kept, there and here, whichever way it goes on.
 */
import { act, cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { XmlElement, XmlText } from 'yjs';

vi.mock('y-indexeddb', () => import('../test/deviceDatabases'));
vi.mock('../ui/DocumentEditorToolbar', () => ({ DocumentEditorToolbar: () => null }));
vi.mock('../ui/mobile/MobileProseToolbar', () => ({ MobileProseToolbar: () => null }));
vi.mock('../ui/ProseSelectionBubble', () => ({ ProseSelectionBubble: () => null }));

import { getTransferService } from '../services/DocumentTransferService';
import { useDocumentNamingStore } from '../services/documentNaming';
import { startDocumentTransfers } from '../services/documentTransfers';
import { removeOfflineCopy } from '../services/offlineCopies';
import { openDocumentById } from '../services/openDocument';
import { goOnAs, isBeingMade } from '../store/beingMade';
import { useConnectionStore } from '../store/connectionStore';
import { activeDocReadOnlyReason, useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentSettingsStore } from '../store/documentSettingsStore';
import { documentWorkspaceId } from '../store/documentWorkspace';
import { useFieldStore } from '../store/fieldStore';
import { pushHistory } from '../store/historyStore';
import { makeAvailableOffline } from '../store/offlineAvailability';
import { usePageStore } from '../store/pageStore';
import { pendingPagesForDoc, usePendingSyncPages } from '../store/pendingSyncPages';
import { clearDocumentPdfSettings, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useReferenceStore } from '../store/referenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { copiesThatMayGo } from '../store/storageRoom';
import { useTrashStore } from '../store/trashStore';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { device, plugInDatabases, roomOf } from '../test/deviceDatabases';
import {
  RelaySocket, autosave, box, closeApp, draw, drawn, fillStorage, holdFrames, inWorkspace, list, openSaved, plain, reconnect, relay, savedDocument,
  settle, signInAgain, signOut, startApp, tellEverybody, textInWorkspace, writingInWorkspace, ydocOf,
} from '../test/workspaceRelay';
import { DocumentEditorPanel } from '../ui/DocumentEditorPanel';
import { useNotificationStore } from '../store/notificationStore';
import { addPage } from '../ui/pages/addPage';
import { duplicateWritingPage } from '../ui/pages/duplicateWritingPage';
import { getSyncStateManager } from './SyncStateManager';
import { UnifiedSyncProvider } from './UnifiedSyncProvider';
import { useCollaborationStore } from './collaborationStore';
import { purgeLocalDocRoom } from './ensureCollabSession';
import { __resetProseSchemaForTests, ensureProseSchema } from './proseSchema';

const store = () => usePersistenceStore.getState();
const writing = () => useRichTextPagesStore.getState();
const editor = () => (window as unknown as { __tiptapEditor?: Editor }).__tiptapEditor;
const type = (text: string) => act(() => void editor()!.view.dispatch(editor()!.state.tr.insertText(text)));
const textStored = (id = store().currentDocumentId!) =>
  Object.values(loadDocumentFromStorage(id)!.richTextPages!.pages).map((page) => plain(page.content)).join('|');
const recordOf = (id: string) => useDocumentRegistry.getState().getRecord(id);
const listed = () => act(() => useRelayDocumentStore.getState().fetchDocumentList().then(() => undefined));

/** Give the open document a name, tags, a source, a citation style, a field and a setting. */
async function describeIt(): Promise<void> {
  act(() => {
    store().renameDocument('Harbour');
    useReferenceStore.getState().addReference({ id: 'tides', type: 'book', title: 'Tides' });
    useReferenceStore.getState().setStyle('mla');
    useFieldStore.getState().setField('depth', '12 m');
    useDocumentSettingsStore.getState().set('proseFont', 'inter');
  });
  await act(() => store().setDocumentTags(store().currentDocumentId!, ['sea']));
}
const DESCRIBED = { name: 'Harbour', tags: ['sea'], sources: ['tides'], style: 'mla', fields: ['depth'], settings: { proseFont: 'inter' } };
const describedHere = () => ({
  name: store().currentDocumentName,
  tags: store().documents[store().currentDocumentId!]?.tags,
  sources: Object.keys(useReferenceStore.getState().items),
  style: useReferenceStore.getState().activeStyle,
  fields: Object.keys(useFieldStore.getState().fields),
  settings: useDocumentSettingsStore.getState().settings,
});
function describedThere(id: string) {
  const doc = ydocOf(id);
  const { title, tags, citationStyle } = doc.getMap('metadata').toJSON();
  return { name: title, tags, sources: [...doc.getMap('references').keys()], style: citationStyle, fields: [...doc.getMap('fields').keys()], settings: doc.getMap('settings').toJSON() };
}
/** The names of a document's diagram pages, in order. */
const diagramsHere = () => usePageStore.getState().pageOrder.map((page) => usePageStore.getState().pages[page]!.name);
function diagramsThere(id: string) {
  const { canvasPages, canvasPageOrder } = { canvasPages: ydocOf(id).getMap('canvasPages'), canvasPageOrder: ydocOf(id).getArray<string>('canvasPageOrder') };
  return canvasPageOrder.toArray().filter((page) => canvasPages.has(page)).map((page) => (canvasPages.get(page) as { name: string }).name);
}

/** Hold the workspace's answer to the first document that it's asked for. It can take that, though `status` says it didn't. */
function hold(status?: number, isTaken = false) {
  let answer: () => void = () => {};
  const held = new Promise<number | undefined>((resolve) => (answer = () => resolve(status)));
  let isHeld = false;
  relay.rest = (path, method) => {
    if (method !== 'PUT' || isHeld) return undefined;
    isHeld = true;
    const body = isTaken && loadDocumentFromStorage(path.split('/').pop()!);
    if (body) relay.docs.set(body.id, { live: null, body, permission: 'owner', version: 1, modifiedAt: body.modifiedAt });
    return held;
  };
  return async () => {
    answer();
    await settle();
  };
}
async function make(status?: number, isTaken = false) {
  const answers = hold(status, isTaken);
  const made = store().newWorkspaceDocument();
  await settle(100);
  return { id: store().currentDocumentId!, answers, made };
}

beforeEach(async () => {
  await ensureProseSchema();
  plugInDatabases();
  await startApp();
  render(<DocumentEditorPanel />);
  await settle(100);
});
afterEach(() => {
  cleanup();
  closeApp();
});

// Chance decides which of the two numbers is the higher one.
const numbers = ['highest', 'lowest'] as const;

describe('what’s done before the workspace has the document', () => {
  it('has the first key that’s pressed, before this device has opened a database for it', async () => {
    let made: Promise<unknown>;
    act(() => void (made = store().newWorkspaceDocument()));
    type('N');
    await settle(100);
    type('otes');
    await made!;
    await autosave();
    expect([editor()!.getText(), textInWorkspace(store().currentDocumentId!)]).toEqual(['Notes', 'Notes']);
  });

  it('is in the workspace’s list as soon as it’s made, though nobody says so', async () => {
    relay.tells = false;
    const { id, answers, made } = await make();
    await answers();
    await made;
    expect(useRelayDocumentStore.getState().isRelayDocument(id)).toBe(true);
  });

  it('is kept though there’s no room to note that it’s being made', async () => {
    fillStorage((key) => key.startsWith('docushark-being-made-'));
    const { id, answers, made } = await make();
    type('Notes');
    await answers();
    await made;
    await autosave();
    expect([editor()!.getText(), textInWorkspace(id), isBeingMade(id)]).toEqual(['Notes', 'Notes', false]);
  });

  it('is noted as being made in the place of another document’s copy, when there’s no other', async () => {
    const other = await openSaved();
    const isStored = (key: string) => localStorage.getItem(key) !== null;
    fillStorage((key) => key.startsWith('docushark-being-made-') && isStored(`docushark-doc-${other}`));
    const { id, answers, made } = await make();
    expect([isStored(`docushark-being-made-${id}`), isStored(`docushark-doc-${other}`)]).toEqual([true, false]);
    await answers();
    await made;
  });

  // The last is longer than anything else waits for a connection.
  it.each([0, 500, 3000, 20_000])('is typed on, in the same editor, however long it takes: %i ms', async (ms) => {
    const { id, answers, made } = await make();
    const before = editor();
    type('Notes of ');
    await settle(ms);
    expect(activeDocReadOnlyReason()).toBeNull();
    await answers();
    type('today');
    expect(await made).toEqual({ ok: true, docId: id });
    await autosave();
    expect(editor()).toBe(before);
    expect([editor()!.getText(), textInWorkspace(id), textStored()]).toEqual(Array(3).fill('Notes of today'));
    expect([isBeingMade(id), recordOf(id)?.type, relay.saves.length]).toEqual([false, 'remote', 1]);
  });

  it.each(numbers)('is there with its shapes, name, tags, sources, fields and settings (the workspace’s number is the %s)', async (number) => {
    relay.number = number;
    const { id, answers, made } = await make();
    draw('mine');
    await describeIt();
    await answers();
    await made;
    await autosave();
    expect([drawn(), inWorkspace(id)]).toEqual([['mine'], ['mine']]);
    expect([describedHere(), describedThere(id), recordOf(id)?.name]).toEqual([DESCRIBED, DESCRIBED, 'Harbour']);
  });

  it('is undone and redone', async () => {
    const { id, answers, made } = await make();
    for (const shape of ['first', 'second']) {
      act(() => pushHistory('Add shape'));
      draw(shape);
    }
    act(() => useCollaborationStore.getState().undoCanvas());
    const undone = drawn();
    act(() => useCollaborationStore.getState().redoCanvas());
    act(() => useCollaborationStore.getState().undoCanvas());
    await answers();
    await made;
    await autosave();
    expect([undone, drawn(), inWorkspace(id)]).toEqual(Array(3).fill(['first']));
  });

  it.each(numbers)('is there with its pages: a new one first, one renamed, and the first one gone (the workspace’s number is the %s)', async (number) => {
    relay.number = number;
    const { id, answers, made } = await make();
    const [first] = writing().pageOrder;
    const [firstDiagram] = usePageStore.getState().pageOrder;
    act(() => {
      const second = addPage('prose');
      writing().renamePage(second, 'Tides');
      const third = addPage('prose');
      writing().reorderPages(writing().pageOrder.indexOf(third), 0);
      writing().deletePage(first!);
      writing().setActivePage(second);
      const diagram = addPage('canvas');
      usePageStore.getState().renamePage(diagram, 'Chart');
      usePageStore.getState().setActivePage(diagram);
      usePageStore.getState().deletePage(firstDiagram!);
    });
    await settle(100);
    type('High at noon');
    draw('pier');
    const here = () => writing().pageOrder.map((page) => [writing().pages[page]!.name, plain(writing().pages[page]!.content)]);
    await answers();
    await made;
    await autosave();
    const now = [[writing().pages[writing().pageOrder[0]!]!.name, ''], ['Tides', 'High at noon']];
    expect([here(), writingInWorkspace(id)]).toEqual([now, now]);
    expect(ydocOf(id).getArray('prosePageOrder').toArray()).toEqual(writing().pageOrder); // each once
    expect([diagramsHere(), diagramsThere(id)]).toEqual([['Chart'], ['Chart']]);
    expect([drawn(), inWorkspace(id)]).toEqual([['pier'], ['pier']]);
  });

  it.each(numbers)('is there with its first pages renamed, and behind new ones (the workspace’s number is the %s)', async (number) => {
    relay.number = number;
    const { id, answers, made } = await make();
    const canvas = usePageStore.getState;
    act(() => {
      writing().renamePage(writing().pageOrder[0]!, 'Notes');
      writing().renamePage(addPage('prose'), 'Tides');
      writing().reorderPages(1, 0);
      canvas().renamePage(canvas().pageOrder[0]!, 'Quay');
      canvas().renamePage(addPage('canvas'), 'Chart');
      canvas().reorderPages([...canvas().pageOrder].reverse());
    });
    await answers();
    await made;
    await autosave();
    expect([writing().pageOrder.map((page) => writing().pages[page]!.name), writingInWorkspace(id).map(([name]) => name)]).toEqual(Array(2).fill(['Tides', 'Notes']));
    expect([diagramsHere(), diagramsThere(id)]).toEqual(Array(2).fill(['Chart', 'Quay']));
  });

  it.each(numbers)('leaves what somebody else did there meanwhile (the workspace’s number is the %s)', async (number) => {
    Object.assign(relay, { number, letsIn: false }); // it's asked over REST, and has no room for a live connection yet
    const { id, answers, made } = await make();
    type('Mine');
    await answers();
    await made;
    const theirs = ydocOf(id);
    theirs.getMap('prosePages').set('theirs', { id: 'theirs', name: 'Theirs', order: 1 });
    theirs.getArray('prosePageOrder').push(['theirs']);
    theirs.getMap('metadata').set('title', 'Named there');
    theirs.getMap('metadata').set('citationStyle', 'mla');
    relay.letsIn = true;
    act(() => useCollaborationStore.getState().reconnectNow());
    await settle(1000);
    expect(writingInWorkspace(id).map(([name]) => name)).toEqual([writing().pages[writing().pageOrder[0]!]!.name, 'Theirs']);
    expect([editor()!.getText(), textInWorkspace(id)]).toEqual(['Mine', 'Mine|']);
    expect([store().currentDocumentName, useReferenceStore.getState().activeStyle]).toEqual(['Named there', 'mla']);
  });

  it('is still there when it can’t be joined at first', async () => {
    relay.knows = false;
    const { id, answers, made } = await make();
    type('Notes');
    draw('mine');
    await answers();
    await made;
    await settle(1000);
    expect([editor()!.getText(), drawn(), activeDocReadOnlyReason()]).toEqual(['Notes', ['mine'], null]);
    relay.knows = true;
    act(() => useCollaborationStore.getState().getSyncProvider()!.resync());
    await settle(1000);
    expect([textInWorkspace(id), inWorkspace(id), isBeingMade(id)]).toEqual(['Notes', ['mine'], false]);
  });

  it('keeps its name when the workspace’s list, or a word of it, is from before that', async () => {
    const { id, answers, made } = await make();
    act(() => store().renameDocument('Harbour'));
    await answers();
    await made;
    await autosave();
    const before = list().map((listed) => ({ ...listed, name: 'Untitled Document' }));
    tellEverybody({ eventType: 'updated', docId: id, userId: 'me', metadata: before.find((listed) => listed.id === id) });
    await settle();
    const names = () => [recordOf(id)?.name, useRelayDocumentStore.getState().relayDocuments[id]?.name];
    expect(names()).toEqual(['Harbour', 'Harbour']);
    relay.listed = before;
    await act(() => useRelayDocumentStore.getState().fetchDocumentList().then(() => undefined));
    expect(names()).toEqual(['Harbour', 'Harbour']);
  });
});

it.each(['text on a page that isn’t shown', 'a shape'])('one that’s made with %s has that once', async (what) => {
  act(() => store().newDocument());
  await settle(100);
  if (what === 'a shape') draw('mine');
  else {
    type('Notes');
    act(() => writing().setActivePage(addPage('prose')));
    await settle(100);
  }
  await act(() => store().createRelayDocumentAs('Copy'));
  const id = store().currentDocumentId!;
  await autosave();
  const order = ydocOf(id).getArray(`shapeOrder:${usePageStore.getState().pageOrder[0]}`).toArray();
  expect([textInWorkspace(id), textStored(), order]).toEqual(what === 'a shape' ? ['', '', ['mine']] : ['Notes|', 'Notes|', []]);
});

describe('left before the workspace has it all', () => {
  const other = savedDocument(['theirs'], ['Theirs']);

  /** What the workspace has of it, once: it was sent as a whole when it was made, and never after. */
  async function expectAllThere(id: string): Promise<void> {
    expect([textInWorkspace(id), inWorkspace(id), relay.saves.filter((save) => save.id === id).length]).toEqual(['Notes of today|And tomorrow', ['mine'], 1]);
    expect([isBeingMade(id), recordOf(id)?.type, Object.keys(localStorage).filter((key) => key.includes('being-made'))]).toEqual([false, 'remote', []]);
    await act(() => openDocumentById(id));
    await settle(1000);
    const shown: string[] = [];
    for (const page of writing().pageOrder) {
      act(() => writing().setActivePage(page));
      await settle(100);
      shown.push(editor()!.getText());
    }
    expect([shown, textInWorkspace(id), drawn()]).toEqual([['Notes of today', 'And tomorrow'], 'Notes of today|And tomorrow', ['mine']]);
  }

  it.each([
    ['before it answers', false, {}],
    ['before the first sync', true, { knows: false }],
    ['while it has no room for a live connection', true, { letsIn: false }],
  ])('it goes there in the background, and opens again as it was: %s', async (_, isAnswered, refusal) => {
    Object.assign(relay, refusal);
    const { id, answers, made } = await make();
    type('Notes of today');
    draw('mine');
    act(() => writing().setActivePage(addPage('prose')));
    await settle(100);
    type('And tomorrow');
    if (isAnswered) await answers();
    await openSaved({ body: other });
    await settle(500);
    await answers();
    await made;
    await settle(1000);
    expect(store().currentDocumentId).toBe(other.id);
    Object.assign(relay, { letsIn: true, knows: true });
    await reconnect();
    await settle(1000);
    await expectAllThere(id);
  });

  it.each([
    ['kept here as sync data', true],
    ['only stored here, on a device without a database', false],
  ])('the app shows its own connection meanwhile, and the files in it go along: %s', async (_, isKept) => {
    if (!isKept) vi.stubGlobal('indexedDB', undefined);
    const uploads = vi.spyOn(useRelayDocumentStore.getState(), 'uploadCollabBlobs').mockResolvedValue({} as never);
    const { id, answers, made } = await make();
    type('Notes of today');
    draw('mine');
    act(() => writing().setActivePage(addPage('prose')));
    await settle(100);
    type('And tomorrow');
    act(() => store().newDocument());
    await settle();
    const shown = vi.fn();
    const stop = useConnectionStore.subscribe(shown);
    uploads.mockClear();
    await answers();
    await made;
    await settle(1000);
    stop();
    expect(shown).not.toHaveBeenCalled();
    expect(uploads.mock.calls.map(([sent]) => [sent.id, Object.values(sent.pages)[0]!.shapeOrder])).toEqual([[id, ['mine']]]);
    await expectAllThere(id);
  });

  it.each([
    ['its answer is late', false, false],
    ['the answer got lost', true, false],
    ['and it’s in the list by then', false, true],
  ])('opened again before it answers, it’s gone on with at once: %s', async (_, isLost, isListed) => {
    const { id, answers, made } = isLost ? await make(503, true) : await make(undefined, isListed);
    type('Notes of ');
    draw('mine');
    await openSaved({ body: other });
    await settle();
    await act(() => openDocumentById(id));
    await settle(500);
    act(() => useCollaborationStore.getState().undoCanvas()); // what it's opened with isn't undone
    expect([editor()!.getText(), drawn()]).toEqual(['Notes of ', ['mine']]);
    act(() => void editor()!.commands.focus('end'));
    type('today');
    await answers();
    await made;
    await autosave();
    expect([textInWorkspace(id), inWorkspace(id), textStored()]).toEqual(['Notes of today', ['mine'], 'Notes of today']);
  });

  it.each([
    ['kept here as sync data', () => undefined],
    ['on a device without a database', () => void vi.stubGlobal('indexedDB', undefined)],
    ['its sync data is gone', () => device.rooms.clear()],
  ])('opened again before it answers, everything in it is still there: %s', async (_, meanwhile) => {
    const { id, answers, made } = await make();
    type('Notes');
    draw('mine');
    await describeIt();
    act(() => {
      writing().setActivePage(addPage('prose'));
      usePageStore.getState().setActivePage(addPage('canvas'));
    });
    await settle(100);
    type('High at noon');
    draw('pier');
    const pages = [writing().pageOrder, usePageStore.getState().pageOrder];
    await openSaved({ body: other });
    await settle();
    meanwhile();
    __resetProseSchemaForTests(); // as when no editor has been shown
    await act(() => openDocumentById(id));
    draw('tide'); // before what's kept of it has been read, or the editor's code
    await settle(500);
    draw('boat');
    // It's all in what this device keeps of it, from the moment that it's joined.
    const yjsDoc = useCollaborationStore.getState().getYjsDocument()!;
    expect([yjsDoc.getProsePageList().pageOrder, yjsDoc.getCanvasPageList().pageOrder]).toEqual(pages);
    await answers();
    await made;
    await autosave();
    expect([writing().pageOrder, usePageStore.getState().pageOrder]).toEqual(pages);
    expect([textInWorkspace(id), textStored()]).toEqual(Array(2).fill('Notes|High at noon'));
    expect(pages[1]!.map((page) => ydocOf(id).getArray(`shapeOrder:${page}`).toArray())).toEqual([['mine'], ['pier', 'tide', 'boat']]);
    expect([describedHere(), describedThere(id)]).toEqual([DESCRIBED, DESCRIBED]);
  });

  it('its PDF settings cleared after it was left, it isn’t sent whole', async () => {
    const { id, answers, made } = await make();
    type('Mine');
    await openSaved({ body: other });
    await settle();
    act(() => void clearDocumentPdfSettings(id)); // that sends any other document
    await answers();
    await made;
    await settle(1000);
    expect([textInWorkspace(id), relay.saves.filter((save) => save.id === id).length]).toEqual(['Mine', 1]);
  });

  it('opened again, and another one right after that, the other one is live', async () => {
    const { id, answers, made } = await make();
    type('Mine');
    const theirs = await openSaved({ body: other });
    act(() => {
      void openDocumentById(id);
      void openDocumentById(theirs);
    });
    await settle(500);
    await answers();
    await made;
    await settle(1000);
    expect([store().currentDocumentId, useCollaborationStore.getState().config?.documentId, editor()!.getText()]).toEqual([theirs, theirs, 'Theirs']);
    expect([textInWorkspace(id), textInWorkspace(theirs)]).toEqual(['Mine', 'Theirs']);
  });

  it.each([
    ['before the answer, it goes there as soon as that comes', true],
    ['after it, it goes there at once', false],
  ])('it doesn’t wait for the workspace’s list: left %s', async (_, isLeftFirst) => {
    relay.knows = isLeftFirst; // or it would all be there before it's left
    const { id, answers, made } = await make();
    type('Notes');
    const { rest } = relay;
    relay.rest = (path, method) => (method === 'GET' ? 503 : rest!(path, method));
    const leave = () => act(() => store().newDocument());
    if (isLeftFirst) leave();
    await answers();
    await made;
    relay.knows = true;
    if (!isLeftFirst) leave();
    await settle(1000);
    expect([isBeingMade(id), textInWorkspace(id)]).toEqual([false, 'Notes']);
  });

  it('opened again while it’s being sent, it opens at once, and is written on', async () => {
    const { id, answers, made } = await make();
    type('Notes of today');
    await openSaved({ body: other });
    const arrive = holdFrames();
    await answers();
    await made;
    expect([isBeingMade(id), RelaySocket.open.size]).toEqual([true, 2]);
    await act(() => openDocumentById(id));
    expect(store().currentDocumentId).toBe(id);
    arrive();
    await settle(1000);
    act(() => void editor()!.commands.focus('end'));
    type(', and tomorrow');
    await autosave();
    expect([editor()!.getText(), textInWorkspace(id), textStored()]).toEqual(Array(3).fill('Notes of today, and tomorrow'));
    expect([isBeingMade(id), RelaySocket.open.size]).toEqual([false, 1]);
  });

  it('what can’t be sent stays here, and goes with the workspace’s next list', async () => {
    relay.letsIn = false;
    const { id, answers, made } = await make();
    type('Notes of today');
    await answers();
    await made;
    act(() => store().newDocument());
    await settle(1000);
    expect([isBeingMade(id), textStored(id), textInWorkspace(id)]).toEqual([true, 'Notes of today', '']);
    // One that never answers is given up, in time for the next one.
    relay.letsIn = true;
    const frames = vi.spyOn(RelaySocket.prototype, 'send').mockImplementation(() => undefined);
    await listed();
    await settle(1000);
    expect([isBeingMade(id), RelaySocket.open.size]).toEqual([true, 1]);
    await settle(30_000);
    expect([isBeingMade(id), RelaySocket.open.size]).toEqual([true, 0]);
    frames.mockRestore();
    await listed();
    await settle(1000);
    expect([isBeingMade(id), textInWorkspace(id), Object.keys(store().documents).length]).toEqual([false, 'Notes of today', 1]);
  });

  it.each([false, true])('what somebody else has done in it there stays (the answer got lost: %s)', async (isLost) => {
    relay.letsIn = false;
    const { id, answers, made } = isLost ? await make(503, true) : await make();
    type('Mine');
    if (isLost) await listed();
    await answers();
    await made;
    const theirs = ydocOf(id);
    const [page] = theirs.getArray<string>('prosePageOrder').toArray();
    const paragraph = new XmlElement('paragraph');
    paragraph.insert(0, [new XmlText('Theirs, too')]);
    theirs.getXmlFragment(`prose:${page}`).push([paragraph]);
    theirs.getMap(`shapes:${ydocOf(id).getArray('canvasPageOrder').get(0)}`).set('theirs', box('theirs'));
    relay.letsIn = true;
    await openSaved({ body: other });
    await settle(1000);
    expect([textInWorkspace(id).includes('Theirs, too'), textInWorkspace(id).includes('Mine'), inWorkspace(id)]).toEqual([true, true, ['theirs']]);
  });

  it('a page of it that somebody deletes there afterwards doesn’t come back from here', async () => {
    const { id, answers, made } = await make();
    type('Notes');
    const pages: string[] = [];
    act(() => void pages.push(addPage('prose'), addPage('canvas')));
    await openSaved({ body: other });
    await settle();
    await answers();
    await made;
    await settle(1000);
    const names = () => [writingInWorkspace(id).length, diagramsThere(id).length];
    // None of its pages is still to be sent, or its copy on this device couldn't be removed.
    expect([isBeingMade(id), pendingPagesForDoc(id), names()]).toEqual([false, [], [2, 2]]);
    const doc = ydocOf(id);
    doc.getMap('prosePages').delete(pages[0]!);
    doc.getArray('prosePageOrder').delete(1, 1);
    doc.getMap('canvasPages').delete(pages[1]!);
    doc.getArray('canvasPageOrder').delete(1, 1);
    await act(() => openDocumentById(id));
    await settle(1000);
    expect([names(), writing().pageOrder.length, usePageStore.getState().pageOrder.length]).toEqual([[1, 1], 1, 1]);
  });

  /** Give it a name, or tags, or both, in the list of documents. */
  const callInList = (id: string, what = 'both') =>
    act(async () => {
      if (what !== 'tags') await store().renameDocumentById(id, 'Quay');
      if (what !== 'a name') await store().setDocumentTags(id, ['tidal']);
    });
  const calledThere = (id: string) => [describedThere(id).name, describedThere(id).tags];

  it.each(numbers.flatMap((number) => [[number, 'left'], [number, 'opened again']] as const))(
    'what it’s called in the list before the workspace has it, it’s called (the workspace’s number is the %s; %s)',
    async (number, then) => {
      relay.number = number;
      const { id, answers, made } = await make();
      act(() => store().renameDocument('Harbour'));
      type('Notes');
      await openSaved({ body: other });
      await settle();
      await callInList(id);
      if (then === 'opened again') {
        await act(() => openDocumentById(id));
        await settle(500);
        expect([store().currentDocumentName, store().documents[id]?.tags]).toEqual(['Quay', ['tidal']]);
      }
      await answers();
      await made;
      await settle(1000);
      expect([isBeingMade(id), calledThere(id), recordOf(id)?.name, loadDocumentFromStorage(id)!.name]).toEqual([false, ['Quay', ['tidal']], 'Quay', 'Quay']);
      expect([textInWorkspace(id), relay.saves.filter((save) => save.id === id).length]).toEqual(['Notes', 1]);
    },
  );

  it.each(numbers.flatMap((number) => [[number, 'a name'], [number, 'tags']] as const))('and so it is when that’s while it’s being sent (the workspace’s number is the %s; %s)', async (number, what) => {
    relay.number = number;
    const { id, answers, made } = await make();
    act(() => store().renameDocument('Harbour'));
    await act(() => store().setDocumentTags(id, ['sea']));
    type('Notes');
    await openSaved({ body: other });
    await settle();
    const arrive = holdFrames(); // on a slow connection
    await answers();
    await made;
    await callInList(id, what);
    const called = what === 'tags' ? ['Harbour', ['tidal']] : ['Quay', ['sea']];
    arrive();
    await settle(1000);
    expect([isBeingMade(id), calledThere(id), recordOf(id)?.name, loadDocumentFromStorage(id)!.name]).toEqual([false, called, called[0], called[0]]);
  });

  it.each(numbers.flatMap((number) => [[number, 'a device'], [number, 'one without a database']] as const))(
    'it got there, which was never confirmed: what has been changed in it since stays (the workspace’s number is the %s; on %s)',
    async (number, where) => {
      if (where !== 'a device') vi.stubGlobal('indexedDB', undefined);
      relay.number = number;
      const { id, answers, made } = await make();
      const [notes, chart] = [writing().pageOrder[0]!, usePageStore.getState().pageOrder[0]!];
      const added: string[] = [];
      act(() => {
        store().renameDocument('Harbour');
        useReferenceStore.getState().setStyle('mla');
        writing().renamePage(notes, 'Tides');
        usePageStore.getState().renamePage(chart, 'Depths');
        added.push(addPage('prose'), addPage('canvas'));
        writing().renamePage(added[0]!, 'Log');
        usePageStore.getState().renamePage(added[1]!, 'Berths');
      });
      type('Notes');
      draw('mine');
      await openSaved({ body: other });
      await settle();
      const { requestSync } = UnifiedSyncProvider.prototype;
      vi.spyOn(UnifiedSyncProvider.prototype, 'requestSync').mockImplementationOnce(function (this: UnifiedSyncProvider) {
        requestSync.call(this);
        [...RelaySocket.open].pop()!.drop();
      });
      await answers();
      await made;
      await settle(1000);
      const there = () => [describedThere(id).name, describedThere(id).style, diagramsThere(id), writingInWorkspace(id), inWorkspace(id)];
      expect([isBeingMade(id), ...there()]).toEqual([true, 'Harbour', 'mla', ['Depths', 'Berths'], [['Tides', 'Notes'], ['Log', '']], ['mine']]);

      const doc = ydocOf(id);
      doc.getMap('metadata').set('title', 'Quay');
      doc.getMap('metadata').set('citationStyle', 'chicago');
      doc.getMap('prosePages').set(notes, { id: notes, name: 'Currents', order: 1 });
      doc.getMap('canvasPages').set(chart, { id: chart, name: 'Shoals' });
      doc.getMap('prosePages').set('wharf', { id: 'wharf', name: 'Wharf', order: 0 });
      doc.getMap('prosePages').delete(added[0]!);
      doc.getMap('canvasPages').delete(added[1]!);
      doc.getArray('prosePageOrder').delete(1, 1);
      doc.getArray('prosePageOrder').insert(0, ['wharf']);
      doc.getArray('canvasPageOrder').delete(1, 1);
      const changed = ['Quay', 'chicago', ['Shoals'], [['Wharf', ''], ['Currents', 'Notes']], ['mine']];
      expect(there()).toEqual(changed);
      await listed();
      await settle(1000);
      expect([isBeingMade(id), ...there()]).toEqual([false, ...changed]);
      await act(() => openDocumentById(id));
      await settle(1000);
      const names = writing().pageOrder.map((page) => writing().pages[page]!.name);
      expect([store().currentDocumentName, useReferenceStore.getState().activeStyle, diagramsHere(), names, drawn()]).toEqual(['Quay', 'chicago', ['Shoals'], ['Wharf', 'Currents'], ['mine']]);
      expect(there()).toEqual(changed);
    },
  );

  it('deleted before the workspace answers, brought back as a personal one, and moved there, it’s there once', async () => {
    const { id, answers, made } = await make();
    type('Notes');
    draw('mine');
    await openSaved({ body: other });
    await settle();
    act(() => void store().deleteDocument(id));
    await act(() => useTrashStore.getState().restore(id).then(() => undefined));
    expect([isBeingMade(id), recordOf(id)?.type, textStored(id)]).toEqual([false, 'local', 'Notes']);
    // As `useDocumentBrowserModel` does it.
    startDocumentTransfers();
    void getTransferService()!.transferToRelay(id);
    await settle(1000);
    useDocumentRegistry.getState().removeDocument(id);
    void purgeLocalDocRoom(id);
    await settle();
    await listed();
    await settle(1000);
    await answers();
    await made;
    await act(() => openDocumentById(id));
    await settle(1000);
    expect([editor()!.getText(), drawn(), textInWorkspace(id), inWorkspace(id)]).toEqual(['Notes', ['mine'], 'Notes', ['mine']]);
  });

  it('and deleted there while it’s being sent, it stays deleted, and what was written in it is in Trash', async () => {
    const { id, answers, made } = await make();
    type('Notes');
    await openSaved({ body: other });
    await settle();
    const arrive = holdFrames();
    await answers();
    await made;
    expect([isBeingMade(id), RelaySocket.open.size]).toEqual([true, 2]);
    relay.docs.delete(id);
    arrive();
    tellEverybody({ eventType: 'deleted', docId: id, userId: 'you' });
    await settle(1000);
    await listed();
    await settle(1000);
    expect([isBeingMade(id), store().documents[id], relay.docs.has(id)]).toEqual([false, undefined, false]);
    expect(useTrashStore.getState().items.map((item) => item.id)).toEqual([id]);
  });

  it('its offline copy can’t be removed while the text is only in that', async () => {
    relay.letsIn = false;
    const { id, answers, made } = await make();
    type('Notes');
    await answers();
    await made;
    await openSaved({ body: other });
    await settle();
    ydocOf(id); // somebody has it open there
    device.rooms.clear();
    expect([await removeOfflineCopy(id), textStored(id)]).toEqual(['unsynced', 'Notes']);
    await act(() => openDocumentById(id));
    await settle(500);
    expect([editor()!.getText(), textStored(id)]).toEqual(['Notes', 'Notes']);
  });

  it.each(numbers)('what’s here isn’t replaced by the workspace’s copy, nor removed, while that’s the blank one (its number is the %s)', async (number) => {
    Object.assign(relay, { letsIn: false, number });
    const { id, answers, made } = await make();
    type('Notes');
    act(() => {
      store().renameDocument('Harbour');
      writing().renamePage(writing().pageOrder[0]!, 'Tides');
    });
    await answers();
    await made;
    expect(ydocOf(id).getMap('metadata').get('title')).toBe('Untitled Document'); // somebody has it open there
    await settle(20_000); // no live connection comes, and REST would do
    await openSaved({ body: other });
    relay.docs.get(id)!.modifiedAt = Date.now() + 60_000; // and works on it
    await settle();
    await act(async () => {
      await useRelayDocumentStore.getState().fetchDocumentList();
      await useRelayDocumentStore.getState().refreshStaleCachedDocuments();
      await makeAvailableOffline(recordOf(id)!);
    });
    expect([copiesThatMayGo(new Set()).some((copy) => copy.id === id), await removeOfflineCopy(id)]).toEqual([false, 'unsynced']);
    const seen = () => [store().currentDocumentName, writing().pages[writing().pageOrder[0]!]!.name, editor()!.getText()];
    for (const time of ['first', 'second']) {
      if (time === 'second') await openSaved({ body: other }); // with what REST has brought meanwhile
      await act(() => openDocumentById(id));
      await settle(500);
      expect([time, isBeingMade(id), ...seen()]).toEqual([time, true, 'Harbour', 'Tides', 'Notes']);
    }
    relay.letsIn = true;
    act(() => useCollaborationStore.getState().reconnectNow());
    await settle(1000);
    expect([isBeingMade(id), ...seen()]).toEqual([false, 'Harbour', 'Tides', 'Notes']);
    expect([describedThere(id).name, writingInWorkspace(id)]).toEqual(['Harbour', [['Tides', 'Notes']]]);
  });

  it('several go one by one', async () => {
    relay.letsIn = false;
    const ids: string[] = [];
    for (const text of ['One', 'Two', 'Three']) {
      const made = act(() => store().newWorkspaceDocument());
      await settle(500);
      await made;
      type(text);
      ids.push(store().currentDocumentId!);
    }
    act(() => store().newDocument());
    await settle(500);
    relay.letsIn = true;
    let most = 0;
    const open = vi.spyOn(RelaySocket.open, 'add').mockImplementation(function (this: Set<RelaySocket>, socket) {
      Set.prototype.add.call(this, socket);
      most = Math.max(most, this.size);
      return this;
    });
    await act(() => useRelayDocumentStore.getState().fetchDocumentList().then(() => undefined));
    await settle(2000);
    open.mockRestore();
    expect([ids.map(textInWorkspace), ids.some(isBeingMade), most]).toEqual([['One', 'Two', 'Three'], false, 1]);
  });

  it('opened again, and answered before its session has begun, it’s joined all the same', async () => {
    const { id, answers, made } = await make();
    type('Notes');
    act(() => store().newDocument()); // so that no session is up
    await settle();
    relay.findingTakes = 1000;
    await act(() => openDocumentById(id));
    await answers();
    await made;
    await settle(500);
    expect(useCollaborationStore.getState().isActive).toBe(false);
    await settle(2000);
    await autosave();
    expect([editor()!.getText(), textInWorkspace(id), relay.saves.length]).toEqual(['Notes', 'Notes', 1]);
  });

  it('the editor stays signed in to the workspace, though the document’s connection wasn’t up yet', async () => {
    await make();
    act(() => useRelayDocumentStore.setState({ authenticated: false }));
    act(() => store().newDocument());
    expect(useRelayDocumentStore.getState().authenticated).toBe(true);
  });
});

/** What this device keeps of a document for when it's offline, or opened again. */
const copyOf = (id: string) => device.databases.get('docushark-relay-cache')?.get('documents')?.rows.get(`ws1\0${id}`);
const isIn = (copy: unknown, text: string) => (JSON.stringify(copy) ?? '').includes(text);

it('its copies here have what was written in it once the workspace does, and there’s none before that has the document', async () => {
  const { id, answers, made } = await make();
  type('Notes');
  await autosave();
  expect([roomOf(id), copyOf(id)]).toEqual([`relay.example:${id}`, undefined]);
  await answers();
  await made;
  await settle();
  const { documentCache } = useRelayDocumentStore.getState();
  const { getDocumentContent } = useDocumentRegistry.getState();
  expect([copyOf(id), documentCache[id], getDocumentContent(id)].map((copy) => isIn(copy, 'Notes'))).toEqual([true, true, true]);
});

it('that’s the first workspace’s also when another one is open by the time it’s all there', async () => {
  const { id, answers, made } = await make();
  type('Notes');
  act(() => store().newDocument());
  await settle();
  const arrive = holdFrames();
  await answers();
  await made;
  await signInAgain('ws2');
  arrive();
  await settle(1000);
  expect([isBeingMade(id), textInWorkspace(id), isIn(copyOf(id), 'Notes')]).toEqual([false, 'Notes', true]);
  const { rows } = device.databases.get('docushark-relay-cache')!.get('documents')!;
  expect([...rows.keys()].filter((key) => String(key).endsWith(id))).toEqual([`ws1\0${id}`]);
});

describe('the workspace left meanwhile', () => {
  it('signing out keeps it here, open, and it goes there with the next sign-in', async () => {
    const { id, answers, made } = await make();
    type('Notes of ');
    draw('mine');
    await signOut();
    await settle();
    act(() => void editor()!.commands.focus('end'));
    type('today');
    await answers();
    await made;
    await autosave();
    expect([editor()!.getText(), textStored(), drawn(), activeDocReadOnlyReason()]).toEqual(['Notes of today', 'Notes of today', ['mine'], null]);
    await signInAgain();
    await settle(1000);
    expect([editor()!.getText(), textInWorkspace(id), inWorkspace(id)]).toEqual(['Notes of today', 'Notes of today', ['mine']]);
  });

  it('switching to another closes it, and what was done in it is kept for the first', async () => {
    const { id, answers, made } = await make();
    type('Notes');
    act(() => store().renameDocument('Harbour'));
    await signInAgain('ws2');
    await settle();
    expect(store().currentDocumentId).not.toBe(id);
    await answers();
    await made;
    await settle(1000);
    expect([documentWorkspaceId(id), isBeingMade(id), textStored(id), recordOf(id)?.name]).toEqual(['ws1', true, 'Notes', 'Harbour']);
    expect(recordOf(id)).toMatchObject({ type: 'remote', workspaceId: 'ws1' });
    expect([getSyncStateManager().hasPendingChanges(id), textInWorkspace(id), relay.saves.length]).toEqual([false, '', 1]);
    await signInAgain('ws1');
    await settle(1000);
    expect([isBeingMade(id), textInWorkspace(id), describedThere(id).name, relay.saves.length]).toEqual([false, 'Notes', 'Harbour', 1]);
  });

  it('and when the first doesn’t take it after all, no copy of it stays among that one’s', async () => {
    const { id, answers, made } = await make(503);
    type('Notes');
    await signInAgain('ws2');
    await settle();
    const removed = vi.spyOn(RelayDocumentCache, 'remove');
    await answers();
    await made;
    expect(removed.mock.calls).toEqual([['ws1', id]]);
    expect(Object.values(store().documents).map((kept) => [kept.isRelayDocument, textStored(kept.id)])).toEqual([[false, 'Notes']]);
  });
});

it.each(['a new one', 'a copy with text'])('no answer came, and another workspace is open by now: that one isn’t asked for %s', async (what) => {
  let asked = 0;
  relay.rest = (_, method) => {
    if (method !== 'PUT') return undefined;
    asked += 1;
    throw new TypeError('Failed to fetch');
  };
  if (what !== 'a new one') {
    act(() => store().newDocument());
    await settle(100);
    type('Notes');
  }
  const made = what === 'a new one' ? store().newWorkspaceDocument() : store().createRelayDocumentAs('Copy');
  await settle(100);
  if (what === 'a new one') type('Notes');
  await signInAgain('ws2');
  await settle(2000);
  expect([(await made).ok, asked]).toEqual([false, 1]);
  expect(Object.values(store().documents).map((kept) => [kept.isRelayDocument, textStored(kept.id)])).toEqual([[false, 'Notes']]);
});

describe('when the workspace doesn’t take it', () => {
  it.each([
    ['', () => undefined],
    [', without room for a second copy', () => void fillStorage(undefined, 1000)],
  ])('it goes on as a personal one, from the same place%s', async (_, meanwhile) => {
    const { id, answers, made } = await make(503);
    act(() => editor()!.view.focus());
    type(`${'Notes of old. '.repeat(100)}Notes of `);
    type('.');
    act(() => void editor()!.commands.setTextSelection(editor()!.state.selection.from - 1));
    draw('mine');
    await autosave();
    meanwhile();
    await answers();
    expect(await made).toMatchObject({ ok: false });
    expect(editor()!.view.hasFocus()).toBe(true);
    await settle(500);
    type('today');
    const now = store().currentDocumentId!;
    expect([editor()!.getText().slice(1400), drawn(), activeDocReadOnlyReason()]).toEqual(['Notes of today.', ['mine'], null]);
    expect([recordOf(now)?.type, recordOf(id), loadDocumentFromStorage(id)]).toEqual(['local', undefined, null]);
    expect([isBeingMade(id), useCollaborationStore.getState().isActive, relay.docs.has(id)]).toEqual([false, false, false]);
    expect(useRelayDocumentStore.getState().authenticated).toBe(true);
  });

  it.each([
    ['once, and it’s asked again', 1, 'remote'],
    ['twice', 2, 'local'],
  ])('no answer came: %s', async (_, times, type_) => {
    let asked = 0;
    relay.rest = (__, method) => {
      if (method !== 'PUT' || (asked += 1) > times) return undefined;
      throw new TypeError('Failed to fetch');
    };
    const made = store().newWorkspaceDocument();
    await settle(100);
    type('Notes');
    await settle(2000);
    expect((await made).ok).toBe(type_ === 'remote');
    const id = store().currentDocumentId!;
    expect([recordOf(id)?.type, editor()!.getText(), isBeingMade(id)]).toEqual([type_, 'Notes', false]);
  });

  it('the workspace made it, and only its answer got lost: it’s asked again, and says so', async () => {
    let asked = 0;
    relay.rest = (path, method) => {
      if (method !== 'PUT' || (asked += 1) > 1) return undefined;
      const body = loadDocumentFromStorage(path.split('/').pop()!)!;
      relay.docs.set(body.id, { live: null, body, permission: 'owner', version: 1, modifiedAt: body.modifiedAt });
      throw new TypeError('Failed to fetch');
    };
    relay.listed = []; // from just before
    const made = store().newWorkspaceDocument();
    await settle(100);
    type('Notes');
    await settle(2000);
    const id = store().currentDocumentId!;
    expect([(await made).ok, asked, recordOf(id)?.type, textInWorkspace(id), isBeingMade(id)]).toEqual([true, 2, 'remote', 'Notes', false]);
  });

  it('it keeps the pages that were added before there was a connection', async () => {
    const answers = hold(503);
    const made = store().newWorkspaceDocument();
    act(() => void addPage('prose'));
    await settle(100);
    type('Notes');
    expect(Object.keys(usePendingSyncPages.getState().pending)).toHaveLength(1);
    await answers();
    await made;
    await autosave();
    expect([writing().pageOrder.length, usePendingSyncPages.getState().pending]).toEqual([2, {}]);
  });

  it('it keeps the text of a page that was only duplicated', async () => {
    const { answers, made } = await make(503);
    type('Notes');
    act(() => void duplicateWritingPage(writing().activePageId!));
    await answers();
    await made;
    await autosave();
    expect(writing().pageOrder.map((page) => plain(writing().pages[page]!.content))).toEqual(['Notes', 'Notes']);
    expect(textStored()).toBe('Notes|Notes');
    expect(usePendingSyncPages.getState().pending).toEqual({}); // or their text would be left out of a later move to the workspace
    expect(editor()!.view.hasFocus()).toBe(false); // it had none
  });

  it('it can still go there later, with what was written since', async () => {
    const { answers, made } = await make(503);
    type('Notes of ');
    await answers();
    await made;
    await settle(500);
    type('today');
    await act(() => store().createRelayDocumentAs('Copy'));
    await autosave();
    expect([editor()!.getText(), textInWorkspace(store().currentDocumentId!)]).toEqual(Array(2).fill('Notes of today'));
  });

  it('another document that’s open by then keeps its pages', async () => {
    const body = savedDocument(['theirs'], ['Theirs']);
    const second = { id: 'w2', name: 'Second', content: '<p>Their second page</p>', order: 1, createdAt: 1, modifiedAt: 1 };
    const other = { ...body, richTextPages: { ...body.richTextPages!, pages: { ...body.richTextPages!.pages, w2: second }, pageOrder: ['w1', 'w2'] } };
    const { answers, made } = await make(503);
    type('Mine');
    await openSaved({ body: other });
    await settle(500);
    await answers();
    await made;
    act(() => writing().setActivePage('w2'));
    await settle(500);
    expect([editor()!.getText(), textInWorkspace(other.id)]).toEqual(['Their second page', 'Theirs|Their second page']);
  });

  it('nor does what was left off go into one that is opened before an editor came for it', async () => {
    const other = savedDocument([], ['Theirs']);
    const { id } = await make();
    type('Mine');
    act(() => goOnAs(id, 'elsewhere'));
    await openSaved({ body: other });
    await settle(500);
    expect([editor()!.getText(), textInWorkspace(other.id)]).toEqual(['Theirs', 'Theirs']);
  });

  it('it’s still named after the heading that was being written', async () => {
    const { answers, made } = await make(503);
    act(() => void editor()!.commands.setHeading({ level: 1 }));
    type('Harbour');
    await answers();
    await made;
    await settle(500);
    act(() => void editor()!.commands.splitBlock());
    expect(store().currentDocumentName).toBe('Harbour');
  });

  it('what it was asked before that still works: to undo the name, or to give one', async () => {
    const act1 = (label: string) => act(() => useNotificationStore.getState().notifications.find(({ actionLabel }) => actionLabel === label)!.onAction!());
    const named = await make(503);
    act(() => void editor()!.commands.setHeading({ level: 1 }));
    type('Harbour');
    act(() => void editor()!.commands.splitBlock());
    expect(store().currentDocumentName).toBe('Harbour');
    await named.answers();
    await named.made;
    act1('Undo');
    expect(store().currentDocumentName).toBe('Untitled Document');

    const unnamed = await make(503);
    type('Notes of the day');
    await settle(5000);
    await unnamed.answers();
    await unnamed.made;
    const asked = useDocumentNamingStore.getState().titleEditRequest;
    act1('Rename');
    expect(useDocumentNamingStore.getState().titleEditRequest).not.toBe(asked);
  });
});
