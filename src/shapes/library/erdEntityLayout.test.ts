/**
 * An entity's fit and its row anchors follow the rows it draws (DSK-300). The
 * fit gives every member a row at the full font and room for the longest one.
 * The anchors on each row (`attr-N-left`, `attr-N-right`) used the row math the
 * renderer had before its rows took the padding into account, so they sat
 * further above their rows the further down the list: a connector to the tenth
 * attribute met the box about 40px above it.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { erdShapes, type ERDEntityMember } from './erdShapes';
import { entityBodyHeight, entityHeaderHeight, entityMemberRows, fitEntityBox } from './erdEntityLayout';
import type { LibraryShape } from '../Shape';

const MEMBERS: ERDEntityMember[] = [
  { name: 'id', type: 'uuid', isPrimaryKey: true },
  { name: 'customer_id', type: 'uuid', isPrimaryKey: false },
  { name: 'placed_at', type: 'timestamp with time zone', isPrimaryKey: false },
  { name: 'status', type: 'order_status', isPrimaryKey: false },
  { name: 'total', type: 'numeric(12,2)', isPrimaryKey: false },
  { name: 'notes', type: '', isPrimaryKey: false },
];
const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...MEMBERS[i % MEMBERS.length]!, name: `col_${i}` }));
const definitionOf = (type: string) => erdShapes.find((d) => d.type === type)!;
/** 0.6 of the size per character, 0.7 in bold. */
const measure = (text: string, font: string) =>
  text.length * Number(/(\d+(?:\.\d+)?)px/.exec(font)![1]) * (font.includes('bold') ? 0.7 : 0.6);

function make(type: string, customProperties: Record<string, unknown>, size: { width: number; height: number }): LibraryShape {
  const made = createLibraryShapeHandler(definitionOf(type)).create(new Vec2(0, 0), 'e') as LibraryShape;
  return { ...made, x: 0, y: 0, ...size, customProperties };
}

/** The member texts `shape` draws, with their font size. */
function drawnMembers(shape: LibraryShape, members: ERDEntityMember[]) {
  const texts: Array<{ text: string; font: number }> = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
      if (prop === 'fillText') {
        return (text: string) => void texts.push({ text, font: Number(/(\d+(?:\.\d+)?)px/.exec(String(target['font']))![1]) });
      }
      return () => {};
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  definitionOf(shape.type).customRender!(ctx, shape, {} as Path2D);
  const lines = new Set(members.map((m) => (m.type ? `${m.name}: ${m.type}` : m.name)));
  return texts.filter((t) => lines.has(t.text));
}

describe.each([
  ['erd-entity', 0],
  ['erd-weak-entity', 4],
])('%s', (type, gap) => {
  it.each([1, 4, 12, 30])('fits %i members, every one at the full font', (count) => {
    for (const paddingV of [2, 6]) {
      const props = { entityTitle: 'Order', members: many(count), attributePaddingVertical: paddingV };
      const fit = fitEntityBox({ type, customProperties: props }, measure)!;
      const drawn = drawnMembers(make(type, props, fit), props.members);
      expect(drawn).toHaveLength(count);
      expect(drawn.every((t) => t.font === 12)).toBe(true);
      // And no taller than that: a pixel less and they no longer all fit at the full font.
      const short = drawnMembers(make(type, props, { ...fit, height: fit.height - 1 }), props.members);
      expect(short.length === count && short.every((t) => t.font === 12)).toBe(false);
    }
  });

  it('is wide enough for its longest row inside the padding, and for its title', () => {
    const props = { entityTitle: 'Order', members: MEMBERS, attributePaddingHorizontal: 10 };
    const longest = 'placed_at: timestamp with time zone'.length * 12 * 0.6;
    expect(fitEntityBox({ type, customProperties: props }, measure)!.width).toBe(Math.ceil(longest + 2 * 10 + 2 * gap));
    const titled = { entityTitle: 'customer_order_line_item_history', members: [] };
    expect(fitEntityBox({ type, customProperties: titled }, measure)!.width).toBe(
      Math.ceil('customer_order_line_item_history'.length * 14 * 0.7 + 20 + 2 * gap),
    );
  });

  it('puts each row anchor at the middle of its row', () => {
    for (const paddingV of [2, 6]) {
      const props = { members: many(12), attributePaddingVertical: paddingV };
      const size = fitEntityBox({ type, customProperties: props }, measure)!;
      const shape = make(type, props, size);
      const anchors = definitionOf(type).dynamicAnchors!(shape, size.width, size.height);
      const bodyTop = -size.height / 2 + entityHeaderHeight(size.height) + 5;
      const { lineHeight } = entityMemberRows(entityBodyHeight(size.height, gap > 0), 12, paddingV);
      for (let i = 0; i < 12; i++) {
        const middle = bodyTop + (i + 0.5) * lineHeight;
        for (const side of ['left', 'right']) {
          const anchor = anchors.find((a) => a.position === `attr-${i}-${side}`)!;
          expect(anchor.y(size.width, size.height)).toBeCloseTo(middle, 6);
        }
      }
    }
  });
});

it('fits no shape but an entity', () => {
  expect(fitEntityBox({ type: 'erd-relationship', customProperties: {} }, measure)).toBeNull();
});
