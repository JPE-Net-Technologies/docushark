/**
 * Exports include text a shape draws outside its box (a time event's
 * expression, a pin's name, a decision's input, a fork's join specification,
 * an action's conditions), so a note on a shape at a diagram's edge isn't cut
 * off. Under jsdom there's no canvas, so text is measured by the estimate the
 * handler falls back to: 0.6 of the size per character.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { shapeRegistry } from '../ShapeRegistry';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { activityDiagramShapes } from './activityDiagramShapes';
import { getExportBounds } from '../../utils/exportUtils';
import type { Box } from '../../math/Box';
import type { LibraryShape } from '../Shape';

beforeAll(() => {
  for (const d of activityDiagramShapes) {
    if (!shapeRegistry.hasHandler(d.type)) shapeRegistry.register(d.type, createLibraryShapeHandler(d), d.metadata);
  }
});

const definition = (type: string) => activityDiagramShapes.find((d) => d.type === type)!;
const make = (type: string, overrides: Record<string, unknown> = {}) =>
  ({ ...createLibraryShapeHandler(definition(type)).create(new Vec2(0, 0), 'x'), ...overrides }) as LibraryShape;
const exportBox = (shape: LibraryShape): Box =>
  getExportBounds({ shapes: { [shape.id]: shape }, shapeOrder: [shape.id], selectedIds: [] }, 'all')!;

const LONG = 'a fairly long note, much wider than its shape';

/** Each shape with notes, where they go, and the shape without them. */
const CASES = [
  { name: 'time event', type: 'activity-time-event', props: { timeExpression: LONG }, extra: {}, side: 'below' },
  { name: 'pin', type: 'activity-pin', props: { pinName: LONG }, extra: {}, side: 'below' },
  { name: 'decision', type: 'activity-decision', props: { decisionInput: LONG }, extra: {}, side: 'above' },
  { name: 'fork, horizontal', type: 'activity-fork-join', props: { joinSpec: LONG }, extra: {}, side: 'below' },
  { name: 'fork, vertical', type: 'activity-fork-join', props: { joinSpec: LONG }, extra: { width: 10, height: 120 }, side: 'right' },
  { name: 'action', type: 'activity-action', props: { precondition: LONG, postcondition: LONG }, extra: {}, side: 'both' },
] as const;

describe('exports include the notes beside a shape', () => {
  it.each(CASES)('$name: the frame reaches the note ($side)', ({ type, props, extra, side }) => {
    const plain = exportBox(make(type, { ...extra }));
    const noted = exportBox(make(type, { customProperties: props, ...extra }));
    // The note is far wider than the shape, so the frame widens or reaches out.
    expect(noted.width).toBeGreaterThan(plain.width);
    expect(noted.minX).toBeLessThanOrEqual(plain.minX);
    expect(noted.maxX).toBeGreaterThanOrEqual(plain.maxX);
    if (side === 'below' || side === 'both') expect(noted.maxY).toBeGreaterThan(plain.maxY);
    if (side === 'above' || side === 'both') expect(noted.minY).toBeLessThan(plain.minY);
    if (side === 'right') expect(noted.maxX - plain.maxX).toBeGreaterThan(LONG.length * 10 * 0.6 - 1);
  });

  it('a shape with no notes keeps its own bounds', () => {
    const shape = make('activity-time-event');
    const handler = shapeRegistry.getHandler(shape.type);
    expect(handler.getOutsideTextBounds?.(shape)).toBeNull();
    const box = exportBox(shape);
    const own = handler.getBounds(shape);
    expect([box.minX, box.minY, box.maxX, box.maxY]).toEqual([own.minX, own.minY, own.maxX, own.maxY]);
  });

  it('follows a rotated shape: a quarter turn swings the note below to its left', () => {
    const upright = make('activity-time-event', { customProperties: { timeExpression: LONG } });
    const turned = { ...upright, rotation: Math.PI / 2 } as LibraryShape;
    const handler = shapeRegistry.getHandler(upright.type);
    const below = handler.getOutsideTextBounds!(upright)!;
    const left = handler.getOutsideTextBounds!(turned)!;
    expect(below.minY).toBeGreaterThan(0);
    expect(left.maxX).toBeLessThan(0);
    // The note's length now runs up and down.
    expect(left.height).toBeCloseTo(below.width);
  });
});

describe('the notes drawn fit the box the export uses', () => {
  // The renderer and the box place notes through one function per shape; this
  // checks every note the renderer actually draws falls inside the box.
  it.each(CASES)('$name', ({ type, props, extra }) => {
    const shape = make(type, { customProperties: props, ...extra });
    const handler = shapeRegistry.getHandler(shape.type);
    const box = handler.getOutsideTextBounds!(shape)!;
    const drawn: Array<{ text: string; x: number; y: number; align: string; baseline: string; size: number }> = [];
    const state: Record<string, unknown> = {};
    const ctx = new Proxy(state, {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
        if (prop === 'getLineDash') return () => [];
        if (prop === 'fillText') {
          return (text: string, x: number, y: number) => {
            const size = Number(/(\d+(?:\.\d+)?)px/.exec(String(target['font']))?.[1] ?? 0);
            drawn.push({ text, x, y, size, align: String(target['textAlign']), baseline: String(target['textBaseline']) });
          };
        }
        return () => {};
      },
      set(target, prop: string, value) {
        target[prop] = value;
        return true;
      },
    }) as unknown as CanvasRenderingContext2D;
    handler.render(ctx, shape);
    const notes = drawn.filter((d) => d.text.includes(LONG));
    expect(notes.length).toBeGreaterThan(0);
    for (const note of notes) {
      const width = note.text.length * note.size * 0.6;
      const height = note.size * 1.25;
      const minX = note.align === 'center' ? note.x - width / 2 : note.x;
      const minY = note.baseline === 'top' ? note.y : note.baseline === 'bottom' ? note.y - height : note.y - height / 2;
      expect(minX).toBeGreaterThanOrEqual(box.minX - 0.001);
      expect(minY).toBeGreaterThanOrEqual(box.minY - 0.001);
      expect(minX + width).toBeLessThanOrEqual(box.maxX + 0.001);
      expect(minY + height).toBeLessThanOrEqual(box.maxY + 0.001);
    }
  });
});
