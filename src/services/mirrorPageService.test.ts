/**
 * JP-415 — mirror page service. Uses a REAL YjsDocument + registered
 * StarterKit schema (the proseInvariant.test.ts pattern) so the fragment
 * write path is the production one; only the control-plane fetch is faked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

import { YjsDocument } from '../collaboration/YjsDocument';
import { registerProseSchema, __resetProseSchemaForTests } from '../collaboration/proseSchema';
import { useConnectionStore } from '../store/connectionStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { usePersistenceStore } from '../store/persistenceStore';
import { useCollaborationStore, type CollaborationConfig } from '../collaboration/collaborationStore';
import type { FetchedMirrorContent } from '../api/webClient';
import { closeDocument, OPEN_DOC_ID, openEditableDocument, openReadOnlyDocument } from '../test/openDocument';
import {
  addMirrorPage,
  canAddMirrorPage,
  importAsNewDocument,
  refreshMirrorPage,
  detachMirrorPage,
  ingestSubpages,
  listSubpages,
  MirrorPageError,
} from './mirrorPageService';

const schema = getSchema([StarterKit.configure({ history: false })]);

function fetched(overrides: Partial<FetchedMirrorContent> = {}): FetchedMirrorContent {
  return {
    title: 'Team Handbook',
    proseHtml: '<h1>Welcome</h1><p>mirrored body</p>',
    blobCount: 0,
    warnings: [{ kind: 'unsupported-block', detail: 'block type "video" dropped' }],
    sourceRef: {
      provider: 'notion',
      externalId: 'p-1',
      url: 'https://www.notion.so/Synth-p-1',
      version: '2026-07-10T09:00:00.000Z',
    },
    ...overrides,
  };
}

describe('mirrorPageService (JP-415)', () => {
  let yjsDoc: YjsDocument;

  beforeEach(() => {
    registerProseSchema(schema);
    yjsDoc = new YjsDocument();
    useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  });
  afterEach(() => {
    yjsDoc.destroy();
    __resetProseSchemaForTests();
  });

  it('addMirrorPage creates an active read-only page with content + provenance', async () => {
    const result = await addMirrorPage('notion', 'p-1', {
      yjsDoc,
      fetchResource: async () => fetched(),
      now: () => 1752600000000,
    });

    const state = useRichTextPagesStore.getState();
    expect(state.activePageId).toBe(result.pageId);
    const page = state.pages[result.pageId];
    expect(page?.name).toBe('Team Handbook');
    expect(page?.mirror).toEqual({
      provider: 'notion',
      externalId: 'p-1',
      url: 'https://www.notion.so/Synth-p-1',
      version: '2026-07-10T09:00:00.000Z',
      syncedAt: 1752600000000,
    });
    // Content landed in the page's fragment via the production write path.
    const frag = yjsDoc.getDoc().getXmlFragment(`prose:${result.pageId}`);
    expect(frag.toString()).toContain('Welcome');
    expect(frag.toString()).toContain('mirrored body');
    // Fidelity warnings surface to the caller.
    expect(result.warnings).toHaveLength(1);
  });

  it('refreshMirrorPage updates content, follows a source rename, restamps provenance', async () => {
    const { pageId } = await addMirrorPage('notion', 'p-1', {
      yjsDoc,
      fetchResource: async () => fetched(),
      now: () => 1,
    });

    await refreshMirrorPage(pageId, {
      yjsDoc,
      fetchResource: async () =>
        fetched({
          title: 'Team Handbook v2',
          proseHtml: '<h1>Welcome</h1><p>updated body</p>',
          warnings: [],
          sourceRef: { provider: 'notion', externalId: 'p-1', version: '2026-07-11T00:00:00.000Z' },
        }),
      now: () => 2,
    });

    const page = useRichTextPagesStore.getState().pages[pageId];
    expect(page?.name).toBe('Team Handbook v2');
    expect(page?.mirror?.version).toBe('2026-07-11T00:00:00.000Z');
    expect(page?.mirror?.syncedAt).toBe(2);
    const frag = yjsDoc.getDoc().getXmlFragment(`prose:${pageId}`);
    expect(frag.toString()).toContain('updated body');
    expect(frag.toString()).not.toContain('mirrored body');
  });

  it('detachMirrorPage clears provenance, keeping content; refresh then refuses', async () => {
    const { pageId } = await addMirrorPage('notion', 'p-1', {
      yjsDoc,
      fetchResource: async () => fetched(),
    });

    detachMirrorPage(pageId);
    const page = useRichTextPagesStore.getState().pages[pageId];
    expect(page?.mirror).toBeUndefined();

    await expect(refreshMirrorPage(pageId, { yjsDoc, fetchResource: async () => fetched() })).rejects.toThrow(
      MirrorPageError,
    );
    expect(() => detachMirrorPage(pageId)).toThrow(MirrorPageError);
  });

  it('addMirrorPage without a live collab session refuses with no_live_doc', async () => {
    // No yjsDoc dep and the collaboration store is inactive by default.
    await expect(addMirrorPage('notion', 'p-1', { fetchResource: async () => fetched() })).rejects.toMatchObject({
      code: 'no_live_doc',
    });
    // Nothing half-created.
    expect(useRichTextPagesStore.getState().pageOrder).toEqual([]);
  });
});

describe('subpage ingestion (JP-475)', () => {
  let yjsDoc: YjsDocument;

  beforeEach(() => {
    registerProseSchema(schema);
    yjsDoc = new YjsDocument();
    useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
  });
  afterEach(() => {
    yjsDoc.destroy();
    __resetProseSchemaForTests();
  });

  /** Per-source fake control plane; unknown ids fail like the route's 502. */
  function sourceMap(sources: Record<string, FetchedMirrorContent>) {
    return async (_provider: string, externalId: string): Promise<FetchedMirrorContent> => {
      const f = sources[externalId];
      if (!f) throw new Error(`fetch failed for ${externalId}`);
      return f;
    };
  }

  function src(externalId: string, title: string, childRefs: { externalId: string; title: string }[] = []): FetchedMirrorContent {
    return {
      title,
      proseHtml: `<p>${title} body</p>`,
      blobCount: 0,
      warnings: [],
      sourceRef: { provider: 'notion', externalId },
      childRefs,
    };
  }

  function orderNames(): string[] {
    const { pages, pageOrder } = useRichTextPagesStore.getState();
    return pageOrder.map((id) => pages[id]?.name ?? '?');
  }

  it('refreshMirrorPage PRESERVES parentExternalId (child-orphaning defect)', async () => {
    const sources = {
      'ext-p': src('ext-p', 'Parent', [{ externalId: 'ext-c', title: 'Child' }]),
      'ext-c': src('ext-c', 'Child'),
    };
    const deps = { yjsDoc, fetchResource: sourceMap(sources) };
    const { pageId: parentId } = await addMirrorPage('notion', 'ext-p', deps);
    await ingestSubpages(parentId, [{ externalId: 'ext-c', title: 'Child' }], {}, deps);

    const childId = useRichTextPagesStore.getState().pageOrder[1]!;
    expect(useRichTextPagesStore.getState().pages[childId]?.mirror?.parentExternalId).toBe('ext-p');

    // The server sourceRef never carries parentExternalId — refresh must not drop it.
    await refreshMirrorPage(childId, deps);
    expect(useRichTextPagesStore.getState().pages[childId]?.mirror?.parentExternalId).toBe('ext-p');
  });

  it('ingest inserts children depth-first after the parent, before later pages', async () => {
    const sources = {
      'ext-p': src('ext-p', 'Parent', [
        { externalId: 'ext-c1', title: 'C1' },
        { externalId: 'ext-c2', title: 'C2' },
      ]),
      'ext-c1': src('ext-c1', 'C1', [{ externalId: 'ext-g1', title: 'G1' }]),
      'ext-c2': src('ext-c2', 'C2'),
      'ext-g1': src('ext-g1', 'G1'),
    };
    const deps = { yjsDoc, fetchResource: sourceMap(sources) };
    const { pageId: parentId } = await addMirrorPage('notion', 'ext-p', deps);
    useRichTextPagesStore.getState().createPage('Notes');

    const outcome = await ingestSubpages(
      parentId,
      [
        { externalId: 'ext-c1', title: 'C1' },
        { externalId: 'ext-c2', title: 'C2' },
      ],
      { recurse: true },
      deps,
    );

    expect(outcome.added).toBe(3);
    expect(outcome.failed).toEqual([]);
    // G1 (processed LAST via the recursion queue) still lands under C1 —
    // physical order reads depth-first, and 'Notes' stays after the family.
    expect(orderNames()).toEqual(['Parent', 'C1', 'G1', 'C2', 'Notes']);
    // Batch ingest never steals the active page.
    expect(useRichTextPagesStore.getState().activePageId).toBe(parentId);
  }, 15000);

  it('listSubpages diffs candidates against the document and reports unseen children', async () => {
    const sources = {
      'ext-p': src('ext-p', 'Parent', [
        { externalId: 'ext-c1', title: 'C1' },
        { externalId: 'ext-c2', title: 'C2' },
      ]),
      'ext-c1': src('ext-c1', 'C1'),
    };
    const deps = { yjsDoc, fetchResource: sourceMap(sources) };
    const { pageId: parentId } = await addMirrorPage('notion', 'ext-p', deps);
    await ingestSubpages(parentId, [{ externalId: 'ext-c1', title: 'C1' }], {}, deps);

    // Simulate a child that exists in-doc but vanished from the source listing.
    const ghostId = useRichTextPagesStore.getState().createPage('Ghost');
    useRichTextPagesStore.getState().setPageMirror(ghostId, {
      provider: 'notion',
      externalId: 'ext-ghost',
      parentExternalId: 'ext-p',
      syncedAt: 1,
    });

    const listing = await listSubpages(parentId, deps);
    expect(listing.candidates).toEqual([
      { externalId: 'ext-c1', title: 'C1', status: 'present' },
      { externalId: 'ext-c2', title: 'C2', status: 'new' },
    ]);
    expect(listing.unseen).toEqual([{ pageId: ghostId, name: 'Ghost' }]);
  });

  it('collects per-child failures and keeps going; peers ingesting mid-run cause skips', async () => {
    const sources = {
      'ext-p': src('ext-p', 'Parent', [
        { externalId: 'ext-bad', title: 'Bad' },
        { externalId: 'ext-c2', title: 'C2' },
      ]),
      'ext-c2': src('ext-c2', 'C2'),
    };
    const deps = { yjsDoc, fetchResource: sourceMap(sources) };
    const { pageId: parentId } = await addMirrorPage('notion', 'ext-p', deps);
    // 'ext-c2' appears mid-run as if a collab peer mirrored it first.
    await addMirrorPage('notion', 'ext-c2', deps, { activate: false });

    const outcome = await ingestSubpages(
      parentId,
      [
        { externalId: 'ext-bad', title: 'Bad' },
        { externalId: 'ext-c2', title: 'C2' },
      ],
      {},
      deps,
    );
    expect(outcome.failed).toEqual([{ title: 'Bad', message: 'fetch failed for ext-bad' }]);
    expect(outcome.skipped).toBe(1);
    expect(outcome.added).toBe(0);
  });

  it('an aborted signal stops the run before the next child', async () => {
    const ac = new AbortController();
    ac.abort();
    const sources = { 'ext-p': src('ext-p', 'Parent', [{ externalId: 'ext-c1', title: 'C1' }]) };
    const deps = { yjsDoc, fetchResource: sourceMap(sources) };
    const { pageId: parentId } = await addMirrorPage('notion', 'ext-p', deps);

    const outcome = await ingestSubpages(parentId, [{ externalId: 'ext-c1', title: 'C1' }], { signal: ac.signal }, deps);
    expect(outcome.aborted).toBe(true);
    expect(outcome.added).toBe(0);
  });
});

/**
 * DSK-192: the mirror service resolved "the live document" from the collab
 * session alone. A session left bound to the previously open document sent
 * the mirror there, and a document switch during the fetch did the same.
 */
describe('mirror writes follow the open document (DSK-192)', () => {
  let yjsDoc: YjsDocument;
  const realGetYjsDocument = useCollaborationStore.getState().getYjsDocument;
  const boundTo = (documentId: string): CollaborationConfig => ({
    serverUrl: 'ws://localhost:9876/ws',
    documentId,
    user: { id: 'u-1', name: 'Tester', color: '#4a90d9' },
  });

  beforeEach(() => {
    registerProseSchema(schema);
    yjsDoc = new YjsDocument();
    useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
    useCollaborationStore.setState({ isActive: true, isAdopted: true, config: boundTo('doc-A'), getYjsDocument: () => yjsDoc });
  });
  afterEach(() => {
    useCollaborationStore.setState({ isActive: false, isAdopted: false, config: null, getYjsDocument: realGetYjsDocument });
    usePersistenceStore.setState({ currentDocumentId: null });
    closeDocument();
    yjsDoc.destroy();
    __resetProseSchemaForTests();
  });

  describe('importAsNewDocument (DSK-194)', () => {
    const realNew = usePersistenceStore.getState().newWorkspaceDocument;
    const realRename = usePersistenceStore.getState().renameDocument;
    afterEach(() => {
      usePersistenceStore.setState({ newWorkspaceDocument: realNew, renameDocument: realRename });
      useCollaborationStore.setState({ isAdopted: false });
    });

    /**
     * A workspace document that opens as `docId`, its session bound and its
     * Y.Doc adopted into the views now, or after `bindAfterMs`.
     */
    function newDocumentOpens(docId: string, bindAfterMs?: number) {
      const ready = () => useCollaborationStore.setState({ config: boundTo(docId), isAdopted: true });
      const create = vi.fn(async () => {
        usePersistenceStore.setState({ currentDocumentId: docId });
        useCollaborationStore.setState({ isAdopted: false });
        if (bindAfterMs === undefined) ready();
        else setTimeout(ready, bindAfterMs);
        return { ok: true as const, docId };
      });
      const rename = vi.fn();
      usePersistenceStore.setState({ newWorkspaceDocument: create, renameDocument: rename });
      return { create, rename };
    }

    it('makes a new document whose first page is the mirror, named after it', async () => {
      useRichTextPagesStore.getState().createPage('Page 1');
      const { create, rename } = newDocumentOpens('doc-new', 150);
      const stages: string[] = [];

      const { pageId } = await importAsNewDocument(
        'notion',
        'p-1',
        { onStage: (s) => stages.push(s) },
        { fetchResource: async () => fetched() },
      );

      expect(create).toHaveBeenCalledTimes(1);
      expect(useRichTextPagesStore.getState().pageOrder[0]).toBe(pageId);
      expect(useRichTextPagesStore.getState().pages[pageId]?.mirror?.externalId).toBe('p-1');
      expect(rename).toHaveBeenCalledWith(fetched().title);
      expect(stages).toEqual(['fetching', 'adding']);
    });

    it.each([
      ['before the workspace has it', undefined],
      ['before it’s live', 10_000],
    ])('adds nothing to another document that’s opened %s', async (_, bindAfterMs) => {
      const { create, rename } = newDocumentOpens('doc-new', bindAfterMs);
      const openAnother = () => {
        usePersistenceStore.setState({ currentDocumentId: 'doc-A' });
        useCollaborationStore.setState({ config: boundTo('doc-A'), isAdopted: true });
      };
      if (bindAfterMs === undefined) {
        usePersistenceStore.setState({
          newWorkspaceDocument: async () => {
            const made = await create();
            openAnother();
            return made;
          },
        });
      } else setTimeout(openAnother, 150);
      await expect(importAsNewDocument('notion', 'p-1', {}, { fetchResource: async () => fetched() })).rejects.toMatchObject({
        code: 'doc_changed',
      });
      expect(useRichTextPagesStore.getState().pageOrder).toEqual([]);
      expect(rename).not.toHaveBeenCalled();
    });

    it('drops the empty page a new document starts with, so the import is its only tab (DSK-206)', async () => {
      const starter = useRichTextPagesStore.getState().createPage('Prose');
      newDocumentOpens('doc-new');

      const { pageId } = await importAsNewDocument('notion', 'p-1', {}, { fetchResource: async () => fetched() });

      const { pageOrder, pages, activePageId } = useRichTextPagesStore.getState();
      expect(pageOrder).toEqual([pageId]);
      expect(pages[starter]).toBeUndefined();
      expect(activePageId).toBe(pageId);
    });

    it('keeps a starter page with something in it, in the shared prose or the stored page', async () => {
      const setStored = (id: string, content: string) => {
        const { pages } = useRichTextPagesStore.getState();
        useRichTextPagesStore.setState({ pages: { ...pages, [id]: { ...pages[id]!, content } } });
      };
      const typed = useRichTextPagesStore.getState().createPage('Prose');
      yjsDoc.setProse(typed, {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Already typed' }] }],
      });
      const stored = useRichTextPagesStore.getState().createPage('Notes');
      setStored(stored, '<h2>Plan</h2>');
      const blank = useRichTextPagesStore.getState().createPage('Blank');
      setStored(blank, '<p></p><p data-block-id="b1"><br></p>');
      newDocumentOpens('doc-new');

      const { pageId } = await importAsNewDocument('notion', 'p-1', {}, { fetchResource: async () => fetched() });

      expect(useRichTextPagesStore.getState().pageOrder).toEqual([pageId, typed, stored]);
    });

    it.each([
      ['now', { workspaceFull: 'connections' as const }],
      ['a moment ago, with no document open since', { refusedForRoomAt: Date.now() }],
    ])('makes nothing when the workspace was full %s: the page could not be written into the document', async (_when, full) => {
      const { create } = newDocumentOpens('doc-new');
      const fetchResource = vi.fn(async () => fetched());
      useConnectionStore.setState(full);
      try {
        await expect(importAsNewDocument('notion', 'p-1', {}, { fetchResource })).rejects.toThrow(/workspace is full/);
      } finally {
        useConnectionStore.setState({ workspaceFull: null, refusedForRoomAt: null });
      }
      expect(create).not.toHaveBeenCalled();
      expect(fetchResource).not.toHaveBeenCalled();
    });

    it('waits for the new session to adopt before writing into it', async () => {
      // Bound at once, adopted later: the relay's page list and name replace
      // anything written in between, which is what the local stack showed.
      newDocumentOpens('doc-new');
      useCollaborationStore.setState({ isAdopted: false });
      const createdBeforeAdopt: number[] = [];
      const adopt = vi.fn(() => {
        createdBeforeAdopt.push(useRichTextPagesStore.getState().pageOrder.length);
        useCollaborationStore.setState({ isAdopted: true });
      });
      const create = usePersistenceStore.getState().newWorkspaceDocument;
      usePersistenceStore.setState({
        newWorkspaceDocument: vi.fn(async () => {
          const result = await create();
          useCollaborationStore.setState({ isAdopted: false });
          setTimeout(adopt, 200);
          return result;
        }),
      });

      await importAsNewDocument('notion', 'p-1', {}, { fetchResource: async () => fetched() });

      expect(adopt).toHaveBeenCalledTimes(1);
      expect(createdBeforeAdopt).toEqual([0]);
      expect(useRichTextPagesStore.getState().pageOrder).toHaveLength(1);
    });

    it('creates nothing when the fetch fails', async () => {
      const { create } = newDocumentOpens('doc-new');
      await expect(
        importAsNewDocument('notion', 'p-1', {}, {
          fetchResource: async () => {
            throw new Error('provider down');
          },
        }),
      ).rejects.toThrow('provider down');
      expect(create).not.toHaveBeenCalled();
    });

    it('adds nothing when the document cannot be created in the workspace', async () => {
      usePersistenceStore.setState({ newWorkspaceDocument: vi.fn(async () => ({ ok: false as const, error: 'offline' })) });
      await expect(
        importAsNewDocument('notion', 'p-1', {}, { fetchResource: async () => fetched() }),
      ).rejects.toMatchObject({ code: 'no_live_doc' });
      expect(useRichTextPagesStore.getState().pageOrder).toEqual([]);
    });

    it('imports nothing for somebody who only views the workspace, and says so', async () => {
      const create = vi.fn(async () => ({ ok: true as const, docId: 'd' }));
      const fetchResource = vi.fn(async () => fetched());
      usePersistenceStore.setState({ newWorkspaceDocument: create });
      useConnectionStore.setState({ user: { id: 'dev', username: 'dev', role: 'viewer' } });
      await expect(importAsNewDocument('notion', 'p-1', {}, { fetchResource })).rejects.toThrow(
        'You can only view this workspace, so nothing can be imported into it.',
      );
      expect(fetchResource).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      useConnectionStore.setState({ user: null });
    });

    it('gives up when the new document never binds', async () => {
      newDocumentOpens('doc-new', 10_000);
      await expect(
        importAsNewDocument('notion', 'p-1', {}, { fetchResource: async () => fetched(), bindTimeoutMs: 250 }),
      ).rejects.toMatchObject({ code: 'no_live_doc' });
      expect(useRichTextPagesStore.getState().pageOrder).toEqual([]);
    });
  });

  it('says an add can happen exactly when the add would bind (DSK-194)', () => {
    // Entry points ask this before offering "New page from …", so it must
    // agree with the add's own refusal below.
    usePersistenceStore.setState({ currentDocumentId: 'doc-A' });
    expect(canAddMirrorPage()).toBe(true);
    usePersistenceStore.setState({ currentDocumentId: 'doc-B' });
    expect(canAddMirrorPage()).toBe(false);
    usePersistenceStore.setState({ currentDocumentId: 'doc-A' });
    useCollaborationStore.setState({ isActive: false });
    expect(canAddMirrorPage()).toBe(false);
  });

  it('writes when the session is bound to the open document', async () => {
    usePersistenceStore.setState({ currentDocumentId: 'doc-A' });
    const { pageId } = await addMirrorPage('notion', 'p-1', { fetchResource: async () => fetched() });
    expect(useRichTextPagesStore.getState().pageOrder).toEqual([pageId]);
  });

  it('refuses before fetching when the session is bound to another document', async () => {
    usePersistenceStore.setState({ currentDocumentId: 'doc-B' });
    const fetchResource = vi.fn(async () => fetched());

    await expect(addMirrorPage('notion', 'p-1', { fetchResource })).rejects.toMatchObject({ code: 'no_live_doc' });

    expect(fetchResource).not.toHaveBeenCalled();
    expect(useRichTextPagesStore.getState().pageOrder).toEqual([]);
  });

  it('adds nothing when the open document changes while the page is loading', async () => {
    usePersistenceStore.setState({ currentDocumentId: 'doc-A' });
    const fetchResource = vi.fn(async () => {
      usePersistenceStore.setState({ currentDocumentId: 'doc-B' });
      return fetched();
    });

    await expect(addMirrorPage('notion', 'p-1', { fetchResource })).rejects.toMatchObject({ code: 'doc_changed' });

    expect(useRichTextPagesStore.getState().pageOrder).toEqual([]);
  });

  // The page's text went into this device's Y.Doc all the same, and was there
  // twice for everybody once the document's own copy arrived.
  describe('and a document that takes no edits', () => {
    beforeEach(() => {
      usePersistenceStore.setState({ currentDocumentId: OPEN_DOC_ID });
      useCollaborationStore.setState({ config: boundTo(OPEN_DOC_ID) });
    });
    const text = (pageId: string) => yjsDoc.getDoc().getXmlFragment(`prose:${pageId}`).toString();

    it.each([
      ['still opening', () => { openEditableDocument(); useCollaborationStore.setState({ isAdopted: false }); }, /still opening/],
      ['not fully here yet', () => openReadOnlyDocument('not-here-yet'), /isn’t fully on this device yet, so no page can be added or refreshed\.$/],
      ['view only', () => openReadOnlyDocument('view-only'), /view only/],
      ['moving to Trash', () => openReadOnlyDocument('moving-to-trash'), /moving to Trash/],
    ])('gets none while it is %s, and says why', async (_, turn, why) => {
      openEditableDocument();
      const { pageId } = await addMirrorPage('notion', 'p-1', { fetchResource: async () => fetched() });
      const before = text(pageId);
      const newer = vi.fn(async () => fetched({ title: 'Newer', proseHtml: '<p>newer</p>' }));
      turn();

      expect(canAddMirrorPage()).toBe(false);
      await expect(refreshMirrorPage(pageId, { fetchResource: newer })).rejects.toMatchObject({ code: 'no_live_doc', message: expect.stringMatching(why) });
      await expect(addMirrorPage('notion', 'p-2', { fetchResource: newer })).rejects.toMatchObject({ code: 'no_live_doc' });
      expect(newer).not.toHaveBeenCalled();
      expect(text(pageId)).toBe(before);
      expect(useRichTextPagesStore.getState().pageOrder).toEqual([pageId]);
      expect(useRichTextPagesStore.getState().pages[pageId]!.name).toBe('Team Handbook');
    });

    it('gets none when it stops taking edits while the page is loading', async () => {
      openEditableDocument();
      const { pageId } = await addMirrorPage('notion', 'p-1', { fetchResource: async () => fetched() });
      const before = text(pageId);
      const fetchResource = async () => {
        openReadOnlyDocument('not-here-yet');
        return fetched({ proseHtml: '<p>newer</p>' });
      };
      await expect(refreshMirrorPage(pageId, { fetchResource })).rejects.toMatchObject({ code: 'doc_changed' });
      expect(text(pageId)).toBe(before);
    });
  });
});
