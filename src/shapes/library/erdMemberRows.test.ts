/**
 * An ERD entity's members fit its body (Shape Library Quality Review,
 * resizing and content). The member font was sized from the line alone, so
 * with the row padding the rows outgrew the body: at the default size a fourth
 * member wasn't drawn, and on a squeezed entity the row separators ran below
 * the box.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { entityMemberRows, erdShapes } from './erdShapes';
import type { LibraryShape } from '../Shape';

const MEMBERS = [
  { name: 'id', type: 'uuid', isPrimaryKey: true },
  { name: 'order_id', type: 'uuid' },
  { name: 'quantity', type: 'integer' },
  { name: 'unit_price', type: 'numeric(10,2)' },
];

/** Draw an entity of `type` at the origin; returns the member texts' y and the separators' y. */
function draw(type: string, size: { width?: number; height?: number } = {}) {
  const definition = erdShapes.find((d) => d.type === type)!;
  const handler = createLibraryShapeHandler(definition);
  const shape = {
    ...handler.create(new Vec2(0, 0), 'x'),
    x: 0,
    y: 0,
    ...size,
    customProperties: { members: MEMBERS },
  } as LibraryShape;
  const texts: Array<{ text: string; y: number; font: number }> = [];
  const separators: number[] = [];
  let from: { x: number; y: number } | null = null;
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
      if (prop === 'getLineDash') return () => [];
      if (prop === 'moveTo') return (x: number, y: number) => void (from = { x, y });
      if (prop === 'lineTo') {
        return (x: number, y: number) => {
          // A row separator: a horizontal line across nearly the whole body (a
          // primary key's underline is as wide as its text).
          if (from && from.y === y && Math.abs(x - from.x) > shape.width * 0.8) separators.push(y);
          from = { x, y };
        };
      }
      if (prop === 'fillText') {
        return (text: string, _x: number, y: number) =>
          void texts.push({ text, y, font: Number(/(\d+(?:\.\d+)?)px/.exec(String(target['font']))?.[1]) });
      }
      return () => {};
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  handler.render(ctx, shape);
  const members = texts.filter((t) => MEMBERS.some((m) => t.text.startsWith(`${m.name}:`)));
  return { shape, members, separators };
}

describe('entityMemberRows', () => {
  it('sizes the font so whole rows fit, padding included', () => {
    const { fontSize, lineHeight, shown } = entityMemberRows(57, 4, 2);
    expect(shown).toBe(4);
    expect(lineHeight).toBe(fontSize * 1.4 + 4);
    expect(4 * lineHeight).toBeLessThanOrEqual(57 + 1e-9);
  });

  it('keeps the font readable and leaves out the rows that still don\'t fit', () => {
    const { fontSize, lineHeight, shown } = entityMemberRows(20, 4, 2);
    expect(fontSize).toBe(6);
    expect(shown).toBe(Math.floor(20 / lineHeight));
    expect(shown).toBeLessThan(4);
  });

  it('keeps the 12px font while rows have room', () => {
    expect(entityMemberRows(200, 2, 2).fontSize).toBe(12);
  });
});

describe.each(['erd-entity', 'erd-weak-entity'])('%s draws its members inside its body', (type) => {
  it('draws all four members at the default size', () => {
    const { members } = draw(type);
    expect(members.map((m) => m.text.split(':')[0])).toEqual(MEMBERS.map((m) => m.name));
  });

  // The default size; squeezed so only one row fits; so that two of four fit;
  // and a weak entity short enough that its inner border decides a row.
  it.each([{}, { width: 80, height: 50 }, { width: 120, height: 60 }, { width: 130, height: 54 }])(
    'keeps every row and separator inside its body (%o)',
    (size) => {
      const { shape, members, separators } = draw(type, size);
      // The body ends 5px above the box's bottom, inside a weak entity's inner border (4px in).
      const bodyBottom = shape.height / 2 - 5 - (type === 'erd-weak-entity' ? 4 : 0);
      for (const m of members) {
        // A row is the line (×1.4) plus 2px of padding above and below; the text sits 0.1 font below its centre.
        const rowBottom = m.y - 0.1 * m.font + (m.font * 1.4 + 4) / 2;
        expect(rowBottom).toBeLessThanOrEqual(bodyBottom + 1e-6);
      }
      for (const y of separators) expect(y).toBeLessThan(bodyBottom);
      expect(separators.length).toBe(Math.max(0, members.length - 1));
    },
  );
});
