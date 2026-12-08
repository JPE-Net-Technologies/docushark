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
    expect(shape('plain')).toMatchObject({ fill: LOOK.fill, strokeWidth: 0, stroke: DEFAULT_RECTANGLE.stroke });
  });

  it('gives text the colour, font and size of other text', () => {
    const text = (id: string, extra: object) => box(id, { type: 'text', text: id, stroke: null, strokeWidth: 0, ...extra });
    const heading = { fill: '#b91c1c', fontSize: 40, fontFamily: 'Georgia, serif' };
    useDocumentStore.getState().addShapes([text('heading', heading), text('note', { fill: 'auto', fontSize: 12, fontFamily: 'Arial' })]);
    paste('heading', 'note');
    expect(shape('note')).toMatchObject({ ...heading, text: 'note' });
  });

  it('adds nothing to undo when it changes nothing', () => {
    paste('liked', 'liked');
    const at = new Vec2(0, 0);
    for (const type of shapeRegistry.getRegisteredTypes().filter((type) => type !== 'group')) {
      const [first, second] = ['new', 'newer'].map((id) => shapeRegistry.getHandler(type).create(at, `${type}-${id}`));
      useDocumentStore.getState().addShapes([first!, second!]);
      paste(first!.id, second!.id);
      expect(useHistoryStore.getState().canUndo(), type).toBe(false);
    }
  });

  it('gives no fill as No fill, which Properties can still change', () => {
    useDocumentStore.getState().updateShape('liked', { fill: null });
    paste('liked', 'plain');
    expect(shape('plain')).toMatchObject({ fill: '', stroke: LOOK.stroke });
  });

  it("isn't taken from a shape that only shows its icon, nor given to text as an outline", () => {
    useDocumentStore.getState().addShapes([box('icon', { fill: '#0000ff', iconDisplayMode: 'icon-only' }), box('words', { type: 'text', fill: 'auto', stroke: null })]);
    paste('icon', 'liked');
    expect(shape('liked')).toMatchObject({ fill: LOOK.fill, stroke: LOOK.stroke, strokeWidth: LOOK.strokeWidth });
    paste('liked', 'words');
    expect(shape('words')).toMatchObject({ fill: 'auto', stroke: null });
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

  it('leaves a UML or ERD connector its ends and dashes, which say what it means', () => {
    const line = (id: string, extra: object) => ({ ...DEFAULT_CONNECTOR, id, type: 'connector', x: 0, y: 0, x2: 9, y2: 9, ...extra }) as Shape;
    const uml = { connectorType: 'uml-class', lineStyle: 'dashed', endArrow: false, endArrowStyle: 'none' };
    const olderErd = { connectorType: undefined, endCardinality: 'many', lineStyle: 'dashed', endArrow: false };
    useDocumentStore.getState().addShapes([line('uses', uml), line('has', olderErd), line('flow', { stroke: '#ff0000', lineStyle: 'solid', endArrow: true })]);
    paste('flow', 'uses', 'has');
    expect(shape('uses')).toMatchObject({ ...uml, stroke: '#ff0000' });
    expect(shape('has')).toMatchObject({ ...olderErd, stroke: '#ff0000' });
    useDocumentStore.getState().updateShape('uses', { stroke: '#00ff00' });
    paste('uses', 'flow');
    expect(shape('flow')).toMatchObject({ stroke: '#00ff00', lineStyle: 'solid', endArrow: true });
  });

  it('takes the arrowheads and dashes of a connector, and the arrowheads of a line', () => {
    const line = (id: string, extra: object) => ({ ...DEFAULT_CONNECTOR, id, type: 'connector', x: 0, y: 0, x2: 9, y2: 9, ...extra }) as Shape;
    const drawnByHand = { connectorType: undefined, startCardinality: 'none', endCardinality: 'none' }; // as the Connector tool writes them
    useDocumentStore.getState().addShapes([
      line('open', { ...drawnByHand, endArrow: true, endArrowStyle: 'open', startArrowStyle: 'diamond', startArrow: false, lineStyle: 'dashed' }),
      line('filled', { ...drawnByHand, endArrow: true, endArrowStyle: 'triangle' }),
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
    useDocumentStore.getState().addShapes([
      table('blue', { rowBackgroundColor: '#0000ff', attributePaddingVertical: 10, members: ['a'] }),
      table('grey', { rowSeparatorColor: '#777777', members: ['b'] }),
    ]);
    paste('blue', 'grey');
    // Not the padding: the entity is as high as its rows need.
    const { customProperties } = shape('grey') as unknown as { customProperties: object };
    expect(customProperties).toEqual({ rowBackgroundColor: '#0000ff', rowSeparatorColor: undefined, members: ['b'] });
  });

  it('includes the thickness of a pen stroke', () => {
    const stroke = (id: string, size: number) => box(id, { type: 'pen-stroke', stroke: null, strokeWidth: 0, customProperties: { size, points: [id] } });
    useDocumentStore.getState().addShapes([stroke('thick', 12), stroke('thin', 2)]);
    paste('thick', 'thin');
    expect(shape('thin')).toMatchObject({ customProperties: { size: 12, points: ['thin'] } });
  });

  it('gives a frame or a boundary no fill, which would hide what is in it, and takes none from it', () => {
    const at = new Vec2(0, 0);
    const hollow = shapeRegistry.getRegisteredTypes().filter((type) => !['line', 'connector', 'group'].includes(type) && shapeRegistry.getHandler(type).create(at, type).fill === null);
    expect(hollow).toEqual(expect.arrayContaining(['frame', 'actor', 'system-boundary', 'seq-fragment']));
    useDocumentStore.getState().addShapes(hollow.map((type) => shapeRegistry.getHandler(type).create(at, type)));
    paste('liked', ...hollow);
    expect(hollow.filter((type) => shape(type).fill !== null)).toEqual([]);
    expect(hollow.filter((type) => shape(type).stroke !== LOOK.stroke)).toEqual([]);
    expect(hollow.filter((type) => (shape(type) as RectangleShape).labelColor === LOOK.labelColor)).toEqual([]); // white, on the page
    for (const type of hollow) {
      paste(type, 'plain');
      expect(shape('plain').fill, type).toBe(DEFAULT_RECTANGLE.fill);
    }
    // Also one set to No fill, as Properties writes it.
    useDocumentStore.getState().updateShape('system-boundary', { fill: '' });
    paste('liked', 'system-boundary');
    expect(shape('system-boundary').fill).toBe('');
    // One that was given a fill has one to copy.
    useDocumentStore.getState().updateShape('frame', { fill: '#00ff00' });
    paste('frame', 'plain');
    expect(shape('plain').fill).toBe('#00ff00');
  });

  it('takes a text colour along only with the fill it reads on', () => {
    const make = (type: string, id: string, extra: object = {}) => ({ ...shapeRegistry.getHandler(type).create(new Vec2(0, 0), id), ...extra }) as RectangleShape;
    useDocumentStore.getState().addShapes([make('frame', 'titled'), make('activity-action', 'action', { labelColor: undefined }), make('rectangle', 'box')]);
    useDocumentStore.getState().addShape(box('captioned', { label: 'Below', labelOffsetY: 200, labelColor: '#111111' }));
    paste('liked', 'captioned'); // its label was moved off it
    expect(shape('captioned')).toMatchObject({ fill: LOOK.fill, labelColor: '#111111' });
    useDocumentStore.getState().addShape({ ...shape('line'), id: 'labelled', labelColor: '#7c3aed' } as Shape);
    paste('labelled', 'line');
    expect(shape('line')).toMatchObject({ labelColor: '#7c3aed' });
    const color = (id: string) => (shape(id) as RectangleShape).labelColor;
    useDocumentStore.getState().addShapes([
      make('uml-class', 'dark', { fill: '#111827', labelColor: '#ffffff' }),
      make('uml-class', 'light', { fill: '#ffffff', labelColor: '#111827' }),
      make('frame', 'red title', { labelColor: '#b91c1c' }),
      make('frame', 'other title'),
      box('older', { labelColor: undefined, stroke: '#b91c1c', strokeWidth: 0 }),
      box('target'),
    ]);
    paste('dark', 'light'); // its rows, without a label
    expect(color('light')).toBe('#ffffff');
    paste('red title', 'other title');
    expect(color('other title')).toBe('#b91c1c');
    paste('older', 'target'); // it writes in the colour of an outline that isn't drawn
    expect(color('target')).toBe('#b91c1c');
    const before = (shape('titled') as RectangleShape).labelColor;
    paste('liked', 'titled'); // its title is drawn above it, on the page
    expect((shape('titled') as RectangleShape).labelColor).toBe(before);
    useDocumentStore.getState().updateShape('action', { stroke: 'auto' });
    paste('action', 'box'); // it writes in black or white, whichever reads on its fill
    expect((shape('box') as RectangleShape).labelColor).toBe('auto');
  });

  it('makes no shape vanish, whatever it comes from', () => {
    const types = ['line', 'connector', 'text', ...shapeRegistry.getRegisteredTypes()].filter((type, at, all) => type !== 'group' && all.indexOf(type) === at);
    const made = (type: string, id: string): Shape => {
      const at = new Vec2(0, 0);
      return shapeRegistry.hasHandler(type) ? shapeRegistry.getHandler(type).create(at, id) : box(id, { type });
    };
    const inkOrLine = (type: string) => (['line', 'connector'].includes(type) ? 'line' : ['text', 'pen-stroke'].includes(type) ? 'ink' : 'body');
    const isSeen = ({ type, fill, stroke, strokeWidth }: Shape) => {
      const [filled, outlined] = [!!fill, !!stroke && strokeWidth > 0];
      const isOutlineOnly = inkOrLine(type) === 'line' || (inkOrLine(type) === 'body' && made(type, type).fill === null);
      return isOutlineOnly ? outlined : inkOrLine(type) === 'ink' ? filled : filled || outlined;
    };
    const unseen = { fill: null, stroke: null, strokeWidth: 0 }; // as a shape drawn only by its icon
    for (const from of types) {
      for (const extra of [{}, unseen, { fill: null }, { fill: '' }, { stroke: null }, { fill: '', strokeWidth: 0 }, { iconDisplayMode: 'icon-only' }]) {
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
