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

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DOMParser as ProseParser, DOMSerializer } from '@tiptap/pm/model';
import { RelayError } from '../api/relayClient';
import { __resetProseSchemaForTests, ensureProseSchema, hasProseSchema } from '../collaboration/proseSchema';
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
const workspaceHas = (answer: () => Promise<unknown>, listed: string[] = ['plan']) =>
  useRelayDocumentStore
    .getState()
    .setProvider({ getDocument: answer, listDocuments: async () => listed.map((id) => ({ id })) } as unknown as DocumentProvider);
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
    workspaceHas(async () => Promise.reject(new RelayError(404, '/api/docs/plan', 'not found')), ['another']);
    expect(await keepQueuedWorkApart(plan([shape('mine')], ''))).toBe(false);
    expect(personal()).toEqual([]);
  });

  // Sent, it would be the document for everybody, and another device may have a newer copy.
  it('waits when the workspace lists the document and has lost its content', async () => {
    workspaceHas(async () => Promise.reject(new RelayError(404, '/api/docs/plan', 'not found')));
    await expect(keepQueuedWorkApart(plan([shape('mine')], ''))).rejects.toMatchObject({ status: 404 });
    expect(personal()).toEqual([]);
    expect(said()).toEqual([]);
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

  it('that remembers deleting a whiteboard note the workspace doesn’t have either is the same work', async () => {
    workspaceHas(async () => plan([shape('old')], '<p>Text</p>', { modifiedAt: 9 }));
    const mine = plan([shape('old')], '<p>Text</p>', { whiteboard: { boards: { b: { notes: {} } }, deletedNotes: { 'b/n': 5 } } });
    expect(await keepQueuedWorkApart(mine)).toBe(true);
    expect(personal()).toEqual([]);
  });

  it('with a whiteboard note deleted that the workspace has is kept', async () => {
    workspaceHas(async () => plan([shape('old')], '<p>Text</p>', { whiteboard: { boards: { b: { notes: { n: { id: 'n' } } } } } }));
    const mine = plan([shape('old')], '<p>Text</p>', { whiteboard: { boards: { b: { notes: {} } }, deletedNotes: { 'b/n': 5 } } });
    expect(await keepQueuedWorkApart(mine)).toBe(true);
    expect(personal()).toHaveLength(1);
  });

  it('with a box ticked is kept', async () => {
    const box = (ticked: boolean) =>
      `<ul data-type="taskList"><li data-type="taskItem" data-checked="${ticked}"><p>Text</p></li></ul>`;
    workspaceHas(async () => plan([shape('old')], box(false)));
    expect(await keepQueuedWorkApart(plan([shape('old')], box(true)))).toBe(true);
    expect(personal()).toHaveLength(1);
  });

  it('with an empty writing page is the same work however the page is written', async () => {
    workspaceHas(async () => plan([shape('old')], '<p></p><p></p>', { modifiedAt: 9 }));
    expect(await keepQueuedWorkApart(plan([shape('old')], ''))).toBe(true);
    expect(personal()).toEqual([]);
  });

  it('with an empty heading added is work of its own', async () => {
    workspaceHas(async () => plan([shape('old')], ''));
    expect(await keepQueuedWorkApart(plan([shape('old')], '<h2></h2>'))).toBe(true);
    expect(personal()).toHaveLength(1);
  });

  it.each([
    ['a callout of a kind this build doesn\'t know', '<div data-callout="" data-variant="mystery"><p>Text</p></div>'],
    ['an embed this build doesn\'t know', '<p>Text</p><div data-type="future-embed" data-src="https://example.test/x"></div>'],
    ['an iframe', '<p>Text</p><iframe src="https://example.test/x"></iframe>'],
    ['text this build would drop', '<p>Text</p><noscript>More text</noscript>'],
    ['an inline picture drawn in SVG', '<p>Text</p><svg viewBox="0 0 1 1"><circle r="1"></circle></svg>'],
  ])('with %s, written by a newer build, is kept as a copy', async (_, newer) => {
    workspaceHas(async () => plan([shape('old')], '<p>Text</p>'));
    expect(await keepQueuedWorkApart(plan([shape('old')], newer))).toBe(true);
    expect(personal()).toHaveLength(1);
  });

  it('with the same newer content as the workspace is the same work', async () => {
    const newer = '<p>Text</p><div data-type="future-embed" data-src="https://example.test/x"></div>';
    workspaceHas(async () => plan([shape('old')], newer, { modifiedAt: 9 }));
    expect(await keepQueuedWorkApart(plan([shape('old')], newer))).toBe(true);
    expect(personal()).toEqual([]);
  });

  it('with a paragraph of nothing but spaces is the same as an empty page', async () => {
    workspaceHas(async () => plan([shape('old')], '', { modifiedAt: 9 }));
    expect(await keepQueuedWorkApart(plan([shape('old')], '<p>&nbsp; </p>'))).toBe(true);
    expect(personal()).toEqual([]);
  });

  it('without writing on either side loads no prose chunk', async () => {
    __resetProseSchemaForTests();
    workspaceHas(async () => plan([shape('old')], '', { modifiedAt: 9 }));
    expect(await keepQueuedWorkApart(plan([shape('old')], ''))).toBe(true);
    expect(hasProseSchema()).toBe(false);
    await ensureProseSchema();
    expect(hasProseSchema()).toBe(true);
  });

  it('with code re-indented is new work, kept as a copy', async () => {
    workspaceHas(async () => plan([shape('old')], '<pre><code>if (a) {\n  go();\n}</code></pre>', { modifiedAt: 9 }));
    const mine = plan([shape('old')], '<pre><code>if (a) {\n    go();\n}</code></pre>');
    expect(await keepQueuedWorkApart(mine)).toBe(true);
    expect(personal().map((d) => d.name)).toEqual(['Plan (my changes)']);
  });

  describe('compares writing by what it says, not how it is written down', () => {
    const { cases } = JSON.parse(
      readFileSync(resolve(__dirname, '../../relay/tests/prose-fixtures/cases.json'), 'utf8'),
    ) as { cases: Array<{ name: string; html: string }> };

    /** The editor's markup for a page: its own serialization of the same model, as `getHTML()` writes it. */
    async function asTheEditorWritesIt(html: string): Promise<string> {
      const schema = await ensureProseSchema();
      const container = document.createElement('div');
      container.innerHTML = html;
      const doc = ProseParser.fromSchema(schema).parse(container);
      const out = document.createElement('div');
      out.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(doc.content));
      return out.innerHTML;
    }

    it.each(cases.map((c) => [c.name, c.html]))('%s in the relay\'s markup and the editor\'s is the same work', async (_, html) => {
      workspaceHas(async () => plan([shape('old')], html, { modifiedAt: 9 }));
      expect(await keepQueuedWorkApart(plan([shape('old')], await asTheEditorWritesIt(html)))).toBe(true);
      expect(personal()).toEqual([]);
    });

    // What typing a word, a space and Enter leaves: a paragraph ending in a
    // space, then another. The parser trims block edges; that isn't work.
    it.each(cases.filter((c) => c.html.includes('</p>')).map((c) => [c.name, c.html.replace('</p>', ' </p>') + '<p>Next</p>']))(
      '%s with a paragraph ending in a space is still the same work',
      async (_, html) => {
        workspaceHas(async () => plan([shape('old')], html, { modifiedAt: 9 }));
        expect(await keepQueuedWorkApart(plan([shape('old')], await asTheEditorWritesIt(html)))).toBe(true);
        expect(personal()).toEqual([]);
      },
    );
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
