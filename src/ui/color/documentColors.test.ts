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
      { fill: '#FF6600', stroke: '#333333', label: 'A', labelColor: '#ffffff' },
      { fill: '#ff6600', stroke: '#333333' },
      { fill: '#f60', borderColor: '#00aa88' },
    ]);
    expect(documentColors()).toEqual(['#ff6600', '#333333', '#ffffff', '#00aa88']);
  });

  it("counts every page's shapes, and a library shape's own settings", () => {
    open([{ fill: '#111111' }], { other: [{ customProperties: { headerBackground: '#222222', attributes: ['#999999'] } }, { fill: '#222222' }] });
    expect(documentColors()).toEqual(['#222222', '#111111']);
  });

  it('counts text colours, highlights and cell fills in the writing, each once', () => {
    open([], {
      writing:
        '<h1 style="color: rgb(10, 20, 30)">T</h1><span style="color: #0a141e">y</span>' +
        '<p><mark data-color="#fff3a3" style="background-color: #fff3a3">x</mark></p>' +
        '<span style="color: red">pasted</span><td style="background-color:#eeeeee">the colour #123456</td>',
    });
    expect(documentColors()).toEqual(['#0a141e', '#fff3a3', '#ff0000', '#eeeeee']);
  });

  it("doesn't take code or text for colours in use", () => {
    open([], {
      writing:
        '<pre><code>a { color: #123456; background-color: red }</code></pre><p>color: #654321</p>' +
        '<img alt="Brand color: #123456"><a href="https://example.com/?color:red">x</a>',
    });
    expect(documentColors()).toEqual([]);
  });

  it('leaves out Automatic, no colour, see-through ones and what only looks like one', () => {
    open([
      { fill: null, stroke: 'none', labelColor: 'auto', backgroundColor: 'rgba(148, 163, 184, 0.12)', label: '#abcdef', name: 'red' },
      { fill: '#3b82f620', stroke: '#0000' },
    ]);
    expect(documentColors()).toEqual([]);
  });

  it.each([
    ['a connector', { type: 'connector', fill: '#4a90d9' }],
    ['a text', { type: 'text', stroke: '#4a90d9' }],
    ['a shape without a label', { type: 'rectangle', labelColor: '#4a90d9', labelBackground: '#4a90d9' }],
    ['a hidden shape', { type: 'rectangle', fill: '#4a90d9', visible: false }],
    ['a plain group', { type: 'group', fill: '#4a90d9', stroke: '#4a90d9', layerColor: '#4a90d9', backgroundColor: '#4a90d9', borderColor: '#4a90d9', borderWidth: 0 }],
  ])("doesn't count a colour %s doesn't draw", (_, shape) => {
    open([shape]);
    expect(documentColors()).toEqual([]);
  });

  it.each([
    ["a group's background and border", { type: 'group', showBackground: true, backgroundColor: '#4a90d9', borderColor: '#123456', borderWidth: 2 }],
    ["a file's name and its outline at width 0", { type: 'file', labelColor: '#4a90d9', stroke: '#123456', strokeWidth: 0 }],
    ["a new UML class's words", { type: 'uml-class', labelColor: '#4a90d9', stroke: '#123456' }],
    ["a UML connector's hollow end", { type: 'connector', endUMLMarker: 'triangle', fill: '#4a90d9', stroke: '#123456' }],
    ["a connector's guard", { type: 'connector', guardCondition: '[ok]', labelColor: '#4a90d9', stroke: '#123456' }],
  ])('counts %s', (_, shape) => {
    open([shape]);
    expect(documentColors().sort()).toEqual(['#123456', '#4a90d9']);
  });

  it('copes with an imported page that has no content', () => {
    open([{ fill: '#111111' }]);
    useRichTextPagesStore.setState({ pages: { r1: { id: 'r1' } } as never });
    expect(documentColors()).toEqual(['#111111']);
  });

  it('keeps to one row', () => {
    open(Array.from({ length: 20 }, (_, i) => ({ fill: `#0000${(16 + i).toString(16)}` })));
    expect(documentColors()).toHaveLength(DOCUMENT_COLORS_SHOWN);
  });
});
