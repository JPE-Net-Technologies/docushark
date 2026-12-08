/** The colours a document already uses, for the picker. */
import { beforeEach, describe, expect, it } from 'vitest';
import { useDocumentStore } from '../../store/documentStore';
import { usePageStore } from '../../store/pageStore';
import { useRichTextPagesStore } from '../../store/richTextPagesStore';
import { DOCUMENT_COLORS_SHOWN, documentColors } from './documentColors';

const shapes = (...list: object[]) => Object.fromEntries(list.map((shape, i) => [`s${i}`, { id: `s${i}`, ...shape }])) as never;

function open(active: object[], { other = [] as object[], writing = '' } = {}) {
  useDocumentStore.setState({ shapes: shapes(...active) });
  usePageStore.setState({
    activePageId: 'p1',
    // The open page's saved copy is from before: what's on the canvas counts.
    pages: { p1: { id: 'p1', shapes: shapes({ fill: '#010101' }) }, p2: { id: 'p2', shapes: shapes(...other) } } as never,
  });
  useRichTextPagesStore.setState({ pages: { r1: { id: 'r1', content: writing } } as never });
}

describe('documentColors', () => {
  beforeEach(() => open([]));

  it('lists what shapes use, the most used first', () => {
    open([
      { fill: '#FF6600', stroke: '#333333', labelColor: '#ffffff' },
      { fill: '#ff6600', stroke: '#333333' },
      { fill: '#f60', borderColor: '#00aa88' },
    ]);
    expect(documentColors()).toEqual(['#ff6600', '#333333', '#ffffff', '#00aa88']);
  });

  it("counts every page's shapes, and a library shape's own settings", () => {
    open([{ fill: '#111111' }], { other: [{ customProperties: { headerColor: '#222222', attributes: ['#999999'] } }, { fill: '#222222' }] });
    expect(documentColors()).toEqual(['#222222', '#111111']);
  });

  it('counts text colours, highlights and cell fills in the writing', () => {
    open([], {
      writing:
        '<h1 style="color: rgb(10, 20, 30)">T</h1><p><mark data-color="#fff3a3" style="background-color: #fff3a3">x</mark>' +
        '<span style="color: #0a141e">y</span></p><td style="background-color:#eeeeee">the colour #123456</td>',
    });
    expect(documentColors()).toEqual(['#0a141e', '#fff3a3', '#eeeeee']);
  });

  it('leaves out Automatic, no colour, see-through ones and what only looks like one', () => {
    open([{ fill: null, stroke: 'none', labelColor: 'auto', backgroundColor: 'rgba(148, 163, 184, 0.12)', label: '#abcdef', name: 'red' }]);
    expect(documentColors()).toEqual([]);
  });

  it('keeps to one row', () => {
    open(Array.from({ length: 20 }, (_, i) => ({ fill: `#0000${(16 + i).toString(16)}` })));
    expect(documentColors()).toHaveLength(DOCUMENT_COLORS_SHOWN);
  });
});
