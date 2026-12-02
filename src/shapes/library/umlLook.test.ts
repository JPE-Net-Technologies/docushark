/**
 * How new UML and ERD shapes look (decided 2026-12-02): a near-white body with
 * a slate outline; marks and frames with no fill and an Automatic outline; and
 * flowcharts keep the blue. Stereotypes are never smaller than the member text
 * (Shape Library Quality Review, finding F).
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { umlClassShapes } from './umlClassShapes';
import { erdShapes } from './erdShapes';
import { activityDiagramShapes } from './activityDiagramShapes';
import { sequenceDiagramShapes } from './sequenceDiagramShapes';
import { umlUseCaseShapes } from './umlUseCaseShapes';
import { flowchartShapes } from './flowchartShapes';
import { UML_BODY, UML_GLYPH } from './umlLook';
import { preResolveAutoColors } from '../../engine/ContrastResolver';
import { DEFAULT_LIBRARY_SHAPE, type LibraryShape } from '../Shape';
import type { LibraryShapeDefinition } from './ShapeLibraryTypes';

const UML: LibraryShapeDefinition[] = [
  ...umlClassShapes, ...erdShapes, ...activityDiagramShapes, ...sequenceDiagramShapes, ...umlUseCaseShapes,
];
const definition = (type: string) => UML.find((d) => d.type === type)!;
const fresh = (d: LibraryShapeDefinition, overrides: Record<string, unknown> = {}) =>
  ({ ...createLibraryShapeHandler(d).create(new Vec2(0, 0), 'x'), ...overrides }) as LibraryShape;

/** Marks and frames, drawn by their outline so they read on either theme. */
const GLYPHS = new Set([
  'activity-initial', 'activity-final', 'activity-flow-final', 'activity-fork-join',
  'activity-expansion', 'activity-interruptible',
  'seq-fragment', 'seq-destruction', 'seq-coregion',
  'actor', 'system-boundary', 'include-relation', 'extend-relation',
]);
/**
 * A light body with an Automatic outline: the sequence actor (a stick figure, or
 * a box) and the lifeline, whose dashed line runs over the canvas.
 */
const LIGHT_AUTO = new Set(['seq-actor', 'seq-lifeline']);
const BODIES = UML.filter((d) => !GLYPHS.has(d.type) && !LIGHT_AUTO.has(d.type));

describe('new UML and ERD shapes start light', () => {
  it('uses the decided colours', () => {
    expect(UML_BODY).toEqual({ defaultFill: '#f8fafc', defaultStroke: '#334155' });
    expect(UML_GLYPH).toEqual({ defaultFill: null, defaultStroke: 'auto' });
  });

  it.each(BODIES.map((d) => [d.type, d] as const))('%s: a near-white body with a slate outline', (_type, d) => {
    const s = fresh(d);
    expect(s.fill).toBe(UML_BODY.defaultFill);
    expect(s.stroke).toBe(UML_BODY.defaultStroke);
  });

  it.each(UML.filter((d) => GLYPHS.has(d.type)).map((d) => [d.type, d] as const))(
    '%s: no fill and an Automatic outline',
    (_type, d) => {
      const s = fresh(d);
      expect(s.fill).toBe(UML_GLYPH.defaultFill);
      expect(s.stroke).toBe(UML_GLYPH.defaultStroke);
    },
  );

  it.each([...LIGHT_AUTO])('%s: a light body and an Automatic outline', (type) => {
    const s = fresh(definition(type));
    expect(s.fill).toBe(UML_BODY.defaultFill);
    expect(s.stroke).toBe('auto');
  });

  it('every UML and ERD shape chooses its fill: none inherits the blue', () => {
    for (const d of UML) expect(d.defaultFill, d.type).not.toBeUndefined();
  });

  it('flowcharts keep the blue', () => {
    expect(flowchartShapes.length).toBeGreaterThan(0);
    for (const d of flowchartShapes) {
      const s = fresh(d);
      expect(s.fill, d.type).toBe(DEFAULT_LIBRARY_SHAPE.fill);
      expect(s.stroke, d.type).toBe(DEFAULT_LIBRARY_SHAPE.stroke);
    }
  });

  it("the initial node's dot is black on a light page and white on a dark one", () => {
    const dot = (page: string) => {
      const shape = preResolveAutoColors({ x: fresh(definition('activity-initial')) }, ['x'], page)['x']!;
      const fills: string[] = [];
      const state: Record<string, unknown> = {};
      const ctx = new Proxy(state, {
        get(target, prop: string) {
          if (prop in target) return target[prop];
          if (prop === 'fill') return () => void fills.push(String(target['fillStyle']));
          return () => {};
        },
        set(target, prop: string, value) {
          target[prop] = value;
          return true;
        },
      }) as unknown as CanvasRenderingContext2D;
      createLibraryShapeHandler(definition('activity-initial')).render(ctx, shape as LibraryShape);
      return fills;
    };
    expect(dot('#ffffff')).toContain('#000000');
    expect(dot('#1e1e1e')).toContain('#ffffff');
  });
});

/** The font size in px in force at each text the shape draws. */
function textSizes(type: string, customProperties: Record<string, unknown>): Map<string, number> {
  const sizes = new Map<string, number>();
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
      if (prop === 'getLineDash') return () => [];
      if (prop === 'fillText') {
        return (text: string) => {
          const px = /(\d+(?:\.\d+)?)px/.exec(String(target['font']));
          sizes.set(text, px ? Number(px[1]) : NaN);
        };
      }
      return () => {};
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  createLibraryShapeHandler(definition(type)).render(ctx, fresh(definition(type), { customProperties }));
  return sizes;
}

describe('stereotypes are as large as the member text (finding F)', () => {
  const members = {
    className: 'Order',
    stereotype: 'entity',
    attributes: [{ name: 'id: int', visibility: '+' }],
    methods: [{ name: 'total()', visibility: '+' }],
    values: ['OPEN', 'CLOSED'],
  };

  it.each([
    ['uml-class', '«entity»', '+ id: int'],
    ['uml-interface', '«interface»', '+ total()'],
    ['uml-abstract-class', '«abstract»', '+ id: int'],
    ['uml-enum', '«enumeration»', 'OPEN'],
  ])('%s: %s is no smaller than its members', (type, keyword, member) => {
    const sizes = textSizes(type, members);
    const stereotype = sizes.get(keyword);
    const memberSize = [...sizes].find(([text]) => text.includes(member.replace(/^\+ /, '')))?.[1];
    expect(stereotype).toBeDefined();
    expect(memberSize).toBeDefined();
    expect(stereotype!).toBeGreaterThanOrEqual(memberSize!);
    expect(stereotype!).toBeGreaterThanOrEqual(11);
  });

  it.each([
    ['activity-datastore', '«datastore»'],
    ['activity-buffer', '«centralBuffer»'],
    ['activity-expansion', '«parallel»'],
  ])('%s: %s at 11 px', (type, keyword) => {
    expect(textSizes(type, {}).get(keyword)).toBe(11);
  });
});
