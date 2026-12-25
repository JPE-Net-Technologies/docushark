/**
 * A diagram in the writing with more equations than it waits for at first,
 * beside a canvas with its own. The export and what keeps the labels' pictures
 * are the real ones. Making a picture takes a while here, one after another, as
 * on a page's only thread, and nothing is really drawn.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { EquationPicture, SetEquation } from '../utils/equationPicture';

const h = vi.hoisted(() => ({ made: 0, msEach: 0, last: Promise.resolve() as Promise<unknown> }));
vi.mock('../utils/equationPicture', async (original) => ({
  ...(await original<typeof import('../utils/equationPicture')>()),
  setEquation: async (latex: string) => ({ html: latex }) as SetEquation,
  equationPicture: ({ html }: SetEquation) => {
    if (html === 'never') return new Promise(() => {});
    const making = h.last.then(() => new Promise((resolve) => setTimeout(resolve, h.msEach)));
    h.last = making;
    return making.then(() => {
      h.made++;
      return { image: {}, width: 2, ascent: 1, depth: 0, pictureWidth: 3, pictureHeight: 2, aside: 0.5, baseline: 1.5 } as EquationPicture;
    });
  },
}));

import '../shapes/Group';
import '../shapes/Rectangle';
import { DEFAULT_RECTANGLE, type GroupShape, type Shape } from '../shapes/Shape';
import type { GroupSource } from '../store/diagramSources';
import { labelEquation, onEquationReady } from '../utils/equationLabel';
import { useGroupImage } from './useGroupImage';

const base = { rotation: 0, opacity: 1, locked: false, visible: true };
function diagram(labels: string[]): GroupSource {
  const childIds = labels.map((_, i) => `s${i}`);
  const group = { ...base, id: 'g', type: 'group', x: 0, y: 0, childIds } as unknown as GroupShape;
  const shapes: Record<string, Shape> = { g: group };
  labels.forEach((label, i) => {
    shapes[`s${i}`] = { ...DEFAULT_RECTANGLE, ...base, id: `s${i}`, type: 'rectangle', x: 100 * i, y: 0, width: 80, height: 40, label } as unknown as Shape;
  });
  return { pageId: 'p', group, shapes, shapeOrder: ['g'], selectedIds: ['g'] };
}
const names = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name}_{${i}}`);

/** How many equations each finished drawing shows. */
let drawings: number[];
let unsubscribe = () => {};
/** In small steps: React takes in what changed at the end of each. */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 50) await act(() => vi.advanceTimersByTimeAsync(Math.min(left, 50)));
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(h, { made: 0, last: Promise.resolve() });
  drawings = [];
  let shown = 0;
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:url', revokeObjectURL: () => {} }));
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) => {
      if (key in target) return target[key];
      if (key === 'measureText') return () => ({ width: 10 });
      if (key === 'clearRect') return () => void (shown = 0);
      if (key === 'drawImage') return () => void shown++;
      return () => {};
    },
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => {
    drawings.push(shown);
    done(new Blob(['png']));
  });
});

afterEach(async () => {
  unsubscribe();
  cleanup();
  // Drawings take turns: one left half done would keep the next test's waiting.
  await vi.advanceTimersByTimeAsync(10_000);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('has them all in the end, though the canvas needs the room for its own, and is then left alone', async () => {
  h.msEach = 40;
  const drawCanvas = () => names('canvas', 60).forEach((latex) => labelEquation(latex, '#000000'));
  unsubscribe = onEquationReady(() => setTimeout(drawCanvas, 16));
  drawCanvas();
  const source = diagram(names('=diagram', 60));
  renderHook(() => useGroupImage(source));
  await pass(20_000);
  expect(drawings[drawings.length - 1]).toBe(60);
  const made = h.made;
  await pass(20_000);
  expect(h.made, 'nothing is made again').toBe(made);
});

it('is drawn as soon after a change as at first, however long it waited before', async () => {
  h.msEach = 600;
  const [before, after] = [diagram(['=never', '=late']), diagram(['=never', '=late', 'new'])];
  const { rerender } = renderHook(({ source }) => useGroupImage(source), { initialProps: { source: before } });
  await pass(550);
  expect(drawings, 'without the one still to come').toEqual([0]);
  await pass(1500);
  expect(drawings, 'the second time it waits longer').toEqual([0]);
  await pass(1000);
  expect(drawings).toEqual([0, 1]);
  rerender({ source: after });
  await pass(550);
  expect(drawings).toEqual([0, 1, 1]);
});
