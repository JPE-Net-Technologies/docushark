/**
 * A queued save never replaces a document the workspace already has (DSK-320).
 * It's a whole document, so it took out everything done there since.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cached: null as unknown,
  put: vi.fn(async () => {}),
  prefetchYdoc: vi.fn(async () => 'fetched'),
}));
vi.mock('../storage/RelayDocumentCache', () => ({
  RelayDocumentCache: { get: async () => h.cached, put: h.put, list: () => [], getMeta: () => null, getCachedIds: () => [] },
}));
vi.mock('../collaboration/prefetchYdoc', () => ({ prefetchYdoc: h.prefetchYdoc, stripSidecarHeader: (x: unknown) => x }));

import { RelayError } from '../api/relayClient';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useNotificationStore } from '../store/notificationStore';
import { loadDocumentFromStorage, usePersistenceStore } from '../store/persistenceStore';
import { useRelayDocumentStore, type DocumentProvider } from '../store/relayDocumentStore';
import type { DiagramDocument } from '../types/Document';
import { keepQueuedWorkApart } from './queuedSaves';

const shape = (id: string, x = 0) => ({ id, type: 'rectangle', x, y: 0 });
function plan(shapes: object[], text: string, more: object = {}): DiagramDocument {
  return {
    id: 'plan', name: 'Plan', version: 1, createdAt: 1, modifiedAt: 5, isRelayDocument: true, serverVersion: 3,
    pages: { p1: { id: 'p1', name: 'P', shapes: Object.fromEntries(shapes.map((s) => [(s as { id: string }).id, s])), shapeOrder: [] } },
    pageOrder: ['p1'], activePageId: 'p1', blobReferences: [],
    richTextPages: { pages: { t1: { id: 't1', name: 'T', content: text } }, pageOrder: ['t1'], activePageId: 't1' },
    ...more,
  } as unknown as DiagramDocument;
}
const workspaceHas = (answer: () => Promise<unknown>) =>
  useRelayDocumentStore.getState().setProvider({ getDocument: answer } as unknown as DocumentProvider);
const personal = () => useDocumentRegistry.getState().getLocalDocuments();
const said = () => useNotificationStore.getState().notifications.map((n) => n.message);

beforeEach(() => {
  localStorage.clear();
  useDocumentRegistry.getState().reset();
  useNotificationStore.getState().dismissAll();
  h.cached = null;
  h.put.mockClear();
  h.prefetchYdoc.mockClear();
  h.prefetchYdoc.mockResolvedValue('fetched');
});

describe('a queued save', () => {
  it('is left to be sent when the workspace doesn’t have the document', async () => {
    workspaceHas(async () => Promise.reject(new RelayError(404, '/api/docs/plan', 'not found')));
    expect(await keepQueuedWorkApart(plan([shape('mine')], ''))).toBe(false);
    expect(personal()).toEqual([]);
  });

  it('of a document the workspace has becomes a personal copy, and says so', async () => {
    workspaceHas(async () => plan([shape('old'), shape('theirs')], '<p>Text</p>'));
    const mine = plan([shape('old'), shape('mine')], '<p>Text</p>', { ownerId: 'them', sharedWith: [{}], collectionId: 'c1' });
    expect(await keepQueuedWorkApart(mine)).toBe(true);

    expect(personal().map((d) => d.name)).toEqual(['Plan (my changes)']);
    const copy = loadDocumentFromStorage(personal()[0]!.id)!;
    expect(copy.id).not.toBe('plan');
    expect(Object.keys(copy.pages['p1']!.shapes)).toEqual(['old', 'mine']);
    expect(copy.isRelayDocument).toBe(false);
    expect([copy.ownerId, copy.sharedWith, copy.collectionId, copy.serverVersion]).toEqual([undefined, undefined, undefined, undefined]);
    expect(said()).toEqual([expect.stringContaining('“Plan (my changes)”')]);
  });

  it.each([
    ['a moved shape', plan([shape('old', 40)], '<p>Text</p>')],
    ['a shape deleted', plan([], '<p>Text</p>')],
    ['another name', plan([shape('old')], '<p>Text</p>', { name: 'Plan B' })],
    ['a picture', plan([shape('old')], '<p>Text<img src="blob://1"></p>')],
    ['a ticked box', plan([shape('old')], '<p data-checked="true">Text</p>')],
    ['other words', plan([shape('old')], '<p>Text, and more</p>')],
    ['a reference', plan([shape('old')], '<p>Text</p>', { references: { items: { r1: { id: 'r1' } }, itemOrder: ['r1'] } })],
    ['a field', plan([shape('old')], '<p>Text</p>', { fields: { fields: { who: { name: 'who', value: 'me' } }, order: ['who'] } })],
    ['a whiteboard note', plan([shape('old')], '<p>Text</p>', { whiteboard: { boards: { b: { notes: { n: { id: 'n' } } } } } })],
  ])('with %s of its own is kept', async (_, mine) => {
    workspaceHas(async () => plan([shape('old')], '<p>Text</p>'));
    expect(await keepQueuedWorkApart(mine)).toBe(true);
    expect(personal()).toHaveLength(1);
  });

  it('with the same work as the workspace is dropped quietly', async () => {
    workspaceHas(async () => plan([shape('old')], '<p id="x1">Some <strong>text</strong></p>', { modifiedAt: 9 }));
    const mine = plan([shape('old')], '<p>Some <strong>text</strong></p>\n', { whiteboard: { boards: { b: { notes: {} } } } });
    expect(await keepQueuedWorkApart(mine)).toBe(true);
    expect(personal()).toEqual([]);
    expect(said()).toEqual([]);
  });

  it.each([403, 410, 500])('is left as it is when the workspace answers %i', async (status) => {
    workspaceHas(async () => Promise.reject(new RelayError(status, '/api/docs/plan', 'no')));
    await expect(keepQueuedWorkApart(plan([shape('mine')], ''))).rejects.toThrow();
    expect(personal()).toEqual([]);
  });

  it('is kept once, by two tabs or two starts, and not again from the Trash', async () => {
    workspaceHas(async () => plan([], ''));
    const mine = plan([shape('mine')], '');
    await keepQueuedWorkApart(mine);
    const { id } = personal()[0]!;
    await keepQueuedWorkApart(mine);
    expect(personal()).toHaveLength(1);
    expect(said()).toHaveLength(1);

    usePersistenceStore.getState().deleteDocument(id);
    await keepQueuedWorkApart(mine);
    expect(personal()).toEqual([]);

    // A later save is other work.
    await keepQueuedWorkApart(plan([shape('mine')], '', { modifiedAt: 6 }));
    expect(personal()).toHaveLength(1);
  });

  it('stays queued when this device has no room for the copy, and says so once', async () => {
    workspaceHas(async () => plan([], ''));
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (let reconnect = 0; reconnect < 2; reconnect++) {
      await expect(keepQueuedWorkApart(plan([shape('mine')], ''))).rejects.toThrow('Storage may be full');
    }
    full.mockRestore();
    expect(said()).toEqual([expect.stringContaining('no room on this device')]);
  });

  it('takes the offline copy of the same save, which has the text of pages made offline', async () => {
    workspaceHas(async () => plan([], ''));
    h.cached = plan([shape('mine')], '<p>Written offline</p>');
    await keepQueuedWorkApart(plan([shape('mine')], ''));
    expect(loadDocumentFromStorage(personal()[0]!.id)!.richTextPages!.pages['t1']!.content).toBe('<p>Written offline</p>');
  });

  it('is taken over an offline copy of another moment', async () => {
    workspaceHas(async () => plan([], ''));
    h.cached = plan([], '', { modifiedAt: 99 });
    await keepQueuedWorkApart(plan([shape('mine')], ''));
    expect(Object.keys(loadDocumentFromStorage(personal()[0]!.id)!.pages['p1']!.shapes)).toEqual(['mine']);
  });

  it('gives this device the workspace’s copy again, its sync data first', async () => {
    const theirs = plan([shape('theirs')], '');
    workspaceHas(async () => theirs);
    h.cached = plan([shape('mine')], '');
    h.prefetchYdoc.mockResolvedValueOnce('failed');
    await keepQueuedWorkApart(plan([shape('mine')], ''));
    expect(h.put).not.toHaveBeenCalled();
    h.prefetchYdoc.mockResolvedValueOnce('fetched');
    await keepQueuedWorkApart(plan([shape('mine')], ''));
    expect(h.put).toHaveBeenCalledWith(theirs, expect.any(String), expect.any(String));
  });
});
