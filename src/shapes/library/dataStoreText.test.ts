/**
 * The data store's text clears its lip (Shape Library Quality Review, the
 * light-theme pass). The lip, the cylinder's top edge, runs 8px below the
 * top; the «datastore» keyword was drawn from 2px below it, and at the 11px
 * finding F gave keywords, the lip ran through the keyword's lower half.
 */
import { describe, expect, it } from 'vitest';
import { Vec2 } from '../../math/Vec2';
import { createLibraryShapeHandler } from './LibraryShapeHandler';
import { activityDiagramShapes } from './activityDiagramShapes';
import type { LibraryShape } from '../Shape';

const definition = activityDiagramShapes.find((d) => d.type === 'activity-datastore')!;

interface Drawn {
  /** Top and bottom of the text, from its baseline mode and font size. */
  top: number;
  bottom: number;
  text: string;
}

/** Draw a data store of `height` at the origin; returns its texts and the y of each horizontal line. */
function draw(height: number): { texts: Drawn[]; lines: number[] } {
  const texts: Drawn[] = [];
  const lines: number[] = [];
  let from: number | null = null;
  // Follow translations (the name is drawn in a box the label engine moves to).
  let ty = 0;
  const stack: number[] = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 6 });
      if (prop === 'getLineDash') return () => [];
      if (prop === 'save') return () => void stack.push(ty);
      if (prop === 'restore') return () => void (ty = stack.pop() ?? 0);
      if (prop === 'translate') return (_dx: number, dy: number) => void (ty += dy);
      if (prop === 'moveTo') return (_x: number, y: number) => void (from = y + ty);
      if (prop === 'lineTo') {
        return (_x: number, y: number) => {
          if (from === y + ty) lines.push(y + ty);
          from = y + ty;
        };
      }
      if (prop === 'fillText') {
        return (text: string, _x: number, y: number) => {
          const size = Number(/(\d+(?:\.\d+)?)px/.exec(String(target['font']))?.[1]);
          const top = (target['textBaseline'] === 'top' ? y : y - size / 2) + ty;
          texts.push({ text, top, bottom: top + size });
        };
      }
      return () => {};
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  const shape = {
    ...createLibraryShapeHandler(definition).create(new Vec2(0, 0), 'x'),
    x: 0,
    y: 0,
    height,
    label: 'Orders',
  } as LibraryShape;
  createLibraryShapeHandler(definition).render(ctx, shape);
  return { texts, lines };
}

describe("a data store's text clears its lip", () => {
  it.each([50, 40])('at %ipx tall: the keyword starts below the lip, the name below the keyword', (height) => {
    const { texts, lines } = draw(height);
    const lip = lines[0]!;
    const keyword = texts.find((t) => t.text === '«datastore»')!;
    const name = texts.find((t) => t.text === 'Orders')!;
    expect(lip).toBe(-height / 2 + 8);
    expect(keyword.top).toBeGreaterThan(lip);
    expect(name.top).toBeGreaterThanOrEqual(keyword.bottom);
    expect(name.bottom).toBeLessThanOrEqual(height / 2);
  });
});
