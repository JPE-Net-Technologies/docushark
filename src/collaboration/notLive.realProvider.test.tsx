/**
 * A workspace document that can't go live on this device takes no edits, from
 * the socket to the read-only gate: the real provider, hook, stores and Y.Docs.
 * Only the relay is a stand-in, and it speaks the real protocol. One whose
 * content the workspace has lost has its tests in `LostContentBanner.test.tsx`.
 *
 * Every such edit used to stay outside the document. It was on screen, and
 * gone with the next copy from the workspace.
 */
import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyUpdate, encodeStateAsUpdate } from 'yjs';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { useConnectionStore } from '../store/connectionStore';
import { activeDocReadOnlyReason, useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useNotificationStore } from '../store/notificationStore';
import { usePageStore } from '../store/pageStore';
import { loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useRelayDocumentStore } from '../store/relayDocumentStore';
import {
  autosave, closeApp, draw, drawn, fillStorage, inWorkspace, loadSyncData, lose, notices, openSaved, reconnect, relay, savedDocument,
  settle, signIn, someoneSaves, startApp, syncDataHere,
} from '../test/workspaceRelay';
import { useCollaborationStore } from './collaborationStore';
import { ensureCollabSessionForDoc } from './ensureCollabSession';
import { getSyncStateManager } from './SyncStateManager';

beforeEach(() => startApp());
afterEach(() => closeApp());

const collab = () => useCollaborationStore.getState();
const ydoc = () => collab().getYjsDocument()!.getDoc();
/** What the registry shows of a document's sync. */
const mark = (id: string) => (useDocumentRegistry.getState().getRecord(id) as { syncState?: string } | undefined)?.syncState;
/** The shapes on the first page of the copy stored here. */
const storedHere = (id: string) => Object.keys(loadDocumentFromStorage(id)!.pages['p1']!.shapes).sort();
/** Every personal copy on this device, by its name, with its shapes. */
const personalCopies = () =>
  Object.values(usePersistenceStore.getState().documents)
    .filter((listed) => !listed.isRelayDocument)
    .map(({ id, name }) => [name, ...storedHere(id)]);

/** Make a document in the workspace, as New does. Its session has only just started. */
async function newWorkspaceDocument(): Promise<string> {
  let made!: Awaited<ReturnType<ReturnType<typeof usePersistenceStore.getState>['newWorkspaceDocument']>>;
  await act(async () => void (made = await usePersistenceStore.getState().newWorkspaceDocument()));
  if (!made.ok) throw new Error(made.error);
  relay.saves = []; // it's in the workspace
  return made.docId;
}

const refusals = [
  ['whose connection is refused', { letsIn: false }],
  ['whose join is refused', { knows: false }],
] as const;

describe('a workspace document made with New', () => {
  // Nobody else has it, so there's nothing that this could lose or replace.
  it.each(refusals)('and %s is worked on all the same, and has all of it once it goes live', async (_, refusal) => {
    Object.assign(relay, refusal);
    const id = await newWorkspaceDocument();
    draw('early');
    await settle();
    await reconnect(); // refused once more
    draw('later');
    expect([activeDocReadOnlyReason(), inWorkspace(id)]).toEqual([null, []]);

    Object.assign(relay, { letsIn: true, knows: true });
    await reconnect();
    expect([activeDocReadOnlyReason(), drawn(), inWorkspace(id)]).toEqual([null, ['early', 'later'], ['early', 'later']]);
  });
});

describe('a workspace document opened for the first time', () => {
  const content = ['theirs'];
  it.each(refusals)('and %s takes no edits until it goes live, and keeps what was drawn before', async (_, refusal) => {
    Object.assign(relay, refusal);
    const id = await openSaved();
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('early');

    await settle();
    expect(collab().isAdopted).toBe(false);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    await reconnect(); // refused once more
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    expect(drawn()).toEqual([...content, 'early'].sort());

    Object.assign(relay, { letsIn: true, knows: true });
    await reconnect();
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('later');
    await settle();
    expect(drawn()).toEqual([...content, 'early', 'later'].sort());
    expect(inWorkspace(id)).toEqual([...content, 'early', 'later'].sort());
  });
});

describe.each([
  ['made with New', newWorkspaceDocument, []],
  ['opened for the first time', () => openSaved(), ['theirs']],
])('a workspace document %s', (_, open, content) => {
  it('that goes live at once is editable all along', async () => {
    const given: unknown[] = [];
    const stop = [useDocumentRegistry, useCollaborationStore, useConnectionStore].map((store) =>
      (store as typeof useConnectionStore).subscribe(() => given.push(activeDocReadOnlyReason())),
    );
    const id = await open();
    draw('early');
    await settle();
    stop.forEach((unsubscribe) => unsubscribe());
    expect(collab().isAdopted).toBe(true);
    expect(given.length).toBeGreaterThan(0);
    expect(given.filter((reason) => reason !== null)).toEqual([]);
    expect(inWorkspace(id)).toEqual([...content, 'early'].sort());
  });
});

describe('a workspace document whose join is refused, as one the relay does not know', () => {
  it('opens by itself when that was a passing thing, and its next save is not sent whole', async () => {
    relay.knows = false;
    const id = await openSaved();
    draw('early');
    // The relay has loaded it by the time the workspace is asked for it.
    let marked: string | undefined;
    relay.rest = (path) => {
      if (path === `/api/docs/${id}`) [marked, relay.knows] = [mark(id), true];
      return undefined;
    };
    await settle();
    expect(marked).toBe('error');
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: null });
    expect(mark(id)).toBe('synced');
    expect(inWorkspace(id)).toEqual(['early', 'theirs']);
    await autosave();
    await reconnect();
    expect(relay.saves).toEqual([]); // the workspace had it all along
  });

  it('is asked for once more at each connection, not again and again', async () => {
    relay.knows = false;
    await openSaved();
    for (let wait = 0; wait < 5; wait += 1) await settle();
    expect(relay.joins).toBe(2);
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
    await reconnect();
    await settle();
    expect(relay.joins).toBe(4);
  });

  it.each([
    ['of the same document', async () => reconnect()],
    ['of another', async () => void (await openSaved())],
  ])('is asked for once more also when that helped before, %s', async (_, refusedLater) => {
    const id = await openSaved();
    const passing = () => {
      relay.knows = false;
      relay.rest = (path, method) => {
        if (path.startsWith('/api/docs/') && method === 'GET' && relay.joins > 0) relay.knows = true;
        return undefined;
      };
      relay.joins = 0;
    };
    passing();
    await settle();
    expect([relay.joins, collab().isAdopted, collab().joinRefusal]).toEqual([2, true, null]);
    passing();
    await refusedLater();
    await settle();
    expect([relay.joins, collab().isAdopted, collab().joinRefusal]).toEqual([2, true, null]);
    expect(inWorkspace(id)).toEqual(['theirs']);
  });

  it('is asked for once more though the document open before it just was', async () => {
    relay.knows = false;
    await openSaved();
    while (relay.joins < 2) await act(async () => void (await vi.advanceTimersToNextTimerAsync()));
    await openSaved(); // before the second refusal of that one is here
    await settle();
    expect(relay.joins).toBe(4);
  });

  it('is asked about again at the next connection when the workspace could not say', async () => {
    relay.knows = false;
    const id = await openSaved();
    let asked = 0;
    relay.rest = (path) => {
      if (path !== `/api/docs/${id}`) return undefined;
      asked += 1;
      return 503;
    };
    await settle();
    await reconnect();
    expect(asked).toBe(2);
    expect(relay.joins).toBe(2); // no more than the connections
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');

    // The relay takes a moment to know it, also on the connection on which the workspace can say.
    relay.rest = (path) => {
      if (path === `/api/docs/${id}`) relay.knows = true;
      return undefined;
    };
    await reconnect();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(collab().isAdopted).toBe(true);
  });

  it('sends nothing over what the workspace has, not even what was drawn before the refusal', async () => {
    relay.knows = false;
    const id = await openSaved();
    draw('early');
    await autosave();
    await reconnect();
    await autosave();
    expect(relay.saves).toEqual([]);
    expect(getSyncStateManager().hasPendingChanges(id)).toBe(false);
    relay.knows = true;
    await reconnect();
    expect(inWorkspace(id)).toEqual(['early', 'theirs']);
  });

  it("is left as it is by a relay that isn't its own, which can't have it", async () => {
    const id = await openSaved();
    lose(id);
    const { record } = useDocumentRegistry.getState().entries[id]!;
    act(() => useDocumentRegistry.setState({ entries: { [id]: { record: { ...record, relayId: 'other.example' } as never, isLoading: false } } }));
    await settle();
    expect(collab().joinRefusal).toBe('refused');
    expect(activeDocReadOnlyReason()).toBe('not-here-yet');
  });

  /** Hold back the first answer to whether the workspace has it, until this is called. */
  function holdBackTheAnswer(id: string): (status?: number) => void {
    let give: ((status?: number) => void) | undefined;
    relay.rest = (path) => (path === `/api/docs/${id}` && !give ? new Promise((done) => (give = done)) : undefined);
    return (status) => give!(status);
  }

  it("doesn't come back over a document made meanwhile, and refused as well", async () => {
    relay.knows = false;
    const answer = holdBackTheAnswer(await openSaved());
    await settle();
    const other = await newWorkspaceDocument();
    await settle();
    const { joins } = relay;
    expect(collab().joinRefusal).toBe('refused');
    answer(404);
    await settle();
    expect(collab()).toMatchObject({ joinRefusal: 'refused', config: { documentId: other } });
    expect(relay.joins).toBe(joins);
  });

  it.each([404, undefined])("stays live once it is, whatever the answer about it was before that (%s)", async (late) => {
    relay.knows = false;
    const id = await openSaved();
    const answer = holdBackTheAnswer(id);
    await settle();
    relay.knows = true;
    await reconnect();
    const { joins } = relay;
    answer(late);
    await settle();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: null });
    expect(relay.joins).toBe(joins);
    draw('later');
    await autosave();
    expect(inWorkspace(id)).toEqual(['later', 'theirs']);
    expect(relay.saves).toEqual([]);
  });

  it('goes on as it was if it had been live, its edits kept for when the relay takes it again', async () => {
    const id = await openSaved();
    await settle();
    const { sessionEpoch } = collab();
    relay.knows = false;
    await reconnect();
    expect(collab()).toMatchObject({ joinRefusal: 'refused', isAdopted: true, sessionEpoch });
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('meanwhile');
    await autosave();
    await reconnect();
    expect(relay.saves).toEqual([]);
    relay.knows = true;
    await reconnect();
    expect(inWorkspace(id)).toEqual(['meanwhile', 'theirs']);
    expect(relay.saves).toEqual([]);
  });

  it('keeps such work through a sign-out too, for the next sign-in', async () => {
    const id = await openSaved();
    await settle();
    relay.knows = false;
    await reconnect();
    act(() => collab().signOut());
    expect(activeDocReadOnlyReason()).toBeNull();
    draw('signed out');
    await autosave();
    expect(getSyncStateManager().hasPendingChanges(id)).toBe(false);

    relay.knows = true;
    const syncData = encodeStateAsUpdate(ydoc());
    await signIn(id);
    act(() => applyUpdate(ydoc(), syncData)); // which this device keeps
    await settle();
    expect(inWorkspace(id)).toEqual(['signed out', 'theirs']);
    expect(relay.saves).toEqual([]);
  });
});

// Its place in the list is gone too, or it never had one. Saved there, it would
// be a new document, this person's own, whoever's it was.
describe('a workspace document the workspace has nothing of', () => {
  async function openGone(): Promise<string> {
    const id = await openSaved();
    relay.docs.delete(id);
    await settle();
    return id;
  }
  const NOTICE = 'This document isn’t in the workspace any more. Your changes are kept on this device only.';

  it('can be edited, on this device alone, and says so once', async () => {
    const id = await openGone();
    expect(collab().joinRefusal).toBe('unlisted');
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(notices()).toEqual([NOTICE]);
    expect(useNotificationStore.getState().notifications[0]).toMatchObject({ category: 'permanent' }); // not "may be temporary"
    draw('mine');
    await autosave();
    await reconnect(); // its content is still nowhere
    act(() => usePageStore.getState().renamePage('p1', 'Moorings'));
    await autosave();
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(notices()).toEqual([NOTICE]);
    expect(relay.saves).toEqual([]);
    expect(getSyncStateManager().hasPendingChanges(id)).toBe(false);
    expect(loadDocumentFromStorage(id)!.pages['p1']).toMatchObject({ name: 'Moorings', shapeOrder: ['theirs', 'mine'] });
  });

  it('stays open and editable through the check of the offline copies, and through a lost connection', async () => {
    const id = await openGone();
    draw('mine');
    vi.spyOn(RelayDocumentCache, 'getCachedIds').mockReturnValue([id]); // there's no IndexedDB here for one
    await act(async () => {
      await useRelayDocumentStore.getState().fetchDocumentList();
      await useRelayDocumentStore.getState().refreshStaleCachedDocuments();
    });
    await settle();
    relay.letsIn = false;
    await reconnect();
    expect(usePersistenceStore.getState().currentDocumentId).toBe(id);
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(drawn()).toEqual(['mine', 'theirs']);
  });

  it('goes live when it comes back, and what was done here is kept apart first', async () => {
    const id = await openGone();
    draw('mine');
    // Not saved by itself yet when somebody else's device puts its copy there.
    someoneSaves(savedDocument(['theirs', 'newer'], [], id));
    await settle();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: null });
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(personalCopies()).toEqual([['Plan (my changes)', 'mine', 'theirs']]);
    expect(drawn()).toEqual(['mine', 'newer', 'theirs']); // and made again there, as what's drawn while a document opens is
    await autosave();
    expect(inWorkspace(id)).toEqual(['mine', 'newer', 'theirs']);
    expect(relay.saves).toEqual([]);
  });

  it('is held back while there is no room for what was done here, saved or not, and that is kept apart once there is', async () => {
    const id = await openGone();
    const makeRoom = fillStorage();
    draw('mine');
    act(() => usePageStore.getState().renamePage('p1', 'Moorings'));
    await autosave();
    expect(storedHere(id)).toEqual(['theirs']); // the save found no room either
    someoneSaves(savedDocument(['theirs', 'newer'], [], id));
    await settle();
    expect(collab().joinRefusal).toBe('unlisted');
    expect(drawn()).toEqual(['mine', 'theirs']);
    expect(notices()).toContainEqual(expect.stringContaining('There’s no room on this device for your changes to “Plan”.'));

    makeRoom();
    await reconnect();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: null });
    expect(personalCopies()).toEqual([['Plan (my changes)', 'mine', 'theirs']]);
    const [copy] = Object.values(usePersistenceStore.getState().documents).filter(({ isRelayDocument }) => !isRelayDocument);
    expect(loadDocumentFromStorage(copy!.id)!.pages['p1']!.name).toBe('Moorings');
  });

  it('is held back, too, while its stored copy has gone and there is no room for one', async () => {
    const id = await openGone();
    draw('mine');
    await autosave();
    localStorage.removeItem(`docushark-doc-${id}`); // another tab, making room
    const makeRoom = fillStorage(); // with something else, by now
    expect(usePersistenceStore.getState().isDirty).toBe(false);
    someoneSaves(savedDocument(['theirs', 'newer'], [], id));
    await settle();
    expect(collab().joinRefusal).toBe('unlisted');
    expect(drawn()).toEqual(['mine', 'theirs']);

    makeRoom();
    await reconnect();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: null });
    expect(personalCopies()).toEqual([['Plan (my changes)', 'mine', 'theirs']]);
  });

  it('merges when it comes back if it had been live here: its sync data has all that was done', async () => {
    const id = await openSaved();
    await settle();
    relay.docs.delete(id);
    await reconnect();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: 'unlisted' });
    act(() => useDocumentStore.getState().deleteShape('theirs'));
    draw('mine');
    await autosave();
    someoneSaves(savedDocument(['newer'], [], id));
    await settle();
    expect(personalCopies()).toEqual([]);
    expect(inWorkspace(id)).toEqual(['mine', 'newer']);
    expect(relay.saves).toEqual([]);
  });
});

describe('a refusal that passes', () => {
  it.each([['live here before', true], ['never live here', false]])('ends with this browser’s storage full, too (%s)', async (_, wasLive) => {
    const id = await openSaved();
    if (wasLive) await settle();
    relay.knows = false;
    if (wasLive) await reconnect();
    else await settle();
    expect(collab().joinRefusal).toBe('refused');
    fillStorage();
    relay.knows = true;
    await reconnect();
    expect(collab()).toMatchObject({ isAdopted: true, joinRefusal: null });
    expect(activeDocReadOnlyReason()).toBeNull();
    expect(mark(id)).toBe('synced');
    draw('mine');
    await settle();
    expect(inWorkspace(id)).toEqual(['mine', 'theirs']);
  });

  it('is over with its session: opened again without a connection, the document can be edited, as its sync data is here', async () => {
    const id = await openSaved();
    await settle();
    Object.assign(relay, { knows: false, rest: () => 503 }); // a relay that has only just started
    await reconnect();
    expect(collab().joinRefusal).toBe('refused');
    Object.assign(relay, { knows: true, letsIn: false });
    await reconnect();
    const synced = syncDataHere();
    act(() => usePersistenceStore.getState().newDocument());
    await settle();
    await act(async () => {
      usePersistenceStore.getState().loadRemoteDocument(loadDocumentFromStorage(id)!);
      await ensureCollabSessionForDoc(id);
    });
    loadSyncData(id, synced);
    await settle(20_000);
    expect(collab().isAdopted).toBe(true);
    expect(activeDocReadOnlyReason()).toBeNull();
  });
});
