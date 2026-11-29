/**
 * Page groups (DSK-262): the strip's runs, where a drop lands, and the menu's
 * group actions. A group stays together in the order, which is the order the
 * PDF prints in.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildPageFamilyIndex, type FamilyPage } from '../../services/pageFamilies';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import type { PageMirrorMeta } from '../../types/PageMirror';
import {
  addSubpage,
  applyStripDrop,
  canJoinGroup,
  canLeaveGroup,
  familyDeleteIds,
  moveIntoGroup,
  moveOutOfGroup,
  parentCandidates,
  resolveStripDrop,
  stripRuns,
} from './pageGroups';

const mirror = (externalId: string, parentExternalId?: string): PageMirrorMeta => ({
  provider: 'notion',
  externalId,
  syncedAt: 1,
  ...(parentExternalId ? { parentExternalId } : {}),
});

/** A document from [id, parentId?] pairs, in order. */
function doc(entries: [string, string?][], extra: Record<string, Partial<FamilyPage>> = {}) {
  const pages: Record<string, FamilyPage> = {};
  for (const [id, parentId] of entries) pages[id] = { id, ...(parentId ? { parentId } : {}), ...extra[id] };
  const order = entries.map(([id]) => id);
  return { pages, order, index: buildPageFamilyIndex(pages, order) };
}

describe('stripRuns', () => {
  it('groups a page with the subpages that follow it', () => {
    const { index, order } = doc([['A'], ['B'], ['B1', 'B'], ['B2', 'B'], ['C']]);
    expect(stripRuns(index, order)).toEqual([
      { kind: 'page', id: 'A' },
      { kind: 'group', rootId: 'B', ids: ['B', 'B1', 'B2'] },
      { kind: 'page', id: 'C' },
    ]);
  });

  it('flattens a deeper (Notion) tree into one group', () => {
    const pages: Record<string, FamilyPage> = {
      R: { id: 'R', mirror: mirror('r') },
      C: { id: 'C', mirror: mirror('c', 'r') },
      G: { id: 'G', mirror: mirror('g', 'c') },
    };
    const order = ['R', 'C', 'G'];
    expect(stripRuns(buildPageFamilyIndex(pages, order), order)).toEqual([{ kind: 'group', rootId: 'R', ids: ['R', 'C', 'G'] }]);
  });

  it('shows a subpage moved away from its family as a lone page where it is', () => {
    const { index } = doc([['B'], ['X'], ['B1', 'B']]);
    expect(stripRuns(index, ['B', 'X', 'B1'])).toEqual([
      { kind: 'page', id: 'B' },
      { kind: 'page', id: 'X' },
      { kind: 'page', id: 'B1' },
    ]);
  });
});

describe('resolveStripDrop', () => {
  // A, then group B (B1, B2), then C.
  const base = () => doc([['A'], ['B'], ['B1', 'B'], ['B2', 'B'], ['C']]);

  it('a page dropped inside a group joins it', () => {
    const { pages, index, order } = base();
    expect(resolveStripDrop(pages, index, order, 'A', 'B2', 'before')).toEqual({ ids: ['A'], beforeId: 'B2', parentId: 'B' });
    // After the last subpage is still inside the group.
    expect(resolveStripDrop(pages, index, order, 'C', 'B2', 'after')).toEqual({ ids: ['C'], beforeId: null, parentId: 'B' });
    // After the group's first page makes it the first subpage.
    expect(resolveStripDrop(pages, index, order, 'A', 'B', 'after')).toEqual({ ids: ['A'], beforeId: 'B1', parentId: 'B' });
  });

  it('before a group, or on a lone page, is top level', () => {
    const { pages, index, order } = base();
    expect(resolveStripDrop(pages, index, order, 'B1', 'B', 'before')).toEqual({ ids: ['B1'], beforeId: 'B', parentId: null });
    expect(resolveStripDrop(pages, index, order, 'B2', 'C', 'after')).toEqual({ ids: ['B2'], beforeId: null, parentId: null });
    expect(resolveStripDrop(pages, index, order, 'C', 'A', 'before')).toEqual({ ids: ['C'], beforeId: 'A', parentId: undefined });
  });

  it('a subpage moved within its group keeps its parent', () => {
    const { pages, index, order } = base();
    expect(resolveStripDrop(pages, index, order, 'B2', 'B1', 'before')).toEqual({ ids: ['B2'], beforeId: 'B1', parentId: undefined });
  });

  it("a group's first page drags the whole group, which never joins another", () => {
    const { pages, index, order } = doc([['A'], ['A1', 'A'], ['B'], ['B1', 'B']]);
    // Dropped inside group A, group B lands after group A instead, at the end.
    expect(resolveStripDrop(pages, index, order, 'B', 'A1', 'before')).toEqual({ ids: ['B', 'B1'], beforeId: null, parentId: undefined });
    expect(resolveStripDrop(pages, index, order, 'B', 'A', 'before')).toEqual({ ids: ['B', 'B1'], beforeId: 'A', parentId: undefined });
  });

  it('a Notion page never joins a group: it lands after it', () => {
    const { pages, index, order } = doc([['A'], ['B'], ['B1', 'B'], ['N']], { N: { mirror: mirror('n') } });
    expect(resolveStripDrop(pages, index, order, 'N', 'B1', 'before')).toEqual({ ids: ['N'], beforeId: null, parentId: undefined });
  });

  it('a drop on itself changes nothing', () => {
    const { pages, index, order } = base();
    expect(resolveStripDrop(pages, index, order, 'B', 'B1', 'after')).toBeNull();
    expect(resolveStripDrop(pages, index, order, 'A', 'A', 'before')).toBeNull();
  });
});

describe('who can join and leave', () => {
  it('only a top-level page takes subpages, and a page with subpages joins none', () => {
    const { pages, index } = doc([['A'], ['B'], ['B1', 'B']]);
    expect(canJoinGroup(pages, index, 'A', 'B')).toBe(true);
    expect(canJoinGroup(pages, index, 'A', 'B1')).toBe(false); // B1 is a subpage
    expect(canJoinGroup(pages, index, 'B', 'A')).toBe(false); // B has subpages
    expect(canJoinGroup(pages, index, 'A', 'A')).toBe(false);
  });

  it('a Notion page takes no subpages made here: its source has its own', () => {
    const { pages, index } = doc([['N'], ['A']], { N: { mirror: mirror('n') } });
    expect(canJoinGroup(pages, index, 'A', 'N')).toBe(false);
  });

  it('a subpage made here can leave; a Notion subpage cannot', () => {
    const pages: Record<string, FamilyPage> = {
      B: { id: 'B', mirror: mirror('b') },
      B1: { id: 'B1', parentId: 'B' },
      N: { id: 'N', mirror: mirror('n', 'b') },
    };
    expect(canLeaveGroup(pages, 'B1')).toBe(true);
    expect(canLeaveGroup(pages, 'N')).toBe(false);
    expect(canLeaveGroup(pages, 'B')).toBe(false);
  });

  it('parentCandidates lists the pages a page could join, but not its own parent', () => {
    const { pages, index, order } = doc([['A'], ['B'], ['B1', 'B'], ['C']]);
    expect(parentCandidates(pages, index, order, 'C')).toEqual(['A', 'B']);
    expect(parentCandidates(pages, index, order, 'B1')).toEqual(['A', 'C']);
    expect(parentCandidates(pages, index, order, 'B')).toEqual([]);
  });

  it('deleting a page deletes every subpage under it', () => {
    const pages: Record<string, FamilyPage> = {
      R: { id: 'R', mirror: mirror('r') },
      C: { id: 'C', mirror: mirror('c', 'r') },
      G: { id: 'G', mirror: mirror('g', 'c') },
      U: { id: 'U', parentId: 'R' },
    };
    const index = buildPageFamilyIndex(pages, ['R', 'C', 'G', 'U']);
    expect(familyDeleteIds(index, 'R')).toEqual(['R', 'C', 'G', 'U']);
    expect(familyDeleteIds(index, 'C')).toEqual(['C', 'G']);
  });
});

describe('the group actions', () => {
  const store = () => useRichTextPagesStore.getState();
  const order = () => store().pageOrder;

  beforeEach(() => {
    useRichTextPagesStore.setState({ pages: {}, pageOrder: [], activePageId: null });
    for (const id of ['A', 'B', 'C']) store().createPage(id, undefined, id);
  });

  it('Add a subpage puts it at the end of the group', () => {
    const first = addSubpage('B', order())!;
    const second = addSubpage('B', order())!;
    expect(order()).toEqual(['A', 'B', first, second, 'C']);
    expect(store().pages[second]?.parentId).toBe('B');
    // A subpage can't take subpages of its own.
    expect(addSubpage(first, order())).toBeNull();
  });

  it('moving a page into a group puts it at the end of the group', () => {
    const sub = addSubpage('C', order())!;
    expect(moveIntoGroup('A', 'C', order())).toBe(true);
    expect(order()).toEqual(['B', 'C', sub, 'A']);
    expect(store().pages['A']?.parentId).toBe('C');
  });

  it('moving a subpage out puts it right after its group, top level', () => {
    const one = addSubpage('A', order())!;
    const two = addSubpage('A', order())!;
    expect(moveOutOfGroup(one, order())).toBe(true);
    expect(order()).toEqual(['A', two, one, 'B', 'C']);
    expect(store().pages[one]?.parentId).toBeUndefined();
  });

  it('a strip drop moves the pages and sets the parent in one go', () => {
    const sub = addSubpage('B', order())!;
    const index = buildPageFamilyIndex(store().pages, order());
    const drop = resolveStripDrop(store().pages, index, order(), 'C', sub, 'before')!;
    applyStripDrop(drop);
    expect(order()).toEqual(['A', 'B', 'C', sub]);
    expect(store().pages['C']?.parentId).toBe('B');
  });
});
