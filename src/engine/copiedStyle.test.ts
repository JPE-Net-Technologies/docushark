/** Copy style and Paste style: one shape's look, put on others. */
import { beforeEach, describe, expect, it } from 'vitest';
import '../shapes/registerBuiltInShapes';
import { Vec2 } from '../math/Vec2';
import { DEFAULT_CONNECTOR, DEFAULT_RECTANGLE, resolveArrowStyle, type ConnectorShape, type RectangleShape, type Shape } from '../shapes/Shape';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { useDocumentRegistry } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { useSessionStore } from '../store/sessionStore';
import { canPasteStyle, copyStyle, pasteStyle } from './copiedStyle';

const box = (id: string, extra: object = {}) =>
  ({ ...DEFAULT_RECTANGLE, id, type: 'rectangle', x: 0, y: 0, width: 100, height: 50, ...extra }) as Shape;
const LOOK = { fill: '#ff6600', stroke: '#123456', strokeWidth: 4, opacity: 0.5, cornerRadius: 12, labelColor: '#ffffff', labelFontSize: 20 };

const select = (...ids: string[]) => useSessionStore.getState().select(ids);
const shape = (id: string) => useDocumentStore.getState().shapes[id]!;
const paste = (from: string, ...onto: string[]) => {
  select(from);
  copyStyle();
  select(...onto);
  pasteStyle();
};

describe('copying a style', () => {
  beforeEach(() => {
    useDocumentStore.getState().clear();
    useDocumentRegistry.setState({ activeDocumentId: null });
    useDocumentStore.getState().addShapes([
      box('liked', { ...LOOK, label: 'Liked', iconId: 'builtin:star', styleProfileId: 'mine' }),
      box('plain', { label: 'Plain', width: 300, iconId: 'builtin:cloud' }),
      box('other', { styleProfileId: 'theirs' }),
      { ...DEFAULT_CONNECTOR, id: 'line', type: 'connector', x: 0, y: 0, x2: 50, y2: 50, stroke: '#00aa88', endArrow: true } as Shape,
    ]);
    useHistoryStore.setState({ pageHistory: {}, activePageId: 'page-1', isTracking: true });
  });

  it('gives every selected shape the look, and leaves its text, size and icon', () => {
    select('liked');
    copyStyle();
    select('plain', 'other');
    pasteStyle();
    expect(shape('plain')).toMatchObject({ ...LOOK, styleProfileId: 'mine', label: 'Plain', width: 300, iconId: 'builtin:cloud' });
    expect(shape('other')).toMatchObject({ ...LOOK, styleProfileId: 'mine' });
    expect(shape('liked')).toMatchObject({ label: 'Liked', iconId: 'builtin:star' });
  });

  it('is one step to undo', () => {
    select('liked');
    copyStyle();
    select('plain', 'other');
    pasteStyle();
    useHistoryStore.getState().undo();
    expect([shape('plain').fill, shape('other').fill]).toEqual([DEFAULT_RECTANGLE.fill, DEFAULT_RECTANGLE.fill]);
  });

  it("is the first shape's when several are selected, and having no outline is part of it", () => {
    useDocumentStore.getState().updateShape('liked', { stroke: null });
    select('liked', 'other');
    copyStyle();
    select('plain');
    pasteStyle();
    expect(shape('plain')).toMatchObject({ fill: LOOK.fill, stroke: null });
  });

  it('gives text the colour, font and size of other text', () => {
    const text = (id: string, extra: object) => box(id, { type: 'text', text: id, stroke: null, strokeWidth: 0, ...extra });
    const heading = { fill: '#b91c1c', fontSize: 40, fontFamily: 'Georgia, serif' };
    useDocumentStore.getState().addShapes([text('heading', heading), text('note', { fill: 'auto', fontSize: 12, fontFamily: 'Arial' })]);
    paste('heading', 'note');
    expect(shape('note')).toMatchObject({ ...heading, text: 'note' });
  });

  it('adds nothing to undo when it changes nothing', () => {
    select('liked');
    copyStyle();
    pasteStyle();
    expect(useHistoryStore.getState().canUndo()).toBe(false);
  });

  it('includes the defaults: one that has a text size loses it', () => {
    paste('plain', 'liked');
    expect(shape('liked').fill).toBe(DEFAULT_RECTANGLE.fill);
    expect((shape('liked') as RectangleShape).labelFontSize).toBe((shape('plain') as RectangleShape).labelFontSize);
  });

  it('crosses to another kind of shape, where the two share a setting', () => {
    paste('line', 'liked');
    expect(shape('liked')).toMatchObject({ stroke: '#00aa88', fill: LOOK.fill, cornerRadius: 12, labelColor: '#ffffff', styleProfileId: 'mine' });
    expect(shape('liked')).not.toHaveProperty('endArrow');
  });

  it('takes the arrowheads and dashes of a connector, and the arrowheads of a line', () => {
    const line = (id: string, extra: object) => ({ ...DEFAULT_CONNECTOR, id, type: 'connector', x: 0, y: 0, x2: 9, y2: 9, ...extra }) as Shape;
    useDocumentStore.getState().addShapes([
      line('open', { endArrow: true, endArrowStyle: 'open', startArrowStyle: 'diamond', startArrow: false, lineStyle: 'dashed' }),
      line('filled', { endArrow: true, endArrowStyle: 'triangle' }),
      line('drawn', { type: 'line', startArrow: false, endArrow: false }),
    ]);
    paste('open', 'filled');
    expect(shape('filled')).toMatchObject({ endArrowStyle: 'open', startArrowStyle: 'diamond', lineStyle: 'dashed' });
    paste('filled', 'drawn');
    expect(shape('drawn')).toMatchObject({ startArrow: true, endArrow: true });
    useDocumentStore.getState().updateShape('drawn', { startArrow: false } as Partial<Shape>);
    paste('drawn', 'filled');
    const heads = (['start', 'end'] as const).map((end) => resolveArrowStyle(shape('filled') as ConnectorShape, end));
    expect(heads).toEqual(['none', 'triangle']);
  });

  it('stands for the shapes in a group, also in one inside it', () => {
    const group = (id: string, childIds: string[]) => box(id, { type: 'group', childIds, fill: null, stroke: null, strokeWidth: 0 });
    useDocumentStore.getState().addShapes([group('inner', ['other']), group('outer', ['plain', 'inner'])]);
    paste('liked', 'outer');
    expect([shape('plain').fill, shape('other').fill, shape('outer').fill]).toEqual([LOOK.fill, LOOK.fill, null]);
    useDocumentStore.getState().addShape(box('new'));
    paste('outer', 'new');
    expect(shape('new').fill).toBe(LOOK.fill);
  });

  it('keeps the row colours of a table with its other settings', () => {
    const table = (id: string, customProperties: object) => box(id, { type: 'erd-entity', customProperties });
    useDocumentStore.getState().addShapes([table('blue', { rowBackgroundColor: '#0000ff', members: ['a'] }), table('grey', { rowSeparatorColor: '#777777', members: ['b'] })]);
    paste('blue', 'grey');
    expect(shape('grey')).toMatchObject({ customProperties: { rowBackgroundColor: '#0000ff', rowSeparatorColor: undefined, members: ['b'] } });
  });

  it('makes no shape vanish, whatever it comes from', () => {
    const types = ['line', 'connector', 'text', ...shapeRegistry.getRegisteredTypes()].filter((type, at, all) => type !== 'group' && all.indexOf(type) === at);
    const made = (type: string, id: string): Shape => {
      const at = new Vec2(0, 0);
      return shapeRegistry.hasHandler(type) ? shapeRegistry.getHandler(type).create(at, id) : box(id, { type });
    };
    const inkOrLine = (type: string) => (['line', 'connector'].includes(type) ? 'line' : ['text', 'pen-stroke'].includes(type) ? 'ink' : 'body');
    const isSeen = ({ type, fill, stroke, strokeWidth }: Shape) => {
      const [filled, outlined] = [fill !== null, stroke !== null && strokeWidth > 0];
      return inkOrLine(type) === 'line' ? outlined : inkOrLine(type) === 'ink' ? filled : filled || outlined;
    };
    const unseen = { fill: null, stroke: null, strokeWidth: 0 }; // as a shape drawn only by its icon
    for (const from of types) {
      for (const extra of [{}, unseen, { fill: null }, { stroke: null }, { fill: null, strokeWidth: 0 }]) {
        useDocumentStore.getState().clear();
        const targets = types.map((type) => made(type, `to-${type}`));
        useDocumentStore.getState().addShapes([{ ...made(from, 'from'), ...extra } as Shape, ...targets]);
        const seen = targets.filter(isSeen).map((target) => target.id);
        paste('from', ...targets.map((target) => target.id));
        expect(seen.filter((id) => !isSeen(shape(id))), `${from} ${JSON.stringify(extra)}`).toEqual([]);
      }
    }
  });

  it("takes a shape off its style profile when the look isn't from one", () => {
    select('plain');
    copyStyle();
    select('other');
    pasteStyle();
    expect(shape('other').styleProfileId).toBeUndefined();
  });

  it('needs a selection, and a document that can be edited', () => {
    select('liked');
    copyStyle();
    select();
    expect(canPasteStyle()).toBe(false);
    select('plain');
    expect(canPasteStyle()).toBe(true);
    useDocumentRegistry.setState({ activeDocumentId: 'someone-elses', entries: {} }); // unknown means read-only
    expect(canPasteStyle()).toBe(false);
    pasteStyle();
    expect(shape('plain').fill).toBe(DEFAULT_RECTANGLE.fill);
  });
});
