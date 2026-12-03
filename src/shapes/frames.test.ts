/**
 * Frames (DSK-238): what a frame holds is worked out from where shapes sit,
 * never stored. Inside means entirely inside; resizing only changes what's
 * inside; a frame inside another is a member like any shape, title included.
 * Only the title and the border take a click.
 */
import { describe, expect, it } from 'vitest';
import './registerBuiltInShapes';
import { shapeRegistry } from './ShapeRegistry';
import type { RectangleShape, Shape } from './Shape';
import { Vec2 } from '../math/Vec2';
import { frameContents, frameOf, isFrame, nextFrameName, placeBehindContents, withFrameContents } from './frames';
import { FRAME_TYPE, frameShape } from './library/frameShape';
import { buildBuiltinEntries } from '../ui/shapePicker/entries';
import { preResolveAutoColors } from '../engine/ContrastResolver';

const box = (id: string, x: number, y: number, size = 20, extra: Partial<RectangleShape> = {}): RectangleShape => ({
  id, type: 'rectangle', x, y, width: size, height: size, rotation: 0, opacity: 1, locked: false, visible: true,
  fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0, ...extra,
});

const frame = (id: string, x: number, y: number, width: number, height: number, label = 'Frame'): Shape =>
  ({ ...shapeRegistry.getHandler(FRAME_TYPE).create(new Vec2(x, y), id), width, height, label }) as Shape;

const page = (...shapes: Shape[]) => ({
  shapes: Object.fromEntries(shapes.map((s) => [s.id, s])) as Record<string, Shape>,
  order: shapes.map((s) => s.id),
});

describe('what a frame holds', () => {
  // A 200 × 100 frame at the origin: its area runs from (-100, -50) to (100, 50).
  const f = frame('f', 0, 0, 200, 100);

  it('is what lies entirely inside it, bottom first', () => {
    const { shapes, order } = page(box('in', 50, 0), f, box('also', -60, 20), box('edge', 95, 0), box('out', 300, 0));
    expect(frameContents(f, shapes, order)).toEqual(['in', 'also']);
  });

  it('changes when it is resized, with nothing moved', () => {
    const { shapes, order } = page(f, box('edge', 95, 0));
    expect(frameContents(f, shapes, order)).toEqual([]);
    const wider = { ...f, width: 240 } as Shape;
    expect(frameContents(wider, { ...shapes, f: wider }, order)).toEqual(['edge']);
    expect(shapes['edge']).toMatchObject({ x: 95, y: 0 });
  });

  it('takes in a frame inside it, title and all, with what that holds', () => {
    // The inner frame's area is (-50, -15) to (50, 35); its title sits above that, still inside.
    const inner = frame('inner', 0, 10, 100, 50);
    const { shapes, order } = page(f, inner, box('deep', 0, 15));
    expect(frameContents(f, shapes, order)).toEqual(['inner', 'deep']);
    expect(withFrameContents(['f'], shapes, order).sort()).toEqual(['deep', 'f', 'inner']);
  });

  it("leaves out a frame whose title sticks out above it", () => {
    // Its area fits, from y -45 to 5, but its title runs up past the outer frame's top.
    const high = frame('high', 0, -20, 100, 50);
    const { shapes, order } = page(f, high);
    expect(frameContents(f, shapes, order)).toEqual([]);
  });

  it("names a shape's innermost frame, or none", () => {
    const inner = frame('inner', 0, 10, 100, 50);
    const { shapes, order } = page(f, inner, box('deep', 0, 15), box('shallow', 80, -30), box('out', 300, 0));
    expect(frameOf('deep', shapes, order)).toBe('inner');
    expect(frameOf('shallow', shapes, order)).toBe('f');
    expect(frameOf('out', shapes, order)).toBeNull();
    expect(frameOf('inner', shapes, order)).toBe('f');
    // Whichever is stacked above the other.
    const under = page(inner, f, box('deep', 0, 15));
    expect(frameOf('deep', under.shapes, under.order)).toBe('inner');
  });

  it("is only a frame's: a system boundary holds shapes but doesn't carry them", () => {
    const boundary = { ...shapeRegistry.getHandler('system-boundary').create(new Vec2(0, 0), 'b'), width: 400, height: 400 } as Shape;
    const { shapes, order } = page(boundary, box('in', 0, 0));
    expect(isFrame(boundary)).toBe(false);
    expect(withFrameContents(['b'], shapes, order)).toEqual(['b']);
  });
});

describe('a new frame', () => {
  it('goes just behind the lowest shape it holds', () => {
    const f = frame('f', 0, 0, 200, 100);
    const { shapes, order } = page(box('out', 300, 0), box('a', 0, 0), box('b', 40, 0), f);
    expect(placeBehindContents(order, shapes, 'f')).toEqual(['out', 'f', 'a', 'b']);
  });

  it('stays where it is when it holds nothing', () => {
    const f = frame('f', 0, 0, 200, 100);
    const { shapes, order } = page(box('out', 300, 0), f);
    expect(placeBehindContents(order, shapes, 'f')).toEqual(['out', 'f']);
  });

  it('is titled one past the highest "Frame N" on the page', () => {
    expect(nextFrameName({})).toBe('Frame 1');
    const { shapes } = page(frame('a', 0, 0, 10, 10, 'Frame 1'), frame('b', 0, 0, 10, 10, 'Frame 5'), frame('c', 0, 0, 10, 10, 'Ideas'));
    expect(nextFrameName(shapes)).toBe('Frame 6');
  });
});

describe('where a frame takes a click', () => {
  // "Frame 1" at 14px measures 58.8 here (no canvas), so the title runs from x -100 to about -41.
  const f = frame('f', 0, 0, 200, 100, 'Frame 1');
  const hits = (x: number, y: number) => shapeRegistry.getHandler(FRAME_TYPE).hitTest(f, new Vec2(x, y));

  it('on its border', () => {
    expect(hits(100, 0)).toBe(true);
    expect(hits(-103, 20)).toBe(true);
    expect(hits(0, 52)).toBe(true);
  });

  it('not inside, where a drag selects what it holds', () => {
    expect(hits(0, 0)).toBe(false);
    expect(hits(90, 40)).toBe(false);
  });

  it('on its title, and not beside it', () => {
    expect(hits(-95, -62)).toBe(true);
    expect(hits(50, -62)).toBe(false);
  });

  it('opens the editor on its title, aligned as it is drawn', () => {
    const target = shapeRegistry.getHandler(FRAME_TYPE).getLabelEditTarget?.(f);
    expect(target).toMatchObject({ field: 'label', align: 'left' });
    expect(target!.worldRect.cy).toBeCloseTo(-50 - 6 - (14 * 1.2) / 2);
  });

  it('within bounds that take in the title', () => {
    const bounds = shapeRegistry.getHandler(FRAME_TYPE).getBounds(f);
    expect([bounds.minX, bounds.maxX, bounds.maxY]).toEqual([-100, 100, 50]);
    expect(bounds.minY).toBeCloseTo(-50 - 6 - 14 * 1.2);
  });
});

describe('in the shape picker', () => {
  it('is under Basic, and found by the words people use for it', () => {
    const [entry] = buildBuiltinEntries([frameShape.metadata]);
    expect(entry).toMatchObject({ id: FRAME_TYPE, name: 'Frame', category: 'basic' });
    for (const word of ['artboard', 'section', 'slide']) expect(entry!.keywords).toContain(word);
  });
});

describe("a frame's title, coloured Automatic", () => {
  const titleColour = (shapes: Record<string, Shape>, order: string[], page: string) =>
    (preResolveAutoColors(shapes, order, page)['f'] as { labelColor?: string }).labelColor;

  it("contrasts with what's under it, not with what the frame holds", () => {
    // A light shape covers the frame's centre; the title sits over the page.
    const f = { ...frame('f', 0, 0, 200, 100, 'Frame 1'), labelColor: 'auto' } as Shape;
    const { shapes, order } = page(f, box('light', 0, 0, 60, { fill: '#fde68a' }));
    expect(titleColour(shapes, order, '#060c17')).toBe('#ffffff');
    expect(titleColour(shapes, order, '#ffffff')).toBe('#000000');
  });

  it('contrasts with a shape under it', () => {
    const f = { ...frame('f', 0, 0, 200, 100, 'Frame 1'), labelColor: 'auto' } as Shape;
    const { shapes, order } = page(box('dark', -60, -64, 100, { fill: '#111827' }), f);
    expect(titleColour(shapes, order, '#ffffff')).toBe('#ffffff');
  });
});

