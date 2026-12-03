/**
 * A frame's title, coloured Automatic, reads on the canvas (DSK-238): the
 * renderer looks for what's behind the title where the title is, above the
 * frame, not at the frame's centre, which the shapes it holds cover.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../shapes/registerBuiltInShapes';
import { Renderer } from './Renderer';
import { Camera } from './Camera';
import { shapeRegistry } from '../shapes/ShapeRegistry';
import { FRAME_TYPE } from '../shapes/library/frameShape';
import { Vec2 } from '../math/Vec2';
import type { RectangleShape, Shape } from '../shapes/Shape';

/** A canvas whose 2D context records the fill colour each piece of text was drawn in. */
function recordingCanvas() {
  const drawn: Array<{ text: string; colour: string }> = [];
  const ctx: Record<string, unknown> = {
    canvas: { width: 800, height: 600 },
    globalAlpha: 1, strokeStyle: '', fillStyle: '', lineWidth: 1, lineCap: 'butt', lineJoin: 'miter',
    font: '', textAlign: 'left', textBaseline: 'alphabetic', shadowColor: '', shadowBlur: 0,
    measureText: vi.fn().mockReturnValue({ width: 40, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3 }),
    fillText: vi.fn((text: string) => drawn.push({ text, colour: String(ctx['fillStyle']) })),
  };
  for (const name of [
    'save', 'restore', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'fill', 'closePath', 'arc', 'arcTo', 'rect',
    'ellipse', 'quadraticCurveTo', 'bezierCurveTo', 'setLineDash', 'clearRect', 'fillRect', 'strokeRect',
    'strokeText', 'translate', 'rotate', 'scale', 'setTransform', 'transform', 'clip', 'roundRect', 'drawImage',
  ]) {
    ctx[name] = vi.fn();
  }
  const canvas = {
    width: 800,
    height: 600,
    getContext: vi.fn().mockReturnValue(ctx),
    getBoundingClientRect: vi.fn().mockReturnValue({ left: 0, top: 0, width: 800, height: 600 }),
  } as unknown as HTMLCanvasElement;
  return { canvas, drawn };
}

const frame = { ...shapeRegistry.getHandler(FRAME_TYPE).create(new Vec2(0, 0), 'f'), width: 400, height: 240, label: 'Frame 1', labelColor: 'auto' } as Shape;
const light: RectangleShape = {
  id: 'light', type: 'rectangle', x: 0, y: 0, width: 160, height: 100, rotation: 0, opacity: 1, locked: false,
  visible: true, fill: '#fde68a', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
};

let renderer: Renderer | null = null;

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});

afterEach(() => {
  renderer?.destroy();
  renderer = null;
  vi.unstubAllGlobals();
});

describe("a frame's title on the canvas", () => {
  it("contrasts with the page under it, not with what the frame holds", () => {
    const { canvas, drawn } = recordingCanvas();
    const camera = new Camera();
    camera.setViewport(800, 600);
    renderer = new Renderer(canvas, camera, { showGrid: false, backgroundColor: '#060c17' });
    renderer.setShapes({ f: frame, light }, ['f', 'light']);
    renderer.renderNow();
    expect(drawn.find((d) => d.text === 'Frame 1')?.colour).toBe('#ffffff');
  });
});
