/**
 * Duplicating a writing page with its subpages (DSK-281): the plan (which
 * pages, where, which parent), the links between copied pages, and the copy in
 * a local document (from the pages store, editor flushed first) and in a shared
 * one (from the shared content, with nothing seeded from HTML).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSchema, type JSONContent } from '@tiptap/core';
import { YjsDocument } from '../../collaboration/YjsDocument';
import { registerProseSchema } from '../../collaboration/proseSchema';
import { extensions } from '../TiptapEditor';
import { useCollaborationStore } from '../../collaboration/collaborationStore';
import { useDocumentRegistry } from '../../store/documentRegistry';
import { useConnectionStore } from '../../store/connectionStore';
import { useNotificationStore } from '../../store/notificationStore';
import { isPagePendingSync, usePendingSyncPages } from '../../store/pendingSyncPages';
import { usePersistenceStore } from '../../store/persistenceStore';
import { registerPreSaveFlush } from '../../store/preSaveFlush';
import { useRichTextPagesStore, type RichTextPage } from '../../store/richTextPagesStore';
import type { PageMirrorMeta } from '../../types/PageMirror';
import {
  duplicateWritingPage,
  planWritingPageDuplicate,
  remapLinksInHtml,
  remapLinksInJson,
  type DuplicatePlanPage,
} from './duplicateWritingPage';

const notion = (externalId: string, parentExternalId?: string): PageMirrorMeta => ({
  provider: 'notion',
  externalId,
  syncedAt: 1,
  ...(parentExternalId ? { parentExternalId } : {}),
});

/** A, P (subpages C1, C2), B, and a Notion page N with its subpages N1, N2. */
function family(): { pages: Record<string, DuplicatePlanPage>; order: string[] } {
  const pages: Record<string, DuplicatePlanPage> = {
    A: { id: 'A', name: 'Alpha' },
    P: { id: 'P', name: 'Plan', color: '#3366ff' },
    C1: { id: 'C1', name: 'Costs', parentId: 'P' },
    C2: { id: 'C2', name: 'Calendar', parentId: 'P' },
    B: { id: 'B', name: 'Beta' },
    N: { id: 'N', name: 'Notion root', mirror: notion('n') },
    N1: { id: 'N1', name: 'Notion child', mirror: notion('n1', 'n') },
    N2: { id: 'N2', name: 'Notion child 2', mirror: notion('n2', 'n') },
  };
  return { pages, order: ['A', 'P', 'C1', 'C2', 'B', 'N', 'N1', 'N2'] };
}

const ids = () => {
  let n = 0;
  return () => `copy${++n}`;
};

describe('planning a duplicate', () => {
  it('copies a page and its subpages, after the original group, keeping the family', () => {
    const { pages, order } = family();
    const plan = planWritingPageDuplicate(pages, order, 'P', ids())!;
    expect(plan.index).toBe(4);
    expect(plan.copies.map((c) => [c.sourceId, c.copyId, c.parentId, c.name, c.color])).toEqual([
      ['P', 'copy1', undefined, 'Plan (Copy)', '#3366ff'],
      ['C1', 'copy2', 'copy1', 'Costs (Copy)', undefined],
      ['C2', 'copy3', 'copy1', 'Calendar (Copy)', undefined],
    ]);
  });

  it('puts the copy of a subpage in its group, right after the original', () => {
    const { pages, order } = family();
    const plan = planWritingPageDuplicate(pages, order, 'C1', ids())!;
    expect(plan.index).toBe(3);
    expect(plan.copies.map((c) => [c.sourceId, c.parentId])).toEqual([['C1', 'P']]);
  });

  it('makes the copy of a Notion subpage a page of its own, after the Notion group', () => {
    const { pages, order } = family();
    const plan = planWritingPageDuplicate(pages, order, 'N1', ids())!;
    expect(plan.index).toBe(8);
    expect(plan.copies.map((c) => [c.sourceId, c.parentId])).toEqual([['N1', undefined]]);
  });

  it('keeps a copied Notion family together by parent, as ordinary pages', () => {
    const { pages, order } = family();
    const plan = planWritingPageDuplicate(pages, order, 'N', ids())!;
    expect(plan.index).toBe(8);
    expect(plan.copies.map((c) => [c.sourceId, c.copyId, c.parentId])).toEqual([
      ['N', 'copy1', undefined],
      ['N1', 'copy2', 'copy1'],
      ['N2', 'copy3', 'copy1'],
    ]);
  });

  it('leaves out a subpage waiting out a delete, and plans nothing for a missing page', () => {
    const { pages, order } = family();
    const plan = planWritingPageDuplicate(pages, order, 'P', ids(), (id) => id === 'C2')!;
    expect(plan.copies.map((c) => c.sourceId)).toEqual(['P', 'C1']);
    expect(planWritingPageDuplicate(pages, order, 'gone', ids())).toBeNull();
  });
});

describe('links between the copied pages', () => {
  const copyOf = new Map([
    ['P', 'P2'],
    ['C1', 'C12'],
  ]);

  it('point at the copies in JSON; links elsewhere stay', () => {
    const link = (href: string) => ({ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href } }] });
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            link('docushark://heading/P/id:blk-1'),
            link('docushark://heading/C1/2'),
            link('docushark://page/C1'),
            link('docushark://heading/B/id:blk-9'),
            link('https://example.com/P'),
          ],
        },
      ],
    };
    const hrefs = remapLinksInJson(doc, copyOf).content![0]!.content!.map((t) => t.marks![0]!.attrs!['href']);
    expect(hrefs).toEqual([
      'docushark://heading/P2/id:blk-1',
      'docushark://heading/C12/2',
      'docushark://page/C12',
      'docushark://heading/B/id:blk-9',
      'https://example.com/P',
    ]);
  });

  it('point at the copies in HTML, in either quotes', () => {
    const html =
      '<p><a href="docushark://heading/P/id:blk-1">a</a> <a href=\'docushark://page/C1\'>b</a> ' +
      '<a href="docushark://heading/B/0">c</a> <a href="https://example.com">d</a></p>';
    expect(remapLinksInHtml(html, copyOf)).toBe(
      '<p><a href="docushark://heading/P2/id:blk-1">a</a> <a href=\'docushark://page/C12\'>b</a> ' +
        '<a href="docushark://heading/B/0">c</a> <a href="https://example.com">d</a></p>',
    );
  });
});

/** Seed the pages store with A, P (C1, C2), B. */
function seedStore(content: Record<string, string>): void {
  const page = (id: string, name: string, order: number, parentId?: string): RichTextPage => ({
    id,
    name,
    content: content[id] ?? '',
    order,
    createdAt: 0,
    modifiedAt: 0,
    ...(parentId ? { parentId } : {}),
  });
  useRichTextPagesStore.setState({
    pages: {
      A: page('A', 'Alpha', 0),
      P: page('P', 'Plan', 1),
      C1: page('C1', 'Costs', 2, 'P'),
      C2: page('C2', 'Calendar', 3, 'P'),
      B: page('B', 'Beta', 4),
    },
    pageOrder: ['A', 'P', 'C1', 'C2', 'B'],
    activePageId: 'P',
  });
}

const collabInitial = useCollaborationStore.getState();
const registryInitial = useDocumentRegistry.getState();

beforeEach(() => {
  usePersistenceStore.setState({ currentDocumentId: 'doc-1' });
});

afterEach(() => {
  usePendingSyncPages.setState({ pending: {} });
  useConnectionStore.setState({ status: 'disconnected' });
  useCollaborationStore.setState(collabInitial, true);
  useDocumentRegistry.setState(registryInitial, true);
  vi.restoreAllMocks();
});

describe('duplicating in a local document', () => {
  it('copies the text from the pages store, the open page as the editor has it, links pointed at the copies', () => {
    seedStore({
      P: '<h1>Plan</h1><p><a href="docushark://heading/C1/id:blk-1">costs</a></p>',
      C1: '<h2 id="blk-1">Costs</h2>',
      C2: '<p>Calendar</p>',
    });
    // The editor holds newer text for the open page until a flush.
    const unregister = registerPreSaveFlush(() =>
      useRichTextPagesStore.getState().updatePageContent('P', '<h1>Plan, edited</h1><p><a href="docushark://heading/C1/id:blk-1">costs</a></p>'),
    );
    try {
      const copyId = duplicateWritingPage('P')!;
      const { pages, pageOrder } = useRichTextPagesStore.getState();
      const [p2, c12, c22] = pageOrder.slice(4, 7);
      expect(pageOrder.slice(0, 4)).toEqual(['A', 'P', 'C1', 'C2']);
      expect(pageOrder[7]).toBe('B');
      expect(p2).toBe(copyId);
      expect([pages[p2!]!.name, pages[c12!]!.name, pages[c22!]!.name]).toEqual(['Plan (Copy)', 'Costs (Copy)', 'Calendar (Copy)']);
      expect([pages[p2!]!.parentId, pages[c12!]!.parentId, pages[c22!]!.parentId]).toEqual([undefined, p2, p2]);
      expect(pages[p2!]!.content).toBe(`<h1>Plan, edited</h1><p><a href="docushark://heading/${c12}/id:blk-1">costs</a></p>`);
      expect(pages[c12!]!.content).toBe('<h2 id="blk-1">Costs</h2>');
      expect(pages[c22!]!.content).toBe('<p>Calendar</p>');
    } finally {
      unregister();
    }
  });
});

describe('duplicating in a shared document', () => {
  // The app's own schema, block ids included, as the editor registers it.
  beforeEach(() => registerProseSchema(getSchema(extensions)));

  const heading = (id: string, text: string): JSONContent => ({
    type: 'heading',
    attrs: { level: 1, id },
    content: [{ type: 'text', text }],
  });
  const para = (text: string, href?: string): JSONContent => ({
    type: 'paragraph',
    content: [{ type: 'text', text, ...(href ? { marks: [{ type: 'link', attrs: { href } }] } : {}) }],
  });

  function share(doc: YjsDocument, ready = true): void {
    useCollaborationStore.setState({
      isActive: true,
      isIdbSynced: true,
      isAdopted: ready,
      config: { documentId: 'doc-1' } as never,
      getYjsDocument: () => doc,
      setProse: (pageId: string, json: JSONContent) => doc.setProse(pageId, json),
    } as never);
  }

  it('writes each copy from the shared content, block ids kept, nothing seeded from HTML', () => {
    useConnectionStore.setState({ status: 'authenticated' });
    seedStore({ P: '<p>stale projection</p>' });
    const doc = new YjsDocument();
    doc.setProse('P', { type: 'doc', content: [heading('blk-p', 'Plan'), para('see costs', 'docushark://heading/C1/id:blk-c1')] });
    doc.setProse('C1', { type: 'doc', content: [heading('blk-c1', 'Costs')] });
    share(doc);

    const copyId = duplicateWritingPage('P')!;
    const { pages, pageOrder } = useRichTextPagesStore.getState();
    const [, c12, c22] = pageOrder.slice(4, 7);

    const copy = doc.getProse(copyId)!;
    expect(copy.content![0]!.attrs!['id']).toBe('blk-p');
    expect(copy.content![1]!.content![0]!.marks![0]!.attrs!['href']).toBe(`docushark://heading/${c12}/id:blk-c1`);
    expect(doc.getProse(c12!)).toEqual(doc.getProse('C1'));
    // An empty page stays empty, and no copy carries HTML to be seeded from.
    expect(doc.getProse(c22!)).toBeNull();
    expect([copyId, c12!, c22!].map((id) => pages[id]!.content)).toEqual(['', '', '']);
    expect(pages[c12!]!.parentId).toBe(copyId);
    // Online, the relay takes the copies as it takes any new page.
    expect([copyId, c12!, c22!].some(isPagePendingSync)).toBe(false);
  });

  it('marks copies made offline to be handed to the relay on reconnect, as a page made offline is', () => {
    useConnectionStore.setState({ status: 'disconnected' });
    seedStore({});
    const doc = new YjsDocument();
    doc.setProse('P', { type: 'doc', content: [heading('blk-p', 'Plan')] });
    share(doc);
    const copyId = duplicateWritingPage('P')!;
    const copies = useRichTextPagesStore.getState().pageOrder.slice(4, 7);
    expect(copies[0]).toBe(copyId);
    expect(copies.every(isPagePendingSync)).toBe(true);
    expect(isPagePendingSync('P')).toBe(false);
  });

  // Its pages come from the shared document once the views follow it, and a copy
  // made before that isn't one of them.
  it('waits until the document has opened, and says so', () => {
    seedStore({});
    share(new YjsDocument(), false);
    const notify = vi.spyOn(useNotificationStore.getState(), 'notify');
    expect(duplicateWritingPage('P')).toBeNull();
    expect(useRichTextPagesStore.getState().pageOrder).toHaveLength(5);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('copies nothing for a shared document whose session isn’t up', () => {
    seedStore({ P: '<p>not the truth</p>' });
    useDocumentRegistry.setState({ getRecord: () => ({ type: 'relay' }) } as never);
    vi.spyOn(useNotificationStore.getState(), 'notify');
    expect(duplicateWritingPage('P')).toBeNull();
    expect(useRichTextPagesStore.getState().pageOrder).toHaveLength(5);
  });
});
