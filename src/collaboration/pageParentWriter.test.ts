/**
 * Writing a page's parent (DSK-262).
 *
 * Slice 1 (DSK-260) taught every copy of a page's metadata to carry
 * `parentId`; that release reached production on 2026-11-28, so this slice
 * writes it. `setPageParent` and `createPage({ parentId })` are the only
 * writers, and a change must reach a collaborator through the shared page list
 * whether it sets the parent or clears it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { YjsDocument } from './YjsDocument';
import { prosePageMetaChanged, synthesizeProsePageMeta } from './proseInvariant';
import { useRichTextPagesStore } from '../store/richTextPagesStore';

const store = () => useRichTextPagesStore.getState();

beforeEach(() => {
  useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
});

describe("writing a page's parent", () => {
  it('setPageParent sets and clears it, and counts as a metadata change', () => {
    store().createPage('Chapter', undefined, 'p1');
    store().createPage('Section', undefined, 'p2');
    const before = store().pages['p2']!;

    store().setPageParent('p2', 'p1');
    const after = store().pages['p2']!;
    expect(after.parentId).toBe('p1');
    expect(prosePageMetaChanged(before, after)).toBe(true);

    store().setPageParent('p2', undefined);
    expect(store().pages['p2']?.parentId).toBeUndefined();
    expect('parentId' in store().pages['p2']!).toBe(false);
  });

  it('refuses a page as its own parent, or a parent that is not in the document', () => {
    store().createPage('Section', undefined, 'p2');
    store().setPageParent('p2', 'p2');
    store().setPageParent('p2', 'gone');
    expect(store().pages['p2']?.parentId).toBeUndefined();
  });

  it('createPage can make the new page a subpage, at a chosen place', () => {
    store().createPage('Chapter', undefined, 'p1');
    store().createPage('Next chapter', undefined, 'p3');
    const id = store().createPage(undefined, undefined, 'p2', { index: 1, parentId: 'p1' });
    expect(id).toBe('p2');
    expect(store().pages['p2']?.parentId).toBe('p1');
    expect(store().pageOrder).toEqual(['p1', 'p2', 'p3']);
  });

  it('reaches a collaborator through the shared page list, set and cleared', () => {
    const doc = new YjsDocument();
    store().createPage('Chapter', undefined, 'p1');
    store().createPage('Section', undefined, 'p2');
    const publish = (id: string) => doc.setProsePage(synthesizeProsePageMeta(store().pages[id]!, store().pageOrder.indexOf(id)));
    publish('p1');
    publish('p2');

    store().setPageParent('p2', 'p1');
    publish('p2');
    expect(doc.getProsePageList().pages['p2']?.parentId).toBe('p1');

    // A second client adopts it.
    const remote = doc.getProsePageList();
    useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
    store().applyRemoteProsePageList(remote);
    expect(store().pages['p2']?.parentId).toBe('p1');

    // Clearing it writes metadata without the field, which the list then lacks.
    store().setPageParent('p2', undefined);
    publish('p2');
    expect(doc.getProsePageList().pages['p2']?.parentId).toBeUndefined();
  });
});
