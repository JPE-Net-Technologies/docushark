/**
 * Making a workspace document, moving one there and importing into a new one
 * all take the workspace a moment, and somebody can open another document
 * meanwhile. That one keeps its content, here and in the workspace, and stays
 * the live one.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDocumentTransfers } from '../services/documentTransfers';
import { importAsNewDocument } from '../services/mirrorPageService';
import { openDocumentById } from '../services/openDocument';
import { keepQueuedWorkApart } from '../services/queuedSaves';
import { RelayDocumentCache } from '../storage/RelayDocumentCache';
import { useConnectionStore } from '../store/connectionStore';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { getLastOpenedDocId, loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { handleReplayFailure, saveStamp, useRelayDocumentStore } from '../store/relayDocumentStore';
import { useTransferStore } from '../store/transferStore';
import {
  autosave, closeApp, draw, drawn, fillStorage, inWorkspace, openFromList, reconnect, relay, savedDocument, settle, startApp,
  writtenInWorkspace,
} from '../test/workspaceRelay';
import { useDocumentBrowserModel } from '../ui/settings/useDocumentBrowserModel';
import { getSyncStateManager } from './SyncStateManager';
import { isCollabContentDoc, useCollaborationStore } from './collaborationStore';
import { ensureProseSchema } from './proseSchema';

const store = () => usePersistenceStore.getState();
const listedAs = (id: string) => useDocumentRegistry.getState().getRecord(id)?.type;
const shapesOf = (id: string) => Object.values(loadDocumentFromStorage(id)!.pages).flatMap((page) => page.shapeOrder);

/** Somebody's document in the workspace. */
function shared(): string {
  const body = savedDocument(['theirs'], ['First', 'Second']);
  relay.docs.set(body.id, { live: null, body, permission: 'edit', version: 1, modifiedAt: body.modifiedAt });
  return body.id;
}

/** The workspace holds its answer to the first request like this one, until it's let go. */
function hold(isIt: (path: string, method: string) => boolean): (answer?: number) => Promise<void> {
  let letGo: (answer?: number) => void = () => {};
  const held = new Promise<number | undefined>((resolve) => (letGo = resolve));
  let isHeld = false;
  relay.rest = (path, method) => {
    if (isHeld || !isIt(path, method)) return undefined;
    isHeld = true;
    return held;
  };
  return async (answer) => {
    letGo(answer);
    await settle();
  };
}

async function makeNew() {
  const made = store().newWorkspaceDocument();
  await settle(1000);
  return made;
}

const saving = (_: string, method: string) => method === 'PUT';
const listing = (path: string, method: string) => method === 'GET' && path === '/api/docs' && relay.saves.length > 0;

/** It's the open document, whole, live and the workspace's, and takes what's drawn on it. */
async function expectUntouched(id: string): Promise<void> {
  await autosave();
  expect(store().currentDocumentId).toBe(id);
  expect(drawn()).toEqual(['theirs']);
  expect(store().currentDocumentName).toBe('Plan');
  expect(inWorkspace(id)).toEqual(['theirs']);
  expect(writtenInWorkspace(id, 'w1')).toEqual(['First', 'Second']);
  expect(useCollaborationStore.getState().config?.documentId).toBe(id);
  draw('mine');
  await autosave();
  expect(inWorkspace(id)).toEqual(['mine', 'theirs']);
  expect(store().documents[id]?.isRelayDocument).toBe(true);
  expect(listedAs(id)).toBe('remote');
  expect(useDocumentRegistry.getState().activeDocumentId).toBe(id);
  expect(relay.saves.filter((save) => save.id === id)).toEqual([]);
}

beforeEach(async () => {
  await ensureProseSchema();
  await startApp();
});
afterEach(closeApp);

describe('a document opened while New is under way', () => {
  it.each([
    ['the workspace is taking the new one', saving],
    ['its list is read again', listing],
  ])('stays as it is: %s', async (_, isIt) => {
    const id = shared();
    const letGo = hold(isIt);
    const made = store().newWorkspaceDocument();
    await settle();
    await openFromList(id);
    await settle();
    await letGo();
    const result = await made;
    expect(result.ok).toBe(true);
    await expectUntouched(id);
    // The new one is there too, to be opened from the list.
    await openFromList((result as { docId: string }).docId);
    await settle();
    draw('later');
    await autosave();
    expect(inWorkspace((result as { docId: string }).docId)).toEqual(['later']);
    expect(inWorkspace(id)).toEqual(['mine', 'theirs']);
  });

  it('stays as it is when it’s a personal one', async () => {
    act(() => store().newDocument('Mine'));
    draw('own');
    await autosave();
    const id = store().currentDocumentId!;
    const letGo = hold(saving);
    const made = store().newWorkspaceDocument();
    await settle();
    act(() => void store().loadDocument(id));
    await letGo();
    await made;
    draw('later');
    await autosave();
    expect(store().currentDocumentId).toBe(id);
    expect(drawn()).toEqual(['later', 'own']);
    expect(Object.values(loadDocumentFromStorage(id)!.pages)[0]!.shapeOrder).toEqual(['own', 'later']);
    expect(useCollaborationStore.getState().isActive).toBe(false);
  });

  it('stays as it is when the workspace refuses the new one, which is a local document then', async () => {
    const id = shared();
    const letGo = hold(saving);
    const made = store().newWorkspaceDocument();
    const newId = store().currentDocumentId!;
    await settle();
    await openFromList(id);
    await settle();
    await letGo(500);
    expect(await made).toMatchObject({ ok: false });
    const kept = Object.values(store().documents).filter((document) => document.id !== id);
    expect(kept).toMatchObject([{ name: 'Untitled Document', isRelayDocument: false }]);
    expect(loadDocumentFromStorage(kept[0]!.id)).toMatchObject({ id: kept[0]!.id, isRelayDocument: false });
    expect(listedAs(kept[0]!.id)).toBe('local');
    expect([listedAs(newId), loadDocumentFromStorage(newId)]).toEqual([undefined, null]);
    await expectUntouched(id);
  });
});

it('a new document is live in the workspace that took it, also when its list can’t be read', async () => {
  relay.rest = (path, method) => (listing(path, method) ? 503 : undefined);
  const result = await makeNew();
  expect(result).toMatchObject({ ok: true });
  const id = store().currentDocumentId!;
  expect(listedAs(id)).toBe('remote');
  expect(useDocumentRegistry.getState().activeDocumentId).toBe(id);
  draw('mine');
  await autosave();
  expect(inWorkspace(id)).toEqual(['mine']);
});

/**
 * New closes the connection, so what's written in the document before the workspace
 * has answered goes to the save queue, and out with the next connection.
 */
describe('a new document that was written in before the workspace refused it', () => {
  beforeEach(() => {
    // As App wires it.
    getSyncStateManager({ autoProcessOnReconnect: true }).setProvider({
      saveDocument: async (doc, expectedVersion) => {
        const sentAt = saveStamp();
        try {
          if (await keepQueuedWorkApart(doc)) return undefined;
          return await useRelayDocumentStore.getState().saveToHost(doc, expectedVersion);
        } catch (error) {
          await handleReplayFailure(doc.id, error, sentAt);
          throw error;
        }
      },
      deleteDocument: (id) => useRelayDocumentStore.getState().deleteFromHost(id),
      isReady: () => useConnectionStore.getState().status === 'authenticated' && useRelayDocumentStore.getState().authenticated,
      isLive: isCollabContentDoc,
    });
  });

  /**
   * New, and a shape drawn while the workspace holds its answer, a refusal. Or it
   * takes the document, and the answer is what gets lost. Later saves get `others`.
   */
  const makeAndDraw = async ({ isTaken = false, others = () => undefined as Promise<number | undefined> | number | undefined } = {}) => {
    let refuse: () => void = () => {};
    const first = new Promise<number>((resolve) => (refuse = () => resolve(503)));
    let saves = 0;
    relay.rest = (path, method) => {
      if (method !== 'PUT') return undefined;
      saves += 1;
      if (saves > 1) return others();
      if (isTaken) {
        const body = loadDocumentFromStorage(path.split('/').pop()!)!;
        relay.docs.set(body.id, { live: null, body, permission: 'owner', version: 1, modifiedAt: body.modifiedAt });
      }
      return first;
    };
    const made = store().newWorkspaceDocument();
    const newId = store().currentDocumentId!;
    await settle(50);
    draw('first');
    return {
      newId,
      refuse: async () => {
        refuse();
        await settle();
        return made;
      },
    };
  };
  /** Which document here has it: not the first id, which the workspace may have something under. */
  const keptAs = () => Object.keys(store().documents).find((id) => shapesOf(id).includes('first'))!;

  /** It's written in some more, left for another, and opened again: is everything there? */
  const expectAllOfIt = async (id: string, other: string) => {
    if (store().currentDocumentId !== id) await act(() => openDocumentById(id));
    await settle();
    draw('after');
    await autosave();
    for (const next of [other, id]) {
      await openFromList(next);
      await settle(1000);
    }
    expect(store().currentDocumentId).toBe(id);
    expect(drawn()).toEqual(['after', 'first']);
    await autosave();
    expect(shapesOf(id)).toEqual(['first', 'after']);
  };

  it.each([
    ['refused it', false],
    ['took it, and the answer got lost', true],
  ])('keeps all that’s written in it when the workspace %s', async (_, isTaken) => {
    // Its copy for offline use. Left there, it would be put in Trash as one the workspace has deleted.
    const forgets = vi.spyOn(RelayDocumentCache, 'remove');
    const other = shared();
    const { newId, refuse } = await makeAndDraw({ isTaken });
    await autosave();
    expect(await refuse()).toMatchObject({ ok: false });
    expect(getSyncStateManager().hasPendingChanges(newId)).toBe(false);
    expect(forgets.mock.calls.map(([, docId]) => docId)).toEqual([newId]);
    const id = keptAs();
    expect(store().currentDocumentId).toBe(id);
    expect(useDocumentRegistry.getState().activeDocumentId).toBe(id);
    expect(getLastOpenedDocId()).toBe(id);
    await expectAllOfIt(id, other);
    expect(listedAs(id)).toBe('local');
    expect([relay.docs.has(newId), relay.docs.has(id)]).toEqual([isTaken, false]);
  });

  it('keeps all that’s written in it when another document has been opened', async () => {
    const other = shared();
    let isDown = true;
    const { newId, refuse } = await makeAndDraw({ others: () => (isDown ? 503 : undefined) });
    await openFromList(other);
    await settle(500);
    expect(await refuse()).toMatchObject({ ok: false });
    isDown = false;
    const id = keptAs();
    await expectAllOfIt(id, other);
    expect(listedAs(id)).toBe('local');
    expect([relay.docs.has(newId), relay.docs.has(id)]).toEqual([false, false]);
  });

  it('is kept under its first id when there’s no room for two copies', async () => {
    const { newId, refuse } = await makeAndDraw();
    await autosave();
    const makeRoom = fillStorage();
    await refuse();
    makeRoom();
    expect(store().currentDocumentId).toBe(newId);
    expect(listedAs(newId)).toBe('local');
    draw('after');
    await autosave();
    expect(loadDocumentFromStorage(newId)?.isRelayDocument).toBe(false);
    expect(shapesOf(newId)).toEqual(['first', 'after']);
  });

  it('is the workspace’s after all when a later save of it got there', async () => {
    const other = shared();
    const { newId, refuse } = await makeAndDraw();
    await openFromList(other);
    await settle(1000);
    expect(relay.docs.has(newId)).toBe(true);
    expect(await refuse()).toEqual({ ok: true, docId: newId });
    expect(listedAs(newId)).toBe('remote');
    expect(store().currentDocumentId).toBe(other);
    await expectAllOfIt(newId, other);
    expect(inWorkspace(newId)).toEqual(['after', 'first']);
  });

  it('keeps what’s written in it after that when a later save is only taken then', async () => {
    const other = shared();
    let take: () => void = () => {};
    const { newId, refuse } = await makeAndDraw({ others: () => new Promise((resolve) => (take = () => resolve(undefined))) });
    await openFromList(other);
    await settle(1000);
    expect(await refuse()).toMatchObject({ ok: false });
    const id = keptAs();
    await act(() => openDocumentById(id));
    draw('later');
    await autosave();
    take();
    relay.rest = null;
    await settle(1000);
    expect(relay.docs.has(newId)).toBe(true);
    expect(drawn()).toEqual(['first', 'later']);
    act(() => useDocumentStore.getState().deleteShape('later'));
    await expectAllOfIt(id, other);
  });
});

describe('Move to Cloud', () => {
  /** A personal document with a shape, on its way to the workspace, which holds its answer. */
  const beginMove = async () => {
    startDocumentTransfers();
    act(() => store().newDocument('Mine'));
    draw('own');
    await autosave();
    const own = store().currentDocumentId!;
    const id = shared();
    const letGo = hold(saving);
    const { result, unmount } = renderHook(() => useDocumentBrowserModel());
    const move = async () => {
      act(() => void result.current.handlePublishToRelay(own));
      await settle();
    };
    const finish = async () => {
      await letGo();
      await settle(1000);
      expect(useTransferStore.getState().phase).toBe('idle');
      unmount();
    };
    return { own, id, move, finish };
  };

  it('leaves a document that’s opened meanwhile as it is', async () => {
    const { own, id, move, finish } = await beginMove();
    await move();
    await openFromList(id);
    await settle();
    await finish();
    expect(inWorkspace(own)).toEqual(['own']);
    await expectUntouched(id);
  });

  it('makes the one that moves live, also when it’s only opened meanwhile', async () => {
    const { own, id, move, finish } = await beginMove();
    await openFromList(id);
    await settle();
    await move();
    act(() => void store().loadDocument(own));
    await settle();
    await finish();
    expect(useCollaborationStore.getState().config?.documentId).toBe(own);
    draw('later');
    await autosave();
    expect(inWorkspace(own)).toEqual(['later', 'own']);
    expect(inWorkspace(id)).toEqual(['theirs']);
  });
});

describe('a document opened while a page is imported into a new one', () => {
  const page = { title: 'Imported', proseHtml: '<p>From outside</p>', sourceRef: { provider: 'notion', externalId: 'p1' }, warnings: [] };
  const importPage = () => importAsNewDocument('notion', 'p1', {}, { fetchResource: async () => page as never });

  it('stays as it is while the workspace is taking the new one', async () => {
    const id = shared();
    const letGo = hold(saving);
    const imported = expect(importPage()).rejects.toMatchObject({ code: 'doc_changed' });
    await settle();
    await openFromList(id);
    await settle();
    await letGo();
    await imported;
    await expectUntouched(id);
  });

  it('gets neither the page nor its name while the new one connects', async () => {
    const id = shared();
    relay.letsIn = false;
    const imported = expect(importPage()).rejects.toMatchObject({ code: 'doc_changed' });
    await settle();
    await openFromList(id);
    await settle();
    relay.letsIn = true;
    await reconnect();
    await settle(3000);
    await imported;
    await expectUntouched(id);
  });
});
