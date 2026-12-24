/**
 * Library thumbnails draw Automatic colours resolved (DSK-30), as the canvas
 * and the exports do. A handler draws the colour it's given, and a canvas
 * ignores "auto" and keeps its last colour, so an unresolved Automatic label
 * came out in its shape's own fill: invisible. New shapes all start with one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateReadyThumbnail, generateThumbnail } from './shapeSerializer';
import { rectangleHandler } from '../shapes/Rectangle';
import type { RectangleShape, Shape } from '../shapes/Shape';

afterEach(() => {
  vi.restoreAllMocks();
});

/** The shape the rectangle handler is asked to draw for a thumbnail of `shape`. */
function drawn(shape: RectangleShape): RectangleShape {
  vi.restoreAllMocks();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    { scale: () => {}, clearRect: () => {}, translate: () => {} } as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,');
  const render = vi.spyOn(rectangleHandler, 'render').mockImplementation(() => {});
  generateThumbnail([shape], { [shape.id]: shape as Shape }, 64);
  expect(render).toHaveBeenCalledTimes(1);
  return render.mock.calls[0]![1] as RectangleShape;
}

const rect = (overrides: Partial<RectangleShape>): RectangleShape => ({
  id: 'r', type: 'rectangle', x: 50, y: 40, width: 100, height: 80, rotation: 0, opacity: 1,
  locked: false, visible: true, fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
  label: 'API', ...overrides,
});

describe('library thumbnails resolve Automatic colours (DSK-30)', () => {
  it("draws an Automatic label in its fill's contrast", () => {
    expect(drawn(rect({ labelColor: 'auto', fill: '#111827' })).labelColor).toBe('#ffffff');
    expect(drawn(rect({ labelColor: 'auto' })).labelColor).toBe('#000000');
  });

  it('gives other Automatic colours the ink of a transparent export', () => {
    const out = drawn(rect({ fill: 'auto', stroke: 'auto' }));
    expect(out.fill).toBe('#000000');
    expect(out.stroke).toBe('#000000');
  });

  it('leaves concrete colours alone', () => {
    const shape = rect({ labelColor: '#123456' });
    expect(drawn(shape)).toEqual(shape);
  });
});

describe('a canvas that can’t be read back', () => {
  it('gives no preview, and doesn’t throw', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      { scale: () => {}, clearRect: () => {}, translate: () => {} } as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    });
    vi.spyOn(rectangleHandler, 'render').mockImplementation(() => {});
    expect(generateThumbnail([rect({})], { r: rect({}) as Shape }, 64)).toBe('');
  });
});

it('a group that lost its list of shapes has no preview, and saving it doesn’t fail for that', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    { scale: () => {}, clearRect: () => {}, translate: () => {} } as unknown as CanvasRenderingContext2D,
  );
  const broken = { ...rect({}), type: 'group' } as unknown as Shape;
  expect(await generateReadyThumbnail([broken], { r: broken }, 64)).toBe('');
  expect(warn).toHaveBeenCalled();
});
