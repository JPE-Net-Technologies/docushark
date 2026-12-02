/**
 * Text a shape draws off its own fill reads where it sits (Shape Library
 * Quality Review, finding G; and the swimlane's text, left out of finding A).
 *
 * Since DSK-30 a new shape starts with an Automatic label colour, which
 * resolves for the label on the shape's fill. Four activity shapes also drew
 * text outside their fill in that colour, so on the dark theme it came out
 * black on the dark canvas.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { shapeRegistry } from '../ShapeRegistry';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { activityDiagramShapes } from './activityDiagramShapes';
import { sequenceDiagramShapes } from './sequenceDiagramShapes';
import {
  automaticLabelBehind,
  markAutomaticLabel,
  normalizeAutoColorsForExport,
  preResolveAutoColors,
} from '../../engine/ContrastResolver';
import { textColorBeside, textColorOn } from '../label/textColor';
import type { LibraryShape, Shape } from '../Shape';

const DARK = '#1e1e1e';
const LIGHT = '#ffffff';
const definition = (type: string) => activityDiagramShapes.find((d) => d.type === type)!;

beforeAll(() => {
  // The label rule asks the registry whether a label sits on its fill.
  for (const d of activityDiagramShapes) {
    if (!shapeRegistry.hasHandler(d.type)) shapeRegistry.register(d.type, createLibraryShapeHandler(d), d.metadata);
  }
});

/** A new shape of `type`, as the toolbar makes it, with `overrides`. */
function make(type: string, overrides: Record<string, unknown> = {}): LibraryShape {
  const shape = createLibraryShapeHandler(definition(type)).create(new Vec2(0, 0), 'x');
  return { ...shape, stroke: '#2c5282', ...overrides } as LibraryShape;
}

interface Op {
  op: 'fillText' | 'fillRect';
  text?: string;
  colour: string;
  /** fillText's maxWidth: a canvas squeezes the text to fit it. */
  maxWidth?: number | undefined;
}

/** Draw `shape`, recording each text and filled rectangle with its colour. */
function draw(shape: Shape): Op[] {
  const ops: Op[] = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') {
        return (text: string) => ({ width: text.length * 6, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 });
      }
      if (prop === 'getLineDash') return () => [];
      if (prop === 'fillText') {
        return (text: string, _x: number, _y: number, maxWidth?: number) =>
          void ops.push({ op: 'fillText', text, colour: String(target['fillStyle']), maxWidth });
      }
      if (prop === 'fillRect') return () => void ops.push({ op: 'fillRect', colour: String(target['fillStyle']) });
      return () => {};
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  createLibraryShapeHandler(definition(shape.type)).render(ctx, shape as LibraryShape);
  return ops;
}

/** Resolve the shape's Automatic colours on a page of `page`, as the canvas and exports do, then draw it. */
function drawOn(page: string, shape: LibraryShape): Op[] {
  return draw(preResolveAutoColors({ x: shape }, ['x'], page)['x']!);
}

/** The colour of the drawn text that contains `needle`. */
const colourOf = (ops: Op[], needle: string) => ops.find((o) => o.op === 'fillText' && o.text?.includes(needle))?.colour;

/** The shapes that draw text beside themselves, and that text. */
const BESIDE = [
  { type: 'activity-time-event', props: { timeExpression: 'after 5s' }, needle: 'after 5s' },
  { type: 'activity-pin', props: { pinName: 'order' }, needle: 'order' },
  { type: 'activity-decision', props: { decisionInput: 'stock check' }, needle: 'stock check' },
  { type: 'activity-fork-join', props: { joinSpec: 'A and B' }, needle: 'A and B' },
];

describe("text beside a shape reads against what's behind it (finding G)", () => {
  it.each(BESIDE)('$type: white on the dark canvas, black on a light one', ({ type, props, needle }) => {
    const shape = make(type, { customProperties: props });
    expect(shape.labelColor).toBe('auto');
    expect(colourOf(drawOn(DARK, shape), needle)).toBe('#ffffff');
    expect(colourOf(drawOn(LIGHT, shape), needle)).toBe('#000000');
  });

  it.each(BESIDE)('$type: a label colour of its own is kept', ({ type, props, needle }) => {
    const shape = make(type, { customProperties: props, labelColor: '#ff6600' });
    expect(colourOf(drawOn(DARK, shape), needle)).toBe('#ff6600');
  });

  it.each(BESIDE)('$type: with no label colour, the colour it had before', ({ type, props, needle }) => {
    const before = type === 'activity-fork-join' ? '#000000' : '#2c5282';
    const shape = make(type, { customProperties: props, labelColor: undefined });
    expect(colourOf(drawOn(DARK, shape), needle)).toBe(before);
  });

  it.each([...BESIDE.map((b) => b.type), 'activity-swimlane'])(
    "%s: with no text off its fill, doesn't look behind the shape",
    (type) => {
      // The look scans the shapes below and runs every frame (DSK-30), so only
      // text drawn off the fill may ask for it.
      let looks = 0;
      const resolved = { ...make(type), labelColor: '#000000' };
      markAutomaticLabel(resolved, () => {
        looks++;
        return '#ffffff';
      });
      draw(resolved);
      expect(looks).toBe(0);
    },
  );

  it("the decision's own label still reads on its fill", () => {
    const ops = drawOn(DARK, make('activity-decision', { label: 'OK', fill: '#4a90d9', customProperties: { decisionInput: 'stock check' } }));
    expect(colourOf(ops, 'OK')).toBe('#000000');
    expect(colourOf(ops, 'stock check')).toBe('#ffffff');
  });
});

describe("an action's conditions read against what's behind it", () => {
  // «precondition» above the action and «postcondition» below it, off its fill.
  const conditions = { precondition: 'paid', postcondition: 'shipped' };

  it('white on the dark canvas for an Automatic label colour; the name stays on its fill', () => {
    const ops = drawOn(DARK, make('activity-action', { label: 'Ship', fill: '#4a90d9', labelColor: 'auto', customProperties: conditions }));
    expect(colourOf(ops, '«precondition»')).toBe('#ffffff');
    expect(colourOf(ops, '«postcondition»')).toBe('#ffffff');
    expect(colourOf(ops, 'Ship')).toBe('#000000');
  });

  it('with no label colour, the outline as before; a label colour of its own is kept', () => {
    const none = drawOn(DARK, make('activity-action', { label: 'Ship', fill: '#4a90d9', customProperties: conditions }));
    expect(colourOf(none, '«precondition»')).toBe('#2c5282');
    expect(colourOf(none, '«postcondition»')).toBe('#2c5282');
    expect(colourOf(none, 'Ship')).toBe('#000000');
    const own = drawOn(DARK, make('activity-action', { label: 'Ship', fill: '#4a90d9', labelColor: '#ff6600', customProperties: conditions }));
    expect(colourOf(own, '«postcondition»')).toBe('#ff6600');
  });

  it("without conditions, doesn't look behind the shape", () => {
    let looks = 0;
    const resolved = { ...make('activity-action', { label: 'Ship' }), labelColor: '#000000' };
    markAutomaticLabel(resolved, () => {
      looks++;
      return '#ffffff';
    });
    draw(resolved);
    expect(looks).toBe(0);
  });
});

describe('text beside a shape keeps its natural width', () => {
  // A canvas squeezes text to fit fillText's maxWidth. Beside a shape there's
  // no box to fit, so a long note came out with condensed glyphs.
  const long = 'a fairly long note for this shape';
  it.each([
    { name: 'time event', type: 'activity-time-event', props: { timeExpression: long }, extra: {} },
    { name: 'pin', type: 'activity-pin', props: { pinName: long }, extra: {} },
    { name: 'decision', type: 'activity-decision', props: { decisionInput: long }, extra: {} },
    { name: 'fork, horizontal', type: 'activity-fork-join', props: { joinSpec: long }, extra: {} },
    { name: 'fork, vertical', type: 'activity-fork-join', props: { joinSpec: long }, extra: { width: 10, height: 120 } },
    { name: 'action', type: 'activity-action', props: { precondition: long, postcondition: long }, extra: {} },
  ])('$name: drawn without a width limit', ({ type, props, extra }) => {
    const notes = draw(make(type, { customProperties: props, ...extra })).filter(
      (o) => o.op === 'fillText' && o.text?.includes(long),
    );
    expect(notes.length).toBeGreaterThan(0);
    for (const note of notes) expect(note.maxWidth).toBeUndefined();
  });
});

describe("a swimlane's text reads on the band it sits on", () => {
  const swimlane = (overrides: Record<string, unknown> = {}) => drawOn(DARK, make('activity-swimlane', overrides));

  it("lane names take the header band's contrast: black on the default grey, white on a dark band", () => {
    expect(colourOf(swimlane(), 'Lane 1')).toBe('#000000');
    expect(colourOf(swimlane(), 'Lane 2')).toBe('#000000');
    expect(colourOf(swimlane({ customProperties: { headerBackground: '#1f2937' } }), 'Lane 1')).toBe('#ffffff');
  });

  it("an Automatic label colour resolves against the band, not what's behind the shape", () => {
    // Behind the shape is the dark canvas, whose colour is white: white on the grey band.
    expect(colourOf(swimlane({ labelColor: 'auto' }), 'Lane 1')).toBe('#000000');
  });

  it('a label colour of its own is kept', () => {
    expect(colourOf(swimlane({ labelColor: '#ff6600' }), 'Lane 1')).toBe('#ff6600');
  });

  it.each(['horizontal', 'vertical'])('«external» is drawn after the bands that covered it (%s lanes)', (orientation) => {
    const ops = swimlane({ customProperties: { partitionType: 'external', orientation, laneColors: ['#1f2937'] } });
    const at = ops.findIndex((o) => o.text === '«external»');
    expect(at).toBeGreaterThan(-1);
    expect(ops.slice(at + 1).some((o) => o.op === 'fillRect')).toBe(false);
    // On the grey header row; on the first lane (dark here) when the header is a column.
    expect(ops[at]!.colour).toBe(orientation === 'horizontal' ? '#000000' : '#ffffff');
  });
});

describe("a sequence fragment's operator reads on its tab", () => {
  it('an Automatic text colour contrasts with the tab, not with what is behind the open frame', () => {
    const fragment = sequenceDiagramShapes.find((d) => d.type === 'seq-fragment')!;
    const handler = createLibraryShapeHandler(fragment);
    const shape = { ...handler.create(new Vec2(0, 0), 'f'), fill: null, labelColor: '#ffffff' } as LibraryShape;
    // Resolved on the dark canvas: the colour behind the frame is white, the tab is light grey.
    markAutomaticLabel(shape, () => '#ffffff');
    const ops: string[] = [];
    const state: Record<string, unknown> = {};
    const ctx = new Proxy(state, {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
        if (prop === 'getLineDash') return () => [];
        if (prop === 'fillText') return (text: string) => void ops.push(`${text}=${String(target['fillStyle'])}`);
        return () => {};
      },
      set(target, prop: string, value) {
        target[prop] = value;
        return true;
      },
    }) as unknown as CanvasRenderingContext2D;
    handler.render(ctx, shape);
    expect(ops.find((o) => /^[A-Z]+=/.test(o))).toMatch(/=#000000$/);
  });
});

describe('the Automatic-label mark the resolvers leave', () => {
  it("is read only when text off the fill asks for it, so the look behind stays lazy", () => {
    let looks = 0;
    const resolved = { labelColor: '#000000' };
    markAutomaticLabel(resolved, () => {
      looks++;
      return '#ffffff';
    });
    expect(looks).toBe(0);
    expect(textColorOn(resolved, '#e0e0e0')).toBe('#000000');
    expect(looks).toBe(0);
    expect(textColorBeside(resolved, '#2c5282')).toBe('#ffffff');
    expect(looks).toBe(1);
  });

  it("textColorOn falls back to what's behind for an Automatic colour on a see-through band", () => {
    const resolved = { labelColor: '#000000' };
    markAutomaticLabel(resolved, () => '#ffffff');
    expect(textColorOn(resolved, 'rgba(0, 0, 0, 0.1)')).toBe('#ffffff');
    expect(textColorOn(resolved, null)).toBe('#ffffff');
  });

  it('marks only a label colour that was Automatic', () => {
    const page = { x: make('activity-time-event') };
    expect(automaticLabelBehind(preResolveAutoColors(page, ['x'], DARK)['x']!)).toBeDefined();
    const own = { x: make('activity-time-event', { labelColor: '#ff6600' }) };
    expect(automaticLabelBehind(preResolveAutoColors(own, ['x'], DARK)['x']!)).toBeUndefined();
    const none = { x: make('activity-time-event', { labelColor: undefined }) };
    expect(automaticLabelBehind(preResolveAutoColors(none, ['x'], DARK)['x']!)).toBeUndefined();
  });

  it("the export's flat ink is what's behind, where it resolves the label itself", () => {
    const out = normalizeAutoColorsForExport({ x: make('activity-time-event') }, '#ffffff');
    expect(automaticLabelBehind(out['x']!)?.()).toBe('#ffffff');
  });
});
