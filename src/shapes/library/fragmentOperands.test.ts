/**
 * A fragment's operand can start at a given height (`offset`), so an imported
 * `alt` puts its divider between the messages its `else` separates. Without
 * one, the operands share the height evenly, as before.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { seqFragmentShape } from './sequenceDiagramShapes';
import type { LibraryShape } from '../Shape';

/** The y of each horizontal line the fragment draws across its width, from its top. */
function dividers(customProperties: Record<string, unknown>): number[] {
  const shape = {
    ...createLibraryShapeHandler(seqFragmentShape).create(new Vec2(0, 0), 'f'),
    x: 0, y: 0, width: 200, height: 200, customProperties,
  } as LibraryShape;
  const ys: number[] = [];
  let at: { x: number; y: number } | null = null;
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (t: string) => ({ width: t.length * 6 });
      if (prop === 'moveTo') return (x: number, y: number) => void (at = { x, y });
      if (prop === 'lineTo') {
        return (x: number, y: number) => {
          if (at && at.y === y && at.x === -100 && x === 100) ys.push(y + 100);
          at = { x, y };
        };
      }
      return () => {};
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  seqFragmentShape.customRender!(ctx, shape, {} as Path2D);
  return ys;
}

describe('fragment operands', () => {
  it('start where the import puts them', () => {
    expect(dividers({ fragmentType: 'alt', showDividers: true, operands: [{ condition: 'no', offset: 150 }] })).toEqual([150]);
  });

  it('share the height evenly without an offset', () => {
    const [divider] = dividers({ fragmentType: 'alt', showDividers: true, operands: [{ condition: 'no' }] });
    expect(divider).toBeGreaterThan(100);
    expect(divider).toBeLessThan(120);
  });
});
