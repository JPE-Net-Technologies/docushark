/**
 * JP-475 — mirror-family derivation. Pure functions over (pages, pageOrder)
 * snapshots; the invariants here are what the tab bar, ingest service, and
 * Navigator all lean on: orphans are roots, cycles never loop a traversal,
 * and the physical block is the contiguous run only.
 */
import { describe, it, expect } from 'vitest';

import type { PageMirrorMeta } from '../types/PageMirror';
import {
  buildPageFamilyIndex,
  descendantEntries,
  familyBlock,
  isFamilyRoot,
  isSelfOrDescendant,
  subtreeInsertionIndex,
  type FamilyPage,
} from './pageFamilies';

function mirror(externalId: string, parentExternalId?: string, provider = 'notion'): PageMirrorMeta {
  return { provider, externalId, syncedAt: 1, ...(parentExternalId ? { parentExternalId } : {}) };
}

function doc(entries: [string, PageMirrorMeta | undefined][]): {
  pages: Record<string, FamilyPage>;
  pageOrder: string[];
} {
  const pages: Record<string, FamilyPage> = {};
  for (const [id, m] of entries) {
    pages[id] = m ? { id, mirror: m } : { id };
  }
  return { pages, pageOrder: entries.map(([id]) => id) };
}

describe('buildPageFamilyIndex (JP-475)', () => {
  it('derives parent/child edges within one provider, in pageOrder sequence', () => {
    const { pages, pageOrder } = doc([
      ['P', mirror('ext-p')],
      ['C1', mirror('ext-c1', 'ext-p')],
      ['C2', mirror('ext-c2', 'ext-p')],
      ['N', undefined],
    ]);
    const index = buildPageFamilyIndex(pages, pageOrder);
    expect(index.childrenOf.get('P')).toEqual(['C1', 'C2']);
    expect(index.parentOf.get('C1')).toBe('P');
    expect(isFamilyRoot(index, 'P')).toBe(true);
    expect(isFamilyRoot(index, 'C1')).toBe(false);
    expect(isFamilyRoot(index, 'N')).toBe(true);
  });

  it('a provider boundary breaks the chain (same externalId, different provider)', () => {
    const { pages, pageOrder } = doc([
      ['P', mirror('ext-p', undefined, 'confluence')],
      ['C', mirror('ext-c', 'ext-p', 'notion')],
    ]);
    const index = buildPageFamilyIndex(pages, pageOrder);
    expect(index.parentOf.has('C')).toBe(false);
    expect(isFamilyRoot(index, 'C')).toBe(true);
  });

  it('an orphan (parent absent) is a root', () => {
    const { pages, pageOrder } = doc([['C', mirror('ext-c', 'ext-gone')]]);
    const index = buildPageFamilyIndex(pages, pageOrder);
    expect(isFamilyRoot(index, 'C')).toBe(true);
  });

  it('breaks parentExternalId cycles instead of looping', () => {
    const { pages, pageOrder } = doc([
      ['A', mirror('ext-a', 'ext-b')],
      ['B', mirror('ext-b', 'ext-a')],
    ]);
    const index = buildPageFamilyIndex(pages, pageOrder);
    // One edge dropped — at least one of the two is a root, and traversal ends.
    const roots = ['A', 'B'].filter((id) => isFamilyRoot(index, id));
    expect(roots.length).toBeGreaterThanOrEqual(1);
    expect(descendantEntries(index, 'A').length + descendantEntries(index, 'B').length).toBeLessThan(4);
  });
});

describe('descendantEntries / familyBlock / subtreeInsertionIndex (JP-475)', () => {
  const nested = doc([
    ['P', mirror('ext-p')],
    ['C1', mirror('ext-c1', 'ext-p')],
    ['G1', mirror('ext-g1', 'ext-c1')],
    ['C2', mirror('ext-c2', 'ext-p')],
    ['N', undefined],
  ]);
  const index = buildPageFamilyIndex(nested.pages, nested.pageOrder);

  it('flattens the logical tree depth-first with depths', () => {
    expect(descendantEntries(index, 'P')).toEqual([
      { pageId: 'C1', depth: 1 },
      { pageId: 'G1', depth: 2 },
      { pageId: 'C2', depth: 1 },
    ]);
  });

  it('familyBlock is the contiguous run; insertion lands after it', () => {
    expect(familyBlock(index, nested.pageOrder, 'P')).toEqual(['P', 'C1', 'G1', 'C2']);
    expect(subtreeInsertionIndex(index, nested.pageOrder, 'P')).toBe(4);
    expect(subtreeInsertionIndex(index, nested.pageOrder, 'C1')).toBe(3);
  });

  it('a scattered descendant ends the physical block but stays in the logical tree', () => {
    // User dragged C1's subtree apart: order is P, C2, N, C1, G1.
    const scattered = ['P', 'C2', 'N', 'C1', 'G1'];
    expect(familyBlock(index, scattered, 'P')).toEqual(['P', 'C2']);
    expect(descendantEntries(index, 'P').map((e) => e.pageId)).toEqual(['C1', 'G1', 'C2']);
    // New children of P insert after the contiguous block, not after strays.
    expect(subtreeInsertionIndex(index, scattered, 'P')).toBe(2);
  });
});

/** A page with a `parentId` link (DSK-262) and optionally a mirror. */
function linked(id: string, parentId?: string, m?: PageMirrorMeta): FamilyPage {
  return { id, ...(parentId !== undefined ? { parentId } : {}), ...(m ? { mirror: m } : {}) };
}

describe('buildPageFamilyIndex with parentId (DSK-262)', () => {
  it('a parentId naming another listed page is an edge', () => {
    const pages = { A: linked('A'), B: linked('B', 'A'), C: linked('C', 'A'), D: linked('D') };
    const index = buildPageFamilyIndex(pages, ['A', 'B', 'C', 'D']);
    expect(index.childrenOf.get('A')).toEqual(['B', 'C']);
    expect(index.parentOf.get('B')).toBe('A');
    expect(isFamilyRoot(index, 'D')).toBe(true);
    expect(familyBlock(index, ['A', 'B', 'C', 'D'], 'A')).toEqual(['A', 'B', 'C']);
  });

  it('a parentId naming a missing, unlisted or self page is ignored', () => {
    const pages = { A: linked('A'), B: linked('B', 'gone'), C: linked('C', 'C'), H: linked('H'), E: linked('E', 'H') };
    // H is in `pages` but not in the order (e.g. waiting out a delete's Undo).
    const index = buildPageFamilyIndex(pages, ['A', 'B', 'C', 'E']);
    expect(index.parentOf.size).toBe(0);
  });

  it('parentId wins over the mirror link', () => {
    const pages = {
      P: linked('P', undefined, mirror('ext-p')),
      Q: linked('Q'),
      C: linked('C', 'Q', mirror('ext-c', 'ext-p')),
    };
    const index = buildPageFamilyIndex(pages, ['P', 'Q', 'C']);
    expect(index.parentOf.get('C')).toBe('Q');
    expect(index.childrenOf.has('P')).toBe(false);
  });

  it('a stale parentId falls back to the mirror link', () => {
    const pages = { P: linked('P', undefined, mirror('ext-p')), C: linked('C', 'gone', mirror('ext-c', 'ext-p')) };
    const index = buildPageFamilyIndex(pages, ['P', 'C']);
    expect(index.parentOf.get('C')).toBe('P');
  });

  it('a parentId cycle is broken, never looped', () => {
    const pages = { A: linked('A', 'C'), B: linked('B', 'A'), C: linked('C', 'B') };
    const index = buildPageFamilyIndex(pages, ['A', 'B', 'C']);
    // One edge of the loop is dropped, so every walk to a root ends.
    expect(index.parentOf.size).toBe(2);
    for (const id of ['A', 'B', 'C']) {
      const seen = new Set<string>();
      let cur: string | undefined = id;
      while (cur !== undefined) {
        expect(seen.has(cur)).toBe(false);
        seen.add(cur);
        cur = index.parentOf.get(cur);
      }
    }
  });

  it('a cycle mixing parentId and mirror links is broken too', () => {
    // M's mirror parent is P (ext-p); P's parentId is M.
    const pages = { P: linked('P', 'M', mirror('ext-p')), M: linked('M', undefined, mirror('ext-m', 'ext-p')) };
    const index = buildPageFamilyIndex(pages, ['P', 'M']);
    expect(index.parentOf.size).toBe(1);
  });

  it('isSelfOrDescendant follows the tree', () => {
    const pages = { A: linked('A'), B: linked('B', 'A'), C: linked('C', 'B'), D: linked('D') };
    const index = buildPageFamilyIndex(pages, ['A', 'B', 'C', 'D']);
    expect(isSelfOrDescendant(index, 'C', 'A')).toBe(true);
    expect(isSelfOrDescendant(index, 'A', 'A')).toBe(true);
    expect(isSelfOrDescendant(index, 'A', 'C')).toBe(false);
    expect(isSelfOrDescendant(index, 'D', 'A')).toBe(false);
  });
});
