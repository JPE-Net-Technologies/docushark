import { describe, it, expect } from 'vitest';
import {
  countWordsInHtml,
  summarizeDocument,
  diffVersionSummaries,
  groupPointsByDay,
} from './versionSummary';
import type { DiagramDocument, Page } from '../types/Document';
import type { RichTextPage } from '../store/richTextPagesStore';
import type { RelayRecoveryPoint } from '../api/relayClient';

function makePage(id: string, name: string, shapeIds: string[]): Page {
  return {
    id,
    name,
    shapes: Object.fromEntries(
      shapeIds.map((s) => [s, { id: s } as unknown as Page['shapes'][string]]),
    ),
    shapeOrder: shapeIds,
    createdAt: 1,
    modifiedAt: 2,
  };
}

function makeProsePage(id: string, name: string, content: string, order: number): RichTextPage {
  return { id, name, content, order, createdAt: 1, modifiedAt: 2 };
}

function makeDoc(overrides: Partial<DiagramDocument> = {}): DiagramDocument {
  return {
    id: 'doc-1',
    name: 'Doc',
    pages: { p1: makePage('p1', 'Canvas 1', ['s1', 's2']) },
    pageOrder: ['p1'],
    activePageId: 'p1',
    createdAt: 1,
    modifiedAt: 2,
    version: 2,
    ...overrides,
  };
}

describe('countWordsInHtml', () => {
  it('counts words across tags and entities', () => {
    expect(countWordsInHtml('<p>Hello <b>brave</b> world</p>')).toBe(3);
    expect(countWordsInHtml('<p>one&nbsp;two</p>')).toBe(2);
    expect(countWordsInHtml('')).toBe(0);
    expect(countWordsInHtml('<p></p>')).toBe(0);
  });

  // DSK-273: the counts the editor shows (its text with a space for every
  // block and leaf node), which the parity test checks against the editor.
  it("doesn't split a word at inline formatting", () => {
    expect(countWordsInHtml('<p><b>Word</b>s and <em>re</em><a href="#x">use</a></p>')).toBe(3);
  });

  it('separates words at blocks, line breaks and images', () => {
    expect(countWordsInHtml('<p>one</p><p>two</p><ul><li><p>three</p></li></ul>')).toBe(3);
    expect(countWordsInHtml('<p>one<br>two<img src="x.png">three</p>')).toBe(3);
  });

  it('counts a citation, a field, a file chip or a formula as a gap, not its label', () => {
    expect(
      countWordsInHtml('<p>as shown <span data-citation="" data-ref-id="knuth" class="citation-inline">(Knuth, 1997)</span>.</p>'),
    ).toBe(3);
    expect(countWordsInHtml('<p>Client:<span data-field data-name="Company">Acme Inc.</span></p>')).toBe(1);
    expect(countWordsInHtml('<p>See <span data-file-ref="" data-blob-ref="b1">report final.pdf</span></p>')).toBe(1);
    expect(
      countWordsInHtml('<p>x<span data-math-inline="" data-latex="a^2"><span class="math-rendered"></span></span>y</p>'),
    ).toBe(2);
  });

  it('reads a ">" inside a quoted attribute as part of the tag', () => {
    // Older browsers leave it unescaped: an inline formula's source and a
    // bibliography's cached HTML both live in attributes.
    expect(countWordsInHtml('<p>if <span data-math-inline="" data-latex="a > b"></span> holds</p>')).toBe(2);
    expect(
      countWordsInHtml('<div data-bibliography="" data-bib-html="<div class=\'csl-entry\'>Knuth, D. (1997). The Art</div>"></div>'),
    ).toBe(0);
  });

  it('ends a label left open at its block', () => {
    expect(countWordsInHtml('<p>a <span data-field>label</p><p>b c</p>')).toBe(3);
  });

  it('treats a span as a label only for its own attribute, not a value that mentions one', () => {
    expect(countWordsInHtml('<p><span title=" data-field here">two words</span></p>')).toBe(2);
  });
});

describe('summarizeDocument', () => {
  it('summarizes canvas and prose pages in order with totals', () => {
    const doc = makeDoc({
      pages: {
        p1: makePage('p1', 'Flow', ['s1', 's2']),
        p2: makePage('p2', 'Arch', ['s3']),
      },
      pageOrder: ['p2', 'p1'],
      richTextPages: {
        pages: {
          r1: makeProsePage('r1', 'Notes', '<p>alpha beta gamma</p>', 0),
        },
        pageOrder: ['r1'],
        activePageId: 'r1',
      },
    });
    const s = summarizeDocument(doc);
    expect(s.canvasPages.map((p) => p.name)).toEqual(['Arch', 'Flow']);
    expect(s.canvasPages.map((p) => p.shapeCount)).toEqual([1, 2]);
    expect(s.prosePages).toEqual([{ id: 'r1', name: 'Notes', wordCount: 3 }]);
    expect(s.totalShapes).toBe(3);
    expect(s.totalWords).toBe(3);
  });

  it('names pages with the namer it is given (DSK-273)', () => {
    const doc = makeDoc({
      richTextPages: {
        pages: { r1: makeProsePage('r1', 'Prose p.2', '<h1>Budget</h1><p>x</p>', 0) },
        pageOrder: ['r1'],
        activePageId: 'r1',
      },
    });
    const s = summarizeDocument(doc, (kind, page) => `${kind}:${page.name}:${page.content ?? '-'}`);
    expect(s.canvasPages[0]!.name).toBe('canvas:Canvas 1:-');
    expect(s.prosePages[0]!.name).toBe('prose:Prose p.2:<h1>Budget</h1><p>x</p>');
  });

  it('tolerates missing richTextPages and dangling page-order ids', () => {
    const doc = makeDoc({ pageOrder: ['p1', 'ghost'] });
    const s = summarizeDocument(doc);
    expect(s.canvasPages).toHaveLength(1);
    expect(s.prosePages).toEqual([]);
    expect(s.totalWords).toBe(0);
  });
});

describe('diffVersionSummaries', () => {
  it('reports pages unique to each side and count deltas', () => {
    const current = summarizeDocument(
      makeDoc({
        pages: {
          p1: makePage('p1', 'Kept', ['s1', 's2', 's3']),
          p2: makePage('p2', 'New page', ['s4']),
        },
        pageOrder: ['p1', 'p2'],
      }),
    );
    const version = summarizeDocument(
      makeDoc({
        pages: {
          p1: makePage('p1', 'Kept', ['s1']),
          p9: makePage('p9', 'Old page', []),
        },
        pageOrder: ['p1', 'p9'],
      }),
    );
    const d = diffVersionSummaries(current, version);
    expect(d.pagesOnlyInVersion).toEqual(['Old page']);
    expect(d.pagesOnlyInCurrent).toEqual(['New page']);
    expect(d.shapeDelta).toBe(1 - 4);
    expect(d.wordDelta).toBe(0);
    expect(d.samePageCounts).toBe(false);
  });

  // DSK-273: "unchanged" means each page has the same count, not equal totals.
  const twoPages = (first: string, second: string) =>
    summarizeDocument(
      makeDoc({
        richTextPages: {
          pages: {
            r1: makeProsePage('r1', 'One', first, 0),
            r2: makeProsePage('r2', 'Two', second, 1),
          },
          pageOrder: ['r1', 'r2'],
          activePageId: 'r1',
        },
      }),
    );

  it('is unchanged only when every page has the same count', () => {
    const d = diffVersionSummaries(twoPages('<p>a b</p>', '<p>c</p>'), twoPages('<p>a b</p>', '<p>c</p>'));
    expect(d.samePageCounts).toBe(true);
  });

  it('is changed when words move between pages, though the totals match', () => {
    const d = diffVersionSummaries(twoPages('<p>a b</p>', '<p>c</p>'), twoPages('<p>a</p>', '<p>b c</p>'));
    expect(d.wordDelta).toBe(0);
    expect(d.shapeDelta).toBe(0);
    expect(d.samePageCounts).toBe(false);
  });

  it('is changed when a page is swapped for another with the same count', () => {
    const current = summarizeDocument(makeDoc({ pages: { p1: makePage('p1', 'A', ['s1']) }, pageOrder: ['p1'] }));
    const version = summarizeDocument(makeDoc({ pages: { p2: makePage('p2', 'B', ['s1']) }, pageOrder: ['p2'] }));
    expect(diffVersionSummaries(current, version).samePageCounts).toBe(false);
  });
});

describe('groupPointsByDay', () => {
  const point = (id: string, createdAt: number): RelayRecoveryPoint => ({
    id,
    createdAt,
    serverVersion: 1,
    sizeBytes: 10,
  });

  it('labels today/yesterday and groups older points by date', () => {
    const now = new Date(2026, 6, 3, 15, 0, 0).getTime();
    const today = new Date(2026, 6, 3, 9, 30).getTime();
    const yesterday = new Date(2026, 6, 2, 22, 0).getTime();
    const older = new Date(2026, 5, 20, 12, 0).getTime();
    const groups = groupPointsByDay(
      [point('a', today), point('b', yesterday), point('c', yesterday), point('d', older)],
      now,
    );
    expect(groups.map((g) => g.label)).toEqual([
      'Today',
      'Yesterday',
      new Date(older).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      }),
    ]);
    expect(groups[1]?.points.map((p) => p.id)).toEqual(['b', 'c']);
  });

  it('returns no groups for no points', () => {
    expect(groupPointsByDay([], Date.now())).toEqual([]);
  });
});
