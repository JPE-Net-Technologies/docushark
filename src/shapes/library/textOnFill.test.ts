/**
 * Text that custom-drawn shapes put on their own fill reads against that fill
 * (Shape Library Quality Review, finding A). UML classes, ERD entities,
 * activity actions and the like drew their text in the outline's colour:
 * dark blue on the default blue, about 2.4:1.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createShapeHandler } from './LibraryShapeHandler';
import { umlClassShapes } from './umlClassShapes';
import { erdShapes } from './erdShapes';
import { activityDiagramShapes } from './activityDiagramShapes';
import { sequenceDiagramShapes } from './sequenceDiagramShapes';
import { textColorOn } from '../label/textColor';
import type { LibraryShape } from '../Shape';
import type { LibraryShapeDefinition } from './ShapeLibraryTypes';

const all: LibraryShapeDefinition[] = [...umlClassShapes, ...erdShapes, ...activityDiagramShapes, ...sequenceDiagramShapes];
const definition = (type: string) => all.find((d) => d.type === type)!;

/** Shapes whose own text sits on their fill. */
const ON_FILL = [
  'uml-class', 'uml-interface', 'uml-abstract-class', 'uml-enum',
  'erd-entity', 'erd-weak-entity',
  'activity-action', 'activity-send-signal', 'activity-receive-signal', 'activity-object',
  'activity-datastore', 'activity-buffer', 'activity-parameter',
  'seq-lifeline', 'seq-state-invariant', 'seq-continuation', 'seq-time-constraint',
];

/** Some text for every kind, so each renderer draws something. */
const TEXT = {
  label: 'Name',
  customProperties: {
    className: 'Order', attributes: [{ name: 'id: int', visibility: '+' }], methods: [{ name: 'total()', visibility: '+' }],
    stereotype: 'entity', constraint: 'x > 0', continuationLabel: 'next', label: 'Name',
  },
};

/** The fill colour in force at each `fillText`, rendering a new `type` with `overrides`. */
function textColours(type: string, overrides: Partial<LibraryShape> & Record<string, unknown> = {}): string[] {
  const handler = createShapeHandler(definition(type));
  const shape = { ...handler.create(new Vec2(0, 0), 'x'), ...TEXT, stroke: '#2c5282', ...overrides } as LibraryShape;
  const colours: string[] = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 });
      if (prop === 'getLineDash') return () => [];
      if (prop === 'fillText') return () => void colours.push(String(target['fillStyle']));
      return () => {};
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  handler.render(ctx, shape);
  return colours;
}

describe('text on a custom-drawn shape reads against its fill', () => {
  it.each(ON_FILL)('%s: black on the default blue, white on a dark fill', (type) => {
    const onBlue = textColours(type, { fill: '#4a90d9' });
    expect(onBlue.length).toBeGreaterThan(0);
    expect(new Set(onBlue)).toEqual(new Set(['#000000']));
    expect(new Set(textColours(type, { fill: '#111827' }))).toEqual(new Set(['#ffffff']));
  });

  it.each(ON_FILL)('%s: a label colour of its own wins', (type) => {
    expect(new Set(textColours(type, { fill: '#111827', labelColor: '#ff6600' }))).toEqual(new Set(['#ff6600']));
  });

  it.each(ON_FILL)('%s: an Automatic label colour resolves against the fill', (type) => {
    const handler = createShapeHandler(definition(type));
    expect(handler.labelOnFill?.(handler.create(new Vec2(0, 0), 'x'))).toBe(true);
  });

  it("text beside a shape keeps the outline's colour: a person actor's name", () => {
    expect(new Set(textColours('seq-actor', { fill: '#111827', label: 'User' }))).toEqual(new Set(['#2c5282']));
  });
});

describe('textColorOn', () => {
  it('falls back to the outline with no fill, a see-through fill or a faint shape', () => {
    expect(textColorOn({ stroke: '#2c5282' }, null)).toBe('#2c5282');
    expect(textColorOn({ stroke: '#2c5282' }, 'rgba(17, 24, 39, 0.2)')).toBe('#2c5282');
    expect(textColorOn({ stroke: '#2c5282', opacity: 0.3 }, '#111827')).toBe('#2c5282');
    expect(textColorOn({ stroke: 'auto' }, null)).toBe('#000000');
  });
});
