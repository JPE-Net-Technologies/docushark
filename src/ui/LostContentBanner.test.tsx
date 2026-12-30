/**
 * A document that the workspace lists, but whose content it has lost: nothing
 * is sent by itself, and putting this device's copy back takes a person, from
 * the banner to the relay. The real provider, stores, Y.Docs and dialog; only
 * the relay is a stand-in.
 *
 * It used to be saved whole by whichever device opened it first, however old
 * its copy was.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Doc as YDoc, applyUpdate, encodeStateAsUpdate } from 'yjs';
import { useCollaborationStore } from '../collaboration/collaborationStore';
import { ensureProseSchema } from '../collaboration/proseSchema';
import { getSyncStateManager } from '../collaboration/SyncStateManager';
import { useCollectionStore } from '../store/collectionStore';
import { useConnectionStore } from '../store/connectionStore';
import { activeDocReadOnlyReason, useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useNotLiveStore } from '../store/notLive';
import { usePageStore } from '../store/pageStore';
import { usePendingSyncPages } from '../store/pendingSyncPages';
import { loadDocumentFromStorage, saveDocumentPdfSettings, saveDocumentToStorage, usePersistenceStore } from '../store/persistenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import {
  autosave, box, closeApp, draw, drawn, fillStorage, inWorkspace, loadSyncData, lose, notices, openAgain, openFromList, openSaved, reconnect, relay,
  savedDocument, settle, signIn, someoneSaves, startApp, syncDataHere, writtenInWorkspace, ydocOf,
} from '../test/workspaceRelay';
import { STORAGE_KEYS, copyIsFrom, type DiagramDocument } from '../types/Document';
import { formatMoment } from '../utils/formatMoment';
import { ConfirmDialogHost } from './confirm/ConfirmDialog';
import { LostContentBanner } from './LostContentBanner';

const DAY = 24 * 60 * 60 * 1000;
const collab = () => useCollaborationStore.getState();
const banner = () => screen.queryByRole('status')?.textContent ?? null;
const question = () => screen.queryByRole('alertdialog');
const button = (name: string) => screen.getByRole('button', { name });
/** Press the banner's button, and let what follows happen. */
async function putBack(): Promise<void> {
  fireEvent.click(button('Put this copy back'));
  await settle();
}
/** Answer the question. Its button has the banner's words, so it's the one in the dialog. */
async function answer(name: 'Put this copy back' | 'Cancel'): Promise<void> {
  fireEvent.click([...question()!.querySelectorAll('button')].find((option) => option.textContent === name)!);
  await settle();
}
/** The personal copies kept on this device, by name, with their shapes. */
const keptApart = () =>
  Object.values(usePersistenceStore.getState().documents)
    .filter(({ isRelayDocument }) => !isRelayDocument)
    .map(({ id, name }) => [name, ...Object.keys(loadDocumentFromStorage(id)!.pages['p1']!.shapes).sort()]);

let lastWeek: number;
beforeEach(async () => {
  await startApp();
  lastWeek = Date.now() - 7 * DAY;
  render(<><LostContentBanner /><ConfirmDialogHost /></>);
});
afterEach(() => closeApp());

/** Open a document from last week, whose content the workspace has just lost. */
async function openLost({ body = savedDocument(), permission = 'owner' as 'owner' | 'edit' | 'view', changedAt = lastWeek } = {}): Promise<string> {
  const id = await openSaved({ body: { ...body, modifiedAt: lastWeek }, permission });
  relay.docs.get(id)!.modifiedAt = changedAt;
  lose(id);
  return id;
}

describe('a document whose content the workspace has lost', () => {
  it('takes no edits, says why and from when the copy here is, and sends nothing by itself', async () => {
    const id = await openLost();
    draw('early');
    await settle();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(banner()).toBe(
      `The workspace has lost this document’s content. This device has a copy from ${formatMoment(lastWeek)}.Put this copy back`,
    );
    await autosave(); // with what was drawn while it opened
    await reconnect();
    await settle(60_000);
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(drawn()).toEqual(['early', 'theirs']);
    expect(relay.saves).toEqual([]);
    expect(getSyncStateManager().hasPendingChanges(id)).toBe(false);
    expect(notices()).toEqual([]);
  });

  it('sends none of its files by itself, only with its copy', async () => {
    const body = savedDocument(['theirs', 'file']);
    body.pages['p1']!.shapes['file'] = { ...box('file'), type: 'file', fileName: 'Survey.pdf', blobRef: 'f'.repeat(64) } as never;
    await openLost({ body });
    await settle();
    const asked: string[] = [];
    relay.rest = (path) => void asked.push(path);
    draw('early');
    await autosave();
    await reconnect();
    expect(asked.filter((path) => path.includes('/blobs/'))).toEqual([]);
    await putBack();
    expect(asked.filter((path) => path.includes('/blobs/'))).not.toEqual([]);
  });

  it('is the document again once its copy is put back, onto the version in the list', async () => {
    const id = await openLost();
    relay.docs.get(id)!.version = 7;
    act(() => useCollectionStore.setState({ assignments: { [id]: 'c1' } }));
    draw('early');
    await settle();
    const reasons: unknown[] = [];
    const stop = [useCollaborationStore, useConnectionStore, usePersistenceStore, useNotLiveStore].map((store) =>
      (store as typeof useConnectionStore).subscribe(() => reasons.push(activeDocReadOnlyReason())),
    );
    // It takes a while to send.
    relay.rest = (_, method) => (method === 'PUT' ? new Promise((done) => setTimeout(() => done(undefined), 1_000)) : undefined);
    await putBack();
    expect(button('Putting this copy back…')).toHaveProperty('disabled', true);
    expect(activeDocReadOnlyReason()).toBe('content-lost'); // nothing typed meanwhile can get lost
    await settle(1_500);
    stop.forEach((unsubscribe) => unsubscribe());

    expect(relay.saves).toMatchObject([{ id, onto: 7, body: { collectionId: 'c1', pages: { p1: { shapeOrder: ['theirs', 'early'] } } } }]);
    // From the press on, it could be edited only when it was live.
    expect(reasons.slice(0, reasons.indexOf(null))).not.toContain(null);
    expect(new Set(reasons.slice(reasons.indexOf(null)))).toEqual(new Set([null]));
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: null });
    expect(banner()).toBeNull();
    expect(notices()).toEqual([]);

    draw('later');
    await autosave();
    expect(inWorkspace(id)).toEqual(['early', 'later', 'theirs']);
    expect(relay.saves).toHaveLength(1);
    expect(keptApart()).toEqual([]);
  });

  it('asks first, naming both times, when the workspace says it was changed after this copy', async () => {
    const yesterday = Date.now() - DAY;
    const id = await openLost({ changedAt: yesterday });
    await settle();
    await putBack();
    expect(question()!.textContent).toContain(
      `This device’s copy is from ${formatMoment(lastWeek)}. The workspace says the document was changed later, on ${formatMoment(yesterday)}.`,
    );
    await answer('Cancel');
    expect(relay.saves).toEqual([]);
    expect(activeDocReadOnlyReason()).toBe('content-lost');

    await putBack();
    await answer('Put this copy back');
    expect(relay.saves).toMatchObject([{ id, onto: 1 }]);
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(inWorkspace(id)).toEqual(['theirs']);
  });

  // Every save stamps the time it's made. What was drawn here since makes this
  // copy no newer: it still lacks what others did.
  it('goes by when this copy last had everything, not by when it was last saved here', async () => {
    const id = await openLost({ changedAt: Date.now() - DAY });
    draw('early');
    await autosave();
    expect(loadDocumentFromStorage(id)!.modifiedAt).toBeGreaterThan(Date.now() - DAY);
    expect(banner()).toContain(formatMoment(lastWeek));
    await putBack();
    expect(question()!.textContent).toContain(`This device’s copy is from ${formatMoment(lastWeek)}.`);
    await answer('Cancel');
  });

  it('asks too when nothing says from when this copy is', async () => {
    const id = await openLost();
    await settle();
    localStorage.removeItem(`docushark-doc-${id}`); // another tab, making room
    act(() => useCollaborationStore.setState({ joinRefusal: 'refused' }));
    act(() => useCollaborationStore.setState({ joinRefusal: 'content-lost' }));
    expect(banner()).toContain('This device has a copy.');
    await putBack();
    expect(question()!.textContent).toContain('It isn’t known when this device’s copy is from.');
    await answer('Put this copy back');
    expect(inWorkspace(id)).toEqual(['theirs']);
  });

  it('keeps this copy apart when another device was faster by a moment, and opens the document as that left it', async () => {
    const id = await openLost();
    draw('mine');
    await settle();
    const { sessionEpoch } = collab();
    relay.rest = (_, method) => {
      if (method === 'PUT' && relay.saves.length === 0) someoneSaves(savedDocument(['theirs', 'newer'], [], id));
      return undefined;
    };
    await putBack();
    await settle();
    expect(relay.saves).toMatchObject([{ id, onto: 1 }]); // refused: it's version 2 by now
    expect(keptApart()).toEqual([['Plan (my changes)', 'mine', 'theirs']]);
    expect(notices()).toEqual([expect.stringContaining('“Plan (my changes)”')]);
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: null, sessionEpoch });
    expect(activeDocReadOnlyReason()).toBeNull();
    // What was drawn while it opened is made again in it, as ever.
    expect(inWorkspace(id)).toEqual(['mine', 'newer', 'theirs']);
  });

  // The version it goes onto is the one before the content was found missing.
  it('never replaces a copy that another device puts back while the workspace is asked', async () => {
    const id = await openLost();
    await settle();
    let asked = 0;
    relay.rest = () => {
      if ((asked += 1) === 2) someoneSaves(savedDocument(['newer'], [], id));
      return undefined;
    };
    await putBack();
    await settle();
    expect(relay.saves).toEqual([]);
    expect(inWorkspace(id)).toEqual(['newer']);
    expect(keptApart()).toEqual([['Plan (my changes)', 'theirs']]);
  });

  // The other device's save is news in itself, so the document may come back from there meanwhile.
  it.each([0, 1, 2, 3])('keeps one copy apart, not two, whichever answer takes its time (%s)', async (slow) => {
    const id = await openLost();
    draw('mine');
    await settle();
    let asked = 0;
    relay.rest = (path, method) => {
      if (method === 'PUT') someoneSaves(savedDocument(['theirs', 'newer'], [], id));
      const isSlow = relay.docs.get(id)!.body && path === `/api/docs/${id}` && method === 'GET' && (asked += 1) === slow + 1;
      return isSlow ? new Promise((done) => setTimeout(() => done(undefined), 3_000)) : undefined;
    };
    await putBack();
    await settle(8_000);
    expect(keptApart()).toEqual([['Plan (my changes)', 'mine', 'theirs']]);
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(collab().isAdopted).toBe(true);
  });

  // The relay tells everybody of a save, whoever sent it, and that can be quicker than its answer.
  it.each([
    ['as it was opened', [], false],
    ['drawn on while it opened', [], true],
    ['with writing', ['First'], false],
  ])('leaves no copy apart when the news of its own save comes first (%s)', async (_, text, isDrawnOn) => {
    await ensureProseSchema();
    const id = await openLost({ body: savedDocument(['theirs'], text) });
    if (isDrawnOn) draw('early');
    await settle();
    relay.savingTakes = 2_000;
    await putBack();
    if (text.length > 0) await answer('Put this copy back');
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull(); // live by the news alone
    await settle(3_000);
    expect(relay.saves).toHaveLength(1);
    expect(keptApart()).toEqual([]);
    expect(notices()).toEqual([]);
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: null });
    expect(inWorkspace(id)).toEqual([...(isDrawnOn ? ['early'] : []), 'theirs']);
  });

  it('is the document again without the news of that, too', async () => {
    const id = await openLost();
    await settle();
    relay.tells = false;
    await putBack();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(inWorkspace(id)).toEqual(['theirs']);
  });

  it('keeps what was done since the news, once the answer comes', async () => {
    const id = await openLost();
    await settle();
    relay.savingTakes = 5_000;
    await putBack();
    await settle();
    draw('later');
    await autosave();
    expect(Object.keys(loadDocumentFromStorage(id)!.pages['p1']!.shapes)).toEqual(['theirs', 'later']);
    await settle(5_000);
    expect(Object.keys(loadDocumentFromStorage(id)!.pages['p1']!.shapes)).toEqual(['theirs', 'later']);
  });

  it('goes on as it is when the answer that another device was faster comes after the news of it', async () => {
    const id = await openLost();
    draw('mine');
    await settle();
    relay.savingTakes = 2_000;
    relay.rest = (_, method) => {
      if (method === 'PUT') someoneSaves(savedDocument(['theirs', 'newer'], [], id));
      return undefined;
    };
    await putBack();
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('since');
    const { joins } = relay;
    const reasons: unknown[] = [];
    const stop = useNotLiveStore.subscribe(() => reasons.push(activeDocReadOnlyReason()));
    await settle(3_000);
    stop();
    expect(reasons).toEqual([]);
    expect(relay.joins).toBe(joins);
    expect(useDocumentRegistry.getState().getRecord(id)).toMatchObject({ syncState: 'synced' });
    expect(keptApart()).toEqual([['Plan (my changes)', 'mine', 'theirs']]);
    expect(notices()).toHaveLength(1);
    expect(inWorkspace(id)).toEqual(['mine', 'newer', 'since', 'theirs']);
  });

  it('goes live by itself when another device puts its copy back, and what was here is kept apart first', async () => {
    const id = await openLost();
    await settle();
    someoneSaves(savedDocument(['newer'], [], id));
    await settle();
    expect(keptApart()).toEqual([['Plan (my changes)', 'theirs']]);
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(banner()).toBeNull();
    expect(drawn()).toEqual(['newer']);
    expect(relay.saves).toEqual([]);
  });

  it('keeps nothing apart when that is the same as what was here', async () => {
    await ensureProseSchema();
    const id = await openLost({ body: savedDocument(['theirs'], ['First']) });
    await settle();
    someoneSaves(savedDocument(['theirs'], ['First'], id));
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(keptApart()).toEqual([]);
    expect(notices()).toEqual([]);
  });

  it('goes live too when it’s back by the time the button is pressed', async () => {
    const id = await openLost();
    await settle();
    relay.docs.get(id)!.body = savedDocument(['newer'], [], id); // without a word
    await putBack();
    expect(relay.saves).toEqual([]);
    expect(keptApart()).toEqual([['Plan (my changes)', 'theirs']]);
    expect(drawn()).toEqual(['newer']);
    expect(activeDocReadOnlyReason()).toBeNull();
  });

  it('can be edited, on this device alone, once the workspace doesn’t list it any more', async () => {
    const id = await openLost();
    await settle();
    relay.docs.delete(id);
    await putBack();
    expect(relay.saves).toEqual([]);
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(notices()).toEqual(['This document isn’t in the workspace any more. Your changes are kept on this device only.']);
  });

  it.each([
    [507, 'The workspace has no storage left for it.'],
    [413, 'It’s too large for the workspace.'],
    [403, 'You don’t have permission to change this document.'],
    [503, 'Check your connection and try again.'],
  ])('stays as it is when its copy can’t be put back (%s), says what to do, and can be tried again', async (status, says) => {
    const id = await openLost();
    await settle();
    relay.rest = (_, method) => (method === 'PUT' ? status : undefined);
    await putBack();
    expect(notices()).toEqual([`Couldn’t put this copy back. ${says}`]);
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    relay.rest = null;
    await putBack();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(inWorkspace(id)).toEqual(['theirs']);
  });

  it('sends nothing when it was closed before the question was answered', async () => {
    const id = await openLost({ changedAt: Date.now() });
    await settle();
    await putBack();
    act(() => usePersistenceStore.getState().newDocument());
    await answer('Put this copy back');
    expect(relay.saves).toEqual([]);
    expect(relay.docs.get(id)!.body).toBeNull();
  });

  it('is for its editors to settle: a viewer sees it as view only', async () => {
    await openLost({ permission: 'view' });
    await settle();
    expect(activeDocReadOnlyReason()).toBe('view-only');
    expect(banner()).toBeNull();
  });

  it('sends nothing after a sign-out and a sign-in either', async () => {
    const id = await openLost();
    draw('early');
    await settle();
    act(() => collab().signOut());
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    expect(banner()).toBeNull();
    await autosave();
    // Queued, as all work done signed out without the sync data. It waits as well (`queuedSaves.test.ts`).
    expect(getSyncStateManager().hasPendingChanges(id)).toBe(true);
    await signIn(id);
    await settle();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    await autosave();
    expect(relay.saves).toEqual([]);
  });

  it('leaves the word to the lost connection once that is given up', async () => {
    await openLost();
    await settle();
    act(() => useConnectionStore.getState().setReconnectPhase('offline'));
    expect(banner()).toBeNull();
    act(() => useConnectionStore.getState().setReconnectPhase('online'));
    expect(banner()).toContain('Put this copy back');
  });
});

// What comes with a join changes the views and the text at once, and drops the
// pages the workspace doesn't have.
describe('a copy that is kept apart', () => {
  /** What another device puts there: it never had the page, nor the words, that only this one has. */
  const another = (id: string) => ({ ...savedDocument(['newer'], ['Theirs'], id), modifiedAt: Date.now() });

  it.each([
    ['with the news of that', async (id: string) => someoneSaves(another(id)), []],
    ['by the next connection', async (id: string) => {
      relay.docs.get(id)!.body = another(id);
      await reconnect();
    }, []],
    ['after its place in the list had gone as well, and this one was drawn on until just now', async (id: string) => {
      relay.docs.delete(id);
      await reconnect();
      draw('mine');
      someoneSaves(another(id));
    }, ['mine']],
  ])('has all there was on this device, when the document comes back %s', async (_, comesBack, drawnSince) => {
    await ensureProseSchema();
    const body = savedDocument(['theirs'], ['Mine']);
    body.pages['p2'] = { id: 'p2', name: 'Only here', shapes: { alone: box('alone') }, shapeOrder: ['alone'], createdAt: 1, modifiedAt: 1 };
    const id = await openLost({ body: { ...body, pageOrder: ['p1', 'p2'] } });
    await settle();
    await comesBack(id);
    await settle(1_000);
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(collab().isAdopted).toBe(true);
    expect(Object.keys(usePageStore.getState().pages)).toEqual(['p1']);
    expect(writtenInWorkspace(id, 'w1')).toEqual(['Theirs']);

    expect(keptApart()).toEqual([['Plan (my changes)', ...drawnSince, 'theirs']]);
    const kept = loadDocumentFromStorage(Object.values(usePersistenceStore.getState().documents).find((listed) => !listed.isRelayDocument)!.id)!;
    expect(kept.pages['p2']).toMatchObject({ name: 'Only here', shapeOrder: ['alone'] });
    expect(kept.richTextPages!.pages['w1']!.content).toContain('Mine');
  });

  it('holds the document back for as long as there is no room for it', async () => {
    const id = await openLost();
    await settle();
    const { adoptDocument } = usePersistenceStore.getState();
    act(() => usePersistenceStore.setState({ adoptDocument: () => { throw new Error('full'); } }));
    const { joins } = relay;
    someoneSaves(another(id));
    await settle();
    await reconnect();
    expect(notices()).toEqual([expect.stringContaining('There’s no room on this device for your changes to “Plan”.')]);
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(drawn()).toEqual(['theirs']);
    expect(relay.joins).toBe(joins);

    act(() => usePersistenceStore.setState({ adoptDocument }));
    await reconnect();
    expect(keptApart()).toEqual([['Plan (my changes)', 'theirs']]);
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(drawn()).toEqual(['newer']);
  });
});

describe('how old the copy on this device is', () => {
  const stored = (id: string) => loadDocumentFromStorage(id)!;

  it('is when it was last saved while it had all that the workspace did', async () => {
    const id = await openSaved();
    await settle();
    draw('live');
    await autosave();
    const inStep = stored(id).modifiedAt;
    expect(inStep).toBeGreaterThan(lastWeek);
    expect(copyIsFrom(stored(id))).toBe(inStep);

    relay.letsIn = false;
    await reconnect();
    draw('alone');
    await autosave();
    draw('alone too');
    await autosave();
    act(() => void saveDocumentPdfSettings(id, {} as never));
    await act(async () => void (await usePersistenceStore.getState().setDocumentTags(id, ['field'])));
    expect(stored(id)).toMatchObject({ tags: ['field'], pdfSettings: {} });
    expect(stored(id).modifiedAt).toBeGreaterThan(inStep);
    expect(copyIsFrom(stored(id))).toBe(inStep);

    relay.letsIn = true;
    await reconnect();
    draw('live again');
    await autosave();
    expect(copyIsFrom(stored(id))).toBe(stored(id).modifiedAt);
  });

  it('isn’t known of a copy that an earlier version saved, so that is asked about', async () => {
    const id = await openLost();
    const { upToDateAt: _from, ...copy } = stored(id);
    saveDocumentToStorage({ ...copy, modifiedAt: Date.now() }); // offline, maybe
    await settle();
    expect(banner()).toContain('This device has a copy.');
    await putBack();
    expect(question()!.textContent).toContain('It isn’t known when this device’s copy is from.');
    await answer('Cancel');
    expect(relay.saves).toEqual([]);
  });

  it('is when it was put back, if nothing was heard of it since', async () => {
    const id = await openLost();
    await settle();
    // The save is taken, and the connection goes.
    relay.tells = false;
    relay.rest = (_, method) => void (method === 'PUT' && (relay.letsIn = false));
    await putBack();
    expect(relay.saves).toHaveLength(1);
    expect(copyIsFrom(stored(id))).toBeGreaterThan(lastWeek);
  });

  it('is of no concern to a personal document', async () => {
    draw('mine');
    act(() => usePersistenceStore.getState().saveDocumentAs('Mine'));
    draw('more');
    await autosave();
    expect(stored(usePersistenceStore.getState().currentDocumentId!)).not.toHaveProperty('upToDateAt');
  });
});

describe('a document whose content the workspace has lost, with nothing of it here', () => {
  it('says that there is no copy here, and offers nothing', async () => {
    await openLost();
    act(() => usePersistenceStore.setState({ relayDocContentPending: true })); // as after a start without its stored copy
    await settle();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(banner()).toBe(
      'The workspace has lost this document’s content. This device has no copy of it. If it was open on another device, open it there.',
    );
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('a document whose content the workspace has lost, and whose sync data this device has', () => {
  /** Two diagram pages, and a writing page. */
  function twoPages(second: string[]): DiagramDocument {
    const body = savedDocument(['theirs'], ['First', 'Second']);
    body.pages['p2'] = { id: 'p2', name: 'Page 2', shapes: Object.fromEntries(second.map((id) => [id, box(id)])), shapeOrder: second, createdAt: 1, modifiedAt: 1 };
    return { ...body, pageOrder: ['p1', 'p2'] };
  }

  it('shows that, which is the newest there is here, and puts it back page by page, its text once', async () => {
    await ensureProseSchema();
    const id = await openSaved({ body: { ...twoPages(['old']), modifiedAt: lastWeek } });
    await autosave();
    // Synced since the page was opened, which it isn't here.
    const shared = ydocOf(id);
    shared.getMap('shapes:p2').set('new', box('new'));
    shared.getMap('shapes:p2').set('old', { ...box('old'), x: 50 });
    shared.getArray('shapeOrder:p2').push(['new']);
    relay.docs.get(id)!.modifiedAt = Date.now();
    loadSyncData(id);
    await openAgain(id, () => lose(id));
    await settle();
    expect(collab().isAdopted).toBe(true);
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(banner()).toContain('This device has a copy from ');
    expect([keptApart(), notices()]).toEqual([[], []]); // the saved copy is only older
    expect(usePageStore.getState().pages['p2']!.shapeOrder).toEqual(['old']); // what the stores have of it
    await autosave();
    expect(relay.saves).toEqual([]);

    await putBack();
    const [sent] = relay.saves;
    expect(sent!.body.pages['p2']).toMatchObject({ shapeOrder: ['old', 'new'], shapes: { new: { id: 'new' }, old: { x: 50 } } });
    // The relay would make new text of it, beside the text that the sync brings.
    expect(sent!.body.richTextPages!.pages['w1']!.content).toBe('');
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(inWorkspace(id)).toEqual(['new', 'old', 'theirs']);
    expect(writtenInWorkspace(id, 'w1')).toEqual(['First', 'Second']);
    draw('later');
    await settle();
    expect(inWorkspace(id)).toEqual(['later', 'new', 'old', 'theirs']);
  });

  it('goes back from the sync data alone, when the saved copy has gone', async () => {
    const id = await openSaved();
    loadSyncData(id);
    lose(id);
    localStorage.removeItem(`docushark-doc-${id}`);
    act(() => usePersistenceStore.setState({ relayDocContentPending: true })); // as after a start without it
    await settle();
    expect(banner()).toContain('This device has a copy.');
    await putBack();
    await answer('Put this copy back');
    expect(notices()).toEqual([]);
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('later');
    await autosave();
    expect(inWorkspace(id)).toEqual(['later', 'theirs']);
    expect(Object.keys(loadDocumentFromStorage(id)!.pages['p1']!.shapes).sort()).toEqual(['later', 'theirs']);
  });

  it('sends the text with the copy when it’s only in the saved one, and asks before it does', async () => {
    const id = await openLost({ body: twoPages([]) });
    await settle();
    expect(collab().isAdopted).toBe(false);
    await putBack();
    // Another device can have the document open, with that text in its sync data.
    expect(question()!.textContent).toContain('its text can end up in it twice');
    expect(question()!.textContent).not.toContain('This device’s copy is from');
    await answer('Cancel');
    expect(relay.saves).toEqual([]);

    relay.docs.get(id)!.modifiedAt = Date.now() - DAY;
    await putBack();
    expect(question()!.textContent).toContain('This device’s copy is from');
    expect(question()!.textContent).toContain('its text can end up in it twice');
    await answer('Put this copy back');
    await settle();
    expect(writtenInWorkspace(id, 'w1')).toEqual(['First', 'Second']);
  });

  it('doesn’t ask about the text of a page made here offline, which goes in apart from the copy', async () => {
    const id = await openLost({ body: twoPages([]) });
    act(() => usePendingSyncPages.getState().markPending('w1', id));
    await settle();
    await putBack();
    expect(question()).toBeNull();
    expect(relay.saves[0]!.body.richTextPages!.pages['w1']!.content).toBe('');
  });

  it('is the saved copy, whole and from its time, when this device has no sync data', async () => {
    const references = { items: { r1: { id: 'r1', type: 'book', title: 'Tides' } }, itemOrder: ['r1'] };
    await openLost({ body: { ...savedDocument(), references } as unknown as DiagramDocument });
    await settle();
    expect(banner()).toContain(`This device has a copy from ${formatMoment(lastWeek)}.`);
    expect([keptApart(), notices()]).toEqual([[], []]);
  });

  it('has its text once when it’s open here while another device puts the same text back', async () => {
    await ensureProseSchema();
    const id = await openSaved({ body: savedDocument(['theirs'], ['First', 'Second']) });
    await settle();
    lose(id);
    await reconnect();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: 'content-lost' });
    someoneSaves(savedDocument(['theirs'], ['First', 'Second'], id));
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(writtenInWorkspace(id, 'w1')).toEqual(['First', 'Second']);
  });

  it('is read-only from the moment it’s known, when it was live here before, and keeps all that was done', async () => {
    const id = await openSaved({ body: { ...savedDocument(), modifiedAt: lastWeek } });
    await settle();
    act(() => useDocumentStore.getState().deleteShape('theirs'));
    draw('mine');
    await autosave();
    lose(id);
    await reconnect();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: 'content-lost' });
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(banner()).toContain(formatMoment(loadDocumentFromStorage(id)!.modifiedAt));
    await autosave();
    expect(relay.saves).toEqual([]);

    relay.docs.get(id)!.modifiedAt = loadDocumentFromStorage(id)!.modifiedAt;
    await putBack();
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('later');
    await autosave();
    expect(inWorkspace(id)).toEqual(['later', 'mine']);
    expect(relay.saves).toHaveLength(1);
  });

  it('merges with the copy of a device that was faster', async () => {
    const id = await openSaved();
    await settle();
    draw('mine');
    await settle();
    lose(id);
    await reconnect();
    someoneSaves(savedDocument(['theirs', 'newer'], [], id));
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(inWorkspace(id)).toEqual(['mine', 'newer', 'theirs']);
    expect(keptApart()).toEqual([]);
    expect(relay.saves).toEqual([]);
  });
});

/**
 * The workspace's copy is saved here as soon as a document opens; what syncs
 * comes a moment later, if the connection holds.
 */
describe('a document whose content the workspace has lost, and whose saved copy here has more than its sync data', () => {
  const shapesOf = (id: string) => Object.keys(loadDocumentFromStorage(id)!.pages['p1']!.shapes).sort();
  const textOf = (id: string) => loadDocumentFromStorage(id)!.richTextPages!.pages['w1']!.content;
  const colleagues = () => Object.values(usePersistenceStore.getState().documents).find(({ name }) => name === 'Plan (other version)');

  /**
   * Live here once. A colleague works on it while it's closed here. It's opened
   * for a moment, too short to sync, and then its content is lost. What had
   * synced here is returned.
   */
  async function openedForAMoment(theirs: DiagramDocument): Promise<Uint8Array> {
    const { id } = theirs;
    await ensureProseSchema();
    await openSaved({ body: { ...savedDocument(['theirs'], ['First'], id), modifiedAt: lastWeek } });
    await autosave();
    const synced = syncDataHere();
    await openSaved({ body: savedDocument() });
    await settle();
    Object.assign(relay.docs.get(id)!, { body: { ...theirs, modifiedAt: Date.now() - DAY }, live: null, version: 2, modifiedAt: Date.now() - DAY });
    await openFromList(id);
    expect(shapesOf(id)).toEqual(Object.keys(theirs.pages['p1']!.shapes).sort());
    await openSaved({ body: savedDocument() });
    await settle();
    lose(id);
    return synced;
  }

  it('keeps that copy apart before the older one is shown, and asks before that one goes back', async () => {
    const id = 'briefly';
    const synced = await openedForAMoment(savedDocument(['theirs', 'colleague'], ['First', 'Second'], id));
    await openFromList(id);
    expect(drawn()).toEqual(['colleague', 'theirs']);
    loadSyncData(id, synced);
    await settle();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(drawn()).toEqual(['theirs']); // as the document's sync data has it
    const other = colleagues()!;
    expect(shapesOf(other.id)).toEqual(['colleague', 'theirs']);
    expect(textOf(other.id)).toBe('<p>First</p><p>Second</p>');
    expect(loadDocumentFromStorage(other.id)).not.toHaveProperty('upToDateAt');
    expect(notices()).toEqual([
      'This device had two versions of “Plan”. One is open now. The other is in “Plan (other version)”, a local document.',
    ]);

    // The time it was saved is that of the other one.
    await autosave();
    expect(shapesOf(id)).toEqual(['theirs']);
    expect(banner()).toContain('This device has a copy.');
    await putBack();
    expect(question()!.textContent).toContain('It isn’t known when this device’s copy is from.');
    await answer('Put this copy back');
    expect(inWorkspace(id)).toEqual(['theirs']);
    expect(writtenInWorkspace(id, 'w1')).toEqual(['First']);
  });

  it.each([
    ['a shape less', savedDocument([], ['First'], 'less')],
    ['other text', savedDocument(['theirs'], ['First, corrected'], 'text')],
    ['another name for a page', { ...savedDocument(['theirs'], ['First'], 'page'), pages: { p1: { ...savedDocument().pages['p1']!, name: 'Moorings' } } }],
    ['a reference', { ...savedDocument(['theirs'], ['First'], 'reference'), references: { items: { r1: { id: 'r1', type: 'book', title: 'Tides' } }, itemOrder: ['r1'] } }],
    ['one more page', { ...savedDocument(['theirs'], ['First'], 'pages'), pages: { p1: savedDocument().pages['p1']!, p2: { ...savedDocument([]).pages['p1']!, id: 'p2' } }, pageOrder: ['p1', 'p2'] }],
  ])('keeps it for %s, too', async (_, theirs) => {
    const synced = await openedForAMoment(theirs as unknown as DiagramDocument);
    await openFromList(theirs.id);
    loadSyncData(theirs.id, synced);
    await settle();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    const kept = loadDocumentFromStorage(colleagues()!.id)!;
    expect(Object.values(kept.pages).map(({ name, shapeOrder }) => [name, shapeOrder])).toEqual(
      Object.values(theirs.pages).map(({ name, shapeOrder }) => [name, shapeOrder]),
    );
    expect(kept.richTextPages!.pages['w1']!.content).toBe(theirs.richTextPages!.pages['w1']!.content);
    expect(kept.references?.itemOrder ?? []).toEqual((theirs as unknown as DiagramDocument).references?.itemOrder ?? []);
  });

  it('keeps nothing when the two are the same, and its time stays known', async () => {
    const id = 'same';
    const synced = await openedForAMoment(savedDocument(['theirs'], ['First'], id));
    await openFromList(id);
    loadSyncData(id, synced);
    await settle();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: 'content-lost' });
    expect([keptApart(), notices()]).toEqual([[], []]);
    expect(banner()).toContain(formatMoment(Date.now() - DAY));
    await autosave();
    await putBack();
    expect(question()).toBeNull();
    expect(relay.saves).toHaveLength(1);
  });

  it('is known to be lost with no room to note that the two are the same', async () => {
    const id = 'same-full';
    const synced = await openedForAMoment(savedDocument(['theirs'], ['First'], id));
    await openFromList(id);
    fillStorage();
    loadSyncData(id, synced);
    await settle();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(notices()).toEqual([]);
    await putBack();
    expect(relay.saves).toHaveLength(1);
  });

  it('is kept, once, and the document held back, while there is no room to note that', async () => {
    const id = 'noted';
    const synced = await openedForAMoment(savedDocument(['theirs', 'colleague'], ['First'], id));
    await openFromList(id);
    const makeRoom = fillStorage((key) => key === `${STORAGE_KEYS.DOCUMENT_PREFIX}${id}`);
    loadSyncData(id, synced);
    await settle();
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    expect(drawn()).toEqual(['colleague', 'theirs']);
    makeRoom();
    await reconnect();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(banner()).toContain('This device has a copy.');
    expect(keptApart()).toEqual([['Plan (other version)', 'colleague', 'theirs']]);
  });

  it('isn’t taken for kept when the list of documents had no room for it, though the copy itself did', async () => {
    const id = 'listed';
    const synced = await openedForAMoment(savedDocument(['theirs', 'colleague'], ['First'], id));
    await openFromList(id);
    const makeRoom = fillStorage((key) => key === STORAGE_KEYS.DOCUMENT_INDEX);
    loadSyncData(id, synced);
    await settle();
    expect(drawn()).toEqual(['colleague', 'theirs']);
    expect(shapesOf(id)).toEqual(['colleague', 'theirs']);
    expect(Object.keys(localStorage).filter((key) => key.startsWith(`${STORAGE_KEYS.DOCUMENT_PREFIX}${id}-`))).toEqual([]);

    makeRoom();
    await reconnect();
    await autosave();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(shapesOf(id)).toEqual(['theirs']);
    expect(keptApart()).toEqual([['Plan (other version)', 'colleague', 'theirs']]);
    // Documents has it, and so does the next start.
    expect(useDocumentRegistry.getState().getRecord(colleagues()!.id)?.type).toBe('local');
    expect(localStorage.getItem(STORAGE_KEYS.DOCUMENT_INDEX)).toContain(colleagues()!.id);
  });

  it.each([
    ['a page', { ...savedDocument(['theirs'], ['First'], 'slow-page'), pages: { p1: savedDocument().pages['p1']!, p2: { ...savedDocument(['dock']).pages['p1']!, id: 'p2' } }, pageOrder: ['p1', 'p2'] }],
    ['a page’s name', { ...savedDocument(['theirs'], ['First'], 'slow-name'), pages: { p1: { ...savedDocument().pages['p1']!, name: 'Moorings' } } }],
  ])('loses nothing of it to a save while the workspace takes its time to answer: %s', async (_, theirs) => {
    const synced = await openedForAMoment(theirs as unknown as DiagramDocument);
    await openFromList(theirs.id);
    let answer = () => {};
    relay.rest = () => new Promise((done) => (answer = () => done(undefined)));
    loadSyncData(theirs.id, synced);
    draw('early');
    await autosave();
    relay.rest = null;
    answer();
    await settle();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(Object.values(loadDocumentFromStorage(colleagues()!.id)!.pages).map(({ name }) => name)).toEqual(Object.values(theirs.pages).map(({ name }) => name));
    expect(drawn()).toEqual(['early', 'theirs']);
  });

  it('claims nothing of when the older one is from after a start without a connection, which shows that one', async () => {
    const id = 'offline';
    const synced = await openedForAMoment(savedDocument(['theirs', 'colleague'], ['First'], id));
    relay.letsIn = false;
    act(() => usePersistenceStore.getState().loadRemoteDocument(loadDocumentFromStorage(id)!));
    loadSyncData(id, synced);
    await settle(20_000);
    expect(collab().isAdopted).toBe(true);
    draw('mine');
    await autosave();
    expect(shapesOf(id)).toEqual(['mine', 'theirs']);
    relay.letsIn = true;
    await reconnect();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(banner()).toContain('This device has a copy.');
    await putBack();
    expect(question()!.textContent).toContain('It isn’t known when this device’s copy is from.');
    await answer('Cancel');
  });

  it('waits for the sync data, when that takes longer to load than the workspace to answer', async () => {
    const id = 'slowly';
    const synced = await openedForAMoment(savedDocument(['theirs', 'colleague'], ['First'], id));
    await openFromList(id);
    act(() => useCollaborationStore.setState({ isIdbSynced: false }));
    await settle(5_000);
    expect(activeDocReadOnlyReason()).not.toBe('content-lost');
    loadSyncData(id, synced);
    act(() => useCollaborationStore.setState({ isIdbSynced: true }));
    await settle();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(shapesOf(colleagues()!.id)).toEqual(['colleague', 'theirs']);
  });

  it('keeps it once, however often the document is opened', async () => {
    const id = 'often';
    const synced = await openedForAMoment(savedDocument(['theirs', 'colleague'], ['First'], id));
    for (let i = 0; i < 3; i += 1) {
      await openFromList(id);
      loadSyncData(id, synced);
      await autosave();
      expect(activeDocReadOnlyReason()).toBe('content-lost');
      expect(keptApart()).toEqual([['Plan (other version)', 'colleague', 'theirs']]);
      await openSaved({ body: savedDocument() });
      await settle();
    }
  });

  it('keeps it once, too, when the app starts again, and pages that aren’t open stay as they were saved', async () => {
    const id = 'pages';
    const second = { ...savedDocument(['old']).pages['p1']!, id: 'p2', name: 'Page 2' };
    const synced = await openedForAMoment({
      ...savedDocument(['theirs', 'colleague'], ['First'], id), pages: { ...savedDocument(['theirs', 'colleague']).pages, p2: second }, pageOrder: ['p1', 'p2'],
    });
    const before = new YDoc();
    applyUpdate(before, synced);
    before.getMap('canvasPages').set('p2', { id: 'p2', name: 'Page 2', createdAt: 1, modifiedAt: 1 });
    before.getArray('canvasPageOrder').push(['p2']);
    for (let i = 0; i < 2; i += 1) {
      useRelayDocumentStore.setState({ documentCache: {} });
      useDocumentRegistry.setState(({ entries }) => ({ entries: Object.fromEntries(Object.entries(entries).map(([key, { record }]) => [key, { record, isLoading: false }])) }));
      await openFromList(id);
      loadSyncData(id, encodeStateAsUpdate(before));
      await autosave();
      expect(activeDocReadOnlyReason()).toBe('content-lost');
      expect(Object.keys(loadDocumentFromStorage(id)!.pages['p2']!.shapes)).toEqual(['old']);
      expect(keptApart()).toEqual([['Plan (other version)', 'colleague', 'theirs']]);
      await openSaved({ body: savedDocument() });
      await settle();
    }
  });

  it('keeps what was drawn and saved here before the document had opened, the last time', async () => {
    const id = 'drawn';
    const synced = await openedForAMoment(savedDocument(['theirs'], ['First'], id));
    relay.docs.get(id)!.body = savedDocument(['theirs'], ['First'], id);
    await openFromList(id);
    loadSyncData(id, synced);
    await autosave();
    expect(loadDocumentFromStorage(id)).toHaveProperty('isInSyncData', true);
    await openSaved({ body: savedDocument() });
    // Opened with a slow start of its sync data, on a relay that doesn't answer.
    Object.assign(relay, { letsIn: false, rest: () => 503 });
    act(() => usePersistenceStore.getState().loadRemoteDocument(loadDocumentFromStorage(id)!));
    draw('early');
    await autosave();
    expect(shapesOf(id)).toEqual(['early', 'theirs']);
    Object.assign(relay, { letsIn: true, rest: null });
    await openSaved({ body: savedDocument() });
    await settle();
    lose(id);
    act(() => usePersistenceStore.getState().loadRemoteDocument(loadDocumentFromStorage(id)!));
    loadSyncData(id, synced);
    await settle();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(keptApart()).toEqual([['Plan (other version)', 'early', 'theirs']]);
  });

  it('shows that copy, and saves nothing over it, for as long as there is no room for another', async () => {
    const id = 'full';
    const synced = await openedForAMoment(savedDocument(['theirs', 'colleague'], ['First'], id));
    await openFromList(id);
    const makeRoom = fillStorage();
    loadSyncData(id, synced);
    await autosave();
    expect(activeDocReadOnlyReason()).not.toBeNull();
    expect(drawn()).toEqual(['colleague', 'theirs']);
    expect(shapesOf(id)).toEqual(['colleague', 'theirs']);
    expect(notices()).toEqual([expect.stringContaining('There’s no room on this device')]);
    makeRoom();
    await reconnect();
    expect(activeDocReadOnlyReason()).toBe('content-lost');
    expect(keptApart()).toEqual([['Plan (other version)', 'colleague', 'theirs']]);
  });

  it('keeps it, too, when the workspace doesn’t list the document any more', async () => {
    const id = 'unlisted';
    const synced = await openedForAMoment(savedDocument(['theirs', 'colleague'], ['First'], id));
    await openFromList(id);
    loadSyncData(id, synced);
    relay.docs.delete(id);
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('mine');
    await autosave();
    expect(shapesOf(id)).toEqual(['mine', 'theirs']);
    expect(keptApart()).toEqual([['Plan (other version)', 'colleague', 'theirs']]);
  });
});

describe('a document whose content the workspace has lost, with this browser’s storage full', () => {
  it.each([['live here before', true], ['never live here', false]])('is the document again once its copy is put back (%s)', async (_, wasLive) => {
    const id = await openSaved({ body: { ...savedDocument(), modifiedAt: lastWeek } });
    if (wasLive) await settle();
    lose(id);
    if (wasLive) await reconnect();
    await settle();
    fillStorage();
    await putBack();
    if (question()) await answer('Put this copy back');
    await settle();
    expect(relay.saves).toHaveLength(1);
    expect(notices()).toEqual([]);
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('later');
    await settle();
    expect(inWorkspace(id)).toEqual(['later', 'theirs']);
  });

  it('is the document again when another device puts its copy back', async () => {
    const id = await openSaved();
    await settle();
    lose(id);
    await reconnect();
    fillStorage();
    someoneSaves(savedDocument(['theirs', 'newer'], [], id));
    await settle();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(drawn()).toEqual(['newer', 'theirs']);
  });
});
