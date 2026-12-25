import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Renderer, RendererOptions, scaleHandleSize } from './Renderer';
import { Camera } from './Camera';
import { notifyFontLoad } from '../fonts/fontLoader';
import { setCurrentDocumentFont } from '../fonts/currentDocumentFont';
import { DEFAULT_DOCUMENT_FONT } from '../fonts/catalogue';
import { measureWith } from '../shapes/label/measureCache';
import { device } from '../platform/device';
import { refreshAdaptiveBudget } from '../platform/adaptiveBudget';
import { Vec2 } from '../math/Vec2';
import { automaticLabelBehind } from './ContrastResolver';
import { AGENT_FADE_STEP_MS, AGENT_HIGHLIGHT_MS } from './agentHighlights';
import type { ConnectorShape, Shape } from '../shapes/Shape';
// Register the connector handler (self-registers on import) for the JP-353 test.
import { connectorHandler } from '../shapes/Connector';
import '../shapes/Rectangle';

/** Who waits to hear that a label's equation is ready. */
const equationListeners = vi.hoisted(() => new Set<() => void>());
vi.mock('../utils/equationLabel', async (original) => ({
  ...(await original<typeof import('../utils/equationLabel')>()),
  onEquationReady: (listener: () => void) => {
    equationListeners.add(listener);
    return () => equationListeners.delete(listener);
  },
}));

/**
 * Create a mock canvas element with a mock 2D context.
 */
function createMockCanvas(width = 800, height = 600): HTMLCanvasElement {
  const ctx = {
    canvas: { width, height },
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: '',
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    transform: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
  };

  const canvas = {
    width,
    height,
    getContext: vi.fn().mockReturnValue(ctx),
    getBoundingClientRect: vi.fn().mockReturnValue({
      left: 0,
      top: 0,
      width,
      height,
    }),
  } as unknown as HTMLCanvasElement;

  return canvas;
}

/**
 * Get the mock context from a mock canvas.
 */
function getMockContext(canvas: HTMLCanvasElement) {
  return canvas.getContext('2d') as unknown as {
    fillStyle: string;
    strokeStyle: string;
    lineWidth: number;
    font: string;
    textBaseline: string;
    fillRect: ReturnType<typeof vi.fn>;
    clearRect: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
    setTransform: ReturnType<typeof vi.fn>;
    transform: ReturnType<typeof vi.fn>;
    beginPath: ReturnType<typeof vi.fn>;
    moveTo: ReturnType<typeof vi.fn>;
    lineTo: ReturnType<typeof vi.fn>;
    stroke: ReturnType<typeof vi.fn>;
    fillText: ReturnType<typeof vi.fn>;
  };
}

/**
 * Every Renderer a test makes, destroyed in the afterEach below.
 *
 * A Renderer subscribes to process-wide notifications (a font arriving, the
 * document font changing, icon and thumbnail loads) and drops them only in
 * `destroy()`. One left alive answers a later test's notification by asking for
 * a frame. That frame ran on jsdom's real timer, and could fire after Vitest
 * had reset the file's mocks, when the JP-353 canvas's `measureText` returns
 * undefined: CI's intermittent "reading 'width'" uncaught exception.
 */
const liveRenderers: Renderer[] = [];

/** Make a Renderer that is destroyed when the test ends. Every Renderer here comes from this. */
function createRenderer(
  canvas: HTMLCanvasElement,
  camera: Camera,
  options?: RendererOptions
): Renderer {
  const renderer = new Renderer(canvas, camera, options);
  liveRenderers.push(renderer);
  return renderer;
}

// Animation frames run only when a test flushes them (`flushRaf`), never from
// jsdom's 60 Hz timer, which keeps running after the test that asked for one.
let originalRaf: typeof globalThis.requestAnimationFrame;
let originalCaf: typeof globalThis.cancelAnimationFrame;
let rafCallbacks: Map<number, FrameRequestCallback>;
let rafId: number;

beforeEach(() => {
  rafCallbacks = new Map();
  rafId = 0;
  originalRaf = globalThis.requestAnimationFrame;
  originalCaf = globalThis.cancelAnimationFrame;

  globalThis.requestAnimationFrame = vi.fn((callback) => {
    const id = ++rafId;
    rafCallbacks.set(id, callback);
    return id;
  });

  globalThis.cancelAnimationFrame = vi.fn((id) => {
    rafCallbacks.delete(id);
  });
});

afterEach(() => {
  try {
    // Destroy while the mock is still installed, so a pending frame is
    // cancelled where it was requested.
    for (const renderer of liveRenderers.splice(0)) renderer.destroy();

    // A Renderer made without createRenderer is still subscribed: if it asks
    // for a frame here, fail its own test rather than leak that frame.
    const requested = vi.mocked(globalThis.requestAnimationFrame).mock.calls.length;
    notifyFontLoad();
    expect(
      vi.mocked(globalThis.requestAnimationFrame).mock.calls.length,
      'a Renderer outlived its test: make it with createRenderer'
    ).toBe(requested);
  } finally {
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCaf;
  }
});

/**
 * Execute all pending animation frame callbacks.
 */
function flushRaf(timestamp = 16.67): void {
  const callbacks = Array.from(rafCallbacks.values());
  rafCallbacks.clear();
  for (const cb of callbacks) {
    cb(timestamp);
  }
}

describe('Renderer', () => {
  describe('constructor', () => {
    it('creates renderer with canvas and camera', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();

      const renderer = createRenderer(canvas, camera);

      expect(renderer).toBeInstanceOf(Renderer);
      expect(renderer.isDestroyed).toBe(false);
      expect(renderer.isPending).toBe(false);
    });

    it('throws if canvas has no 2D context', () => {
      const canvas = {
        getContext: vi.fn().mockReturnValue(null),
      } as unknown as HTMLCanvasElement;
      const camera = new Camera();

      expect(() => createRenderer(canvas, camera)).toThrow(
        'Failed to get 2D rendering context'
      );
    });

    it('accepts custom options', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      const options: RendererOptions = {
        showGrid: false,
        gridSpacing: 100,
        backgroundColor: '#f0f0f0',
        showFps: true,
      };

      const renderer = createRenderer(canvas, camera, options);

      expect(renderer).toBeInstanceOf(Renderer);
    });
  });

  describe('handle sizing (JP-332)', () => {
    afterEach(() => {
      // Restore the device mock, then re-derive so the global budget snapshot
      // returns to the real (jsdom = fine-pointer) value for other tests.
      vi.restoreAllMocks();
      refreshAdaptiveBudget();
    });

    it('scaleHandleSize enlarges the handle on coarse pointers (grab-zone parity)', () => {
      expect(scaleHandleSize(8, 1.6)).toBe(13);
    });

    it('scaleHandleSize leaves the handle unchanged on a fine pointer', () => {
      expect(scaleHandleSize(8, 1)).toBe(8);
    });

    it('defaults the drawn handle to the touch-scaled size on a coarse pointer', () => {
      vi.spyOn(device, 'isTouch').mockReturnValue(true);
      refreshAdaptiveBudget();
      const renderer = createRenderer(createMockCanvas(), new Camera());
      const opts = (renderer as unknown as { options: Required<RendererOptions> }).options;
      expect(opts.handleSize).toBe(13);
    });

    it('keeps the 8px handle on a fine pointer', () => {
      vi.spyOn(device, 'isTouch').mockReturnValue(false);
      refreshAdaptiveBudget();
      const renderer = createRenderer(createMockCanvas(), new Camera());
      const opts = (renderer as unknown as { options: Required<RendererOptions> }).options;
      expect(opts.handleSize).toBe(8);
    });

    it('still honors an explicit handleSize override on touch', () => {
      vi.spyOn(device, 'isTouch').mockReturnValue(true);
      refreshAdaptiveBudget();
      const renderer = createRenderer(createMockCanvas(), new Camera(), { handleSize: 6 });
      const opts = (renderer as unknown as { options: Required<RendererOptions> }).options;
      expect(opts.handleSize).toBe(6);
    });
  });

  describe('requestRender', () => {
    it('schedules a render on next animation frame', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      const renderer = createRenderer(canvas, camera);

      renderer.requestRender();

      expect(renderer.isPending).toBe(true);
      expect(globalThis.requestAnimationFrame).toHaveBeenCalledTimes(1);
    });

    it('coalesces multiple render requests', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      const renderer = createRenderer(canvas, camera);

      renderer.requestRender();
      renderer.requestRender();
      renderer.requestRender();

      expect(globalThis.requestAnimationFrame).toHaveBeenCalledTimes(1);
    });

    it('does not request render if destroyed', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      const renderer = createRenderer(canvas, camera);

      renderer.destroy();
      renderer.requestRender();

      expect(globalThis.requestAnimationFrame).not.toHaveBeenCalled();
    });

    it('draws again when a label’s equation is ready, until it’s destroyed', () => {
      const renderer = createRenderer(createMockCanvas(), new Camera());
      expect(renderer.isPending).toBe(false);
      equationListeners.forEach((tell) => tell());
      expect(renderer.isPending).toBe(true);
      renderer.destroy();
      expect(equationListeners.size).toBe(0);
    });

    it('clears pending state after render executes', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera);

      renderer.requestRender();
      expect(renderer.isPending).toBe(true);

      flushRaf();

      expect(renderer.isPending).toBe(false);
    });
  });

  describe('renderNow', () => {
    it('renders immediately without waiting for animation frame', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera);
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      expect(ctx.fillRect).toHaveBeenCalled();
    });

    it('cancels pending animation frame', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera);

      renderer.requestRender();
      expect(renderer.isPending).toBe(true);

      renderer.renderNow();

      expect(globalThis.cancelAnimationFrame).toHaveBeenCalled();
      expect(renderer.isPending).toBe(false);
    });

    it('does not render if destroyed', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      const renderer = createRenderer(canvas, camera);
      const ctx = getMockContext(canvas);

      renderer.destroy();
      renderer.renderNow();

      expect(ctx.fillRect).not.toHaveBeenCalled();
    });
  });

  describe('render loop', () => {
    it('clears canvas with background color', () => {
      const canvas = createMockCanvas(800, 600);
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, {
        backgroundColor: '#ff0000',
        showGrid: false,
      });
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 800, 600);
    });

    it('applies camera transform', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      expect(ctx.setTransform).toHaveBeenCalled();
    });

    it('saves and restores context around world-space drawing', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      expect(ctx.save).toHaveBeenCalled();
      expect(ctx.restore).toHaveBeenCalled();
    });

    it('skips rendering if canvas has zero size', () => {
      const canvas = createMockCanvas(0, 0);
      const camera = new Camera();
      camera.setViewport(0, 0);
      const renderer = createRenderer(canvas, camera);
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      expect(ctx.fillRect).not.toHaveBeenCalled();
    });
  });

  describe('drawGrid', () => {
    it('draws grid when showGrid is true', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: true });
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      // Grid drawing uses beginPath, moveTo, lineTo, stroke
      expect(ctx.beginPath).toHaveBeenCalled();
      expect(ctx.moveTo).toHaveBeenCalled();
      expect(ctx.lineTo).toHaveBeenCalled();
      expect(ctx.stroke).toHaveBeenCalled();
    });

    it('does not draw grid when showGrid is false', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      // Only save/restore for main loop, no grid-specific drawing
      expect(ctx.beginPath).not.toHaveBeenCalled();
    });
  });

  describe('an Automatic label on its own fill (DSK-30)', () => {
    it("contrasts with the shape's dark fill on a light page, as the export does", () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false, backgroundColor: '#ffffff' });
      const shape = {
        id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
        locked: false, visible: true, fill: '#111827', stroke: null, strokeWidth: 0, cornerRadius: 0,
        label: 'Name', labelColor: 'auto',
      } as unknown as Shape;
      renderer.setShapes({ a: shape }, ['a']);
      const resolve = (renderer as unknown as { resolveAutoFillStroke(s: Shape): Shape & { labelColor?: string } })
        .resolveAutoFillStroke.bind(renderer);
      expect(resolve(shape).labelColor).toBe('#ffffff');
    });

    it("doesn't look behind the shape for a label on its own fill", () => {
      // The look scans the shapes below, and any edit clears the cache, so a
      // look for every new shape's label made each frame of a drag grow with
      // the square of the shapes on screen.
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false, backgroundColor: '#ffffff' });
      const cache = (renderer as unknown as { contrastCache: { resolve: (...args: unknown[]) => string } }).contrastCache;
      const looks = vi.spyOn(cache, 'resolve');
      const resolve = (renderer as unknown as { resolveAutoFillStroke(s: Shape): Shape & { labelColor?: string } })
        .resolveAutoFillStroke.bind(renderer);
      const shape = {
        id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
        locked: false, visible: true, fill: '#111827', stroke: null, strokeWidth: 0, cornerRadius: 0,
        label: 'Name', labelColor: 'auto',
      } as unknown as Shape;
      renderer.setShapes({ a: shape }, ['a']);
      expect(resolve(shape).labelColor).toBe('#ffffff');
      expect(looks).not.toHaveBeenCalled();

      // An Automatic fill needs the look; the label then contrasts with it.
      const autoFill = { ...shape, fill: 'auto' } as unknown as Shape;
      renderer.setShapes({ a: autoFill }, ['a']);
      const out = resolve(autoFill);
      expect(out.fill).toBe('#000000');
      expect(out.labelColor).toBe('#ffffff');
      expect(looks).toHaveBeenCalledTimes(1);
    });

    it('marks an Automatic label for text off the fill, and looks behind only when that text asks', () => {
      // A time event's expression below it, a pin's name: text a shape draws
      // beside itself reads on what's behind the shape, not on its fill.
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false, backgroundColor: '#ffffff' });
      const cache = (renderer as unknown as { contrastCache: { resolve: (...args: unknown[]) => string } }).contrastCache;
      const looks = vi.spyOn(cache, 'resolve');
      const resolve = (renderer as unknown as { resolveAutoFillStroke(s: Shape): Shape & { labelColor?: string } })
        .resolveAutoFillStroke.bind(renderer);
      const shape = {
        id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
        locked: false, visible: true, fill: '#111827', stroke: null, strokeWidth: 0, cornerRadius: 0,
        label: 'Name', labelColor: 'auto',
      } as unknown as Shape;
      renderer.setShapes({ a: shape }, ['a']);
      const out = resolve(shape);
      expect(out.labelColor).toBe('#ffffff');
      const behind = automaticLabelBehind(out);
      expect(behind).toBeDefined();
      expect(looks).not.toHaveBeenCalled();
      expect(behind!()).toBe('#000000');
      expect(behind!()).toBe('#000000');
      expect(looks).toHaveBeenCalledTimes(1);

      // A label colour of its own isn't marked.
      const own = { ...shape, labelColor: '#ff6600' } as unknown as Shape;
      renderer.setShapes({ a: own }, ['a']);
      expect(automaticLabelBehind(resolve(own))).toBeUndefined();
    });
  });

  describe('contrast cache lifecycle', () => {
    function makeRenderer() {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const cache = (
        renderer as unknown as { contrastCache: { clear: () => void } }
      ).contrastCache;
      const clearSpy = vi.spyOn(cache, 'clear');
      return { renderer, camera, clearSpy };
    }

    it('does not clear the contrast cache on camera-only frames', () => {
      const { renderer, camera, clearSpy } = makeRenderer();
      // Stable shape-data + z-order references across the frames below.
      renderer.setShapes({}, []);

      renderer.renderNow();
      const afterFirstFrame = clearSpy.mock.calls.length;

      // Pan only — shape data and z-order references are unchanged, so the
      // resolved AUTO colours must survive (the per-frame-cost regression fix).
      camera.pan(new Vec2(40, 25));
      renderer.renderNow();
      camera.pan(new Vec2(-10, 5));
      renderer.renderNow();

      expect(clearSpy.mock.calls.length).toBe(afterFirstFrame);
    });

    it('clears the contrast cache when shape data changes', () => {
      const { renderer, clearSpy } = makeRenderer();
      renderer.setShapes({}, []);
      renderer.renderNow();
      const afterFirstFrame = clearSpy.mock.calls.length;

      // A new shapes reference (a document mutation) must invalidate the cache.
      renderer.setShapes({}, []);
      renderer.renderNow();

      expect(clearSpy.mock.calls.length).toBe(afterFirstFrame + 1);
    });

    it('clears the contrast cache when only the z-order changes', () => {
      const { renderer, clearSpy } = makeRenderer();
      const shapes = {};
      renderer.setShapes(shapes, ['a', 'b']);
      renderer.renderNow();
      const afterFirstFrame = clearSpy.mock.calls.length;

      // Same shapes object, new shapeOrder array — a z-order edit changes which
      // background is topmost, so AUTO colours must be re-resolved.
      renderer.setShapes(shapes, ['b', 'a']);
      renderer.renderNow();

      expect(clearSpy.mock.calls.length).toBe(afterFirstFrame + 1);
    });
  });

  describe('deferred connector-label overlay (JP-353)', () => {
    /** A canvas whose 2D context records every drawing call (for call-order). */
    function createRecordingCanvas(): {
      canvas: HTMLCanvasElement;
      ctx: { stroke: ReturnType<typeof vi.fn>; fillText: ReturnType<typeof vi.fn> };
    } {
      const ctx = {
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        stroke: vi.fn(),
        fill: vi.fn(),
        closePath: vi.fn(),
        arc: vi.fn(),
        setLineDash: vi.fn(),
        clearRect: vi.fn(),
        fillRect: vi.fn(),
        strokeRect: vi.fn(),
        fillText: vi.fn(),
        strokeText: vi.fn(),
        measureText: vi.fn().mockReturnValue({ width: 40 }),
        translate: vi.fn(),
        rotate: vi.fn(),
        setTransform: vi.fn(),
        transform: vi.fn(),
        canvas: { width: 800, height: 600 },
        globalAlpha: 1,
        strokeStyle: '',
        fillStyle: '',
        lineWidth: 1,
        lineCap: 'butt',
        lineJoin: 'miter',
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
      };
      const canvas = {
        width: 800,
        height: 600,
        getContext: vi.fn().mockReturnValue(ctx),
        getBoundingClientRect: vi.fn().mockReturnValue({ left: 0, top: 0, width: 800, height: 600 }),
      } as unknown as HTMLCanvasElement;
      return { canvas, ctx: ctx as unknown as { stroke: ReturnType<typeof vi.fn>; fillText: ReturnType<typeof vi.fn> } };
    }

    function connector(id: string, label: string, pts: [number, number, number, number]): ConnectorShape {
      const [x, y, x2, y2] = pts;
      return {
        id, type: 'connector', x, y, x2, y2,
        rotation: 0, opacity: 1, locked: false, visible: true,
        fill: null, stroke: '#000000', strokeWidth: 2,
        startShapeId: null, startAnchor: 'center', endShapeId: null, endAnchor: 'center',
        startArrow: false, endArrow: false,
        label,
      } as ConnectorShape;
    }

    it('draws both connector lines before either label, so labels are never buried', () => {
      const { canvas, ctx } = createRecordingCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });

      // Two crossing connectors through the origin, each with a label — without
      // the deferred pass, the second connector's line would paint over the
      // first connector's label.
      const a = connector('a', 'AAA', [-100, 0, 100, 0]);
      const b = connector('b', 'BBB', [0, -100, 0, 100]);
      const shapes: Record<string, Shape> = { a, b };
      renderer.setShapes(shapes, ['a', 'b']);
      renderer.renderNow();

      const strokeOrders = ctx.stroke.mock.invocationCallOrder;
      const labelOrders = ctx.fillText.mock.invocationCallOrder;

      // Both labels were drawn (deferred overlay ran for both connectors).
      expect(ctx.fillText).toHaveBeenCalledWith('AAA', expect.any(Number), expect.any(Number));
      expect(ctx.fillText).toHaveBeenCalledWith('BBB', expect.any(Number), expect.any(Number));

      // Every body line stroke happened before the first label fillText: labels
      // ride on top of all connector lines (JP-353).
      expect(strokeOrders.length).toBeGreaterThan(0);
      expect(labelOrders.length).toBeGreaterThan(0);
      expect(Math.max(...strokeOrders)).toBeLessThan(Math.min(...labelOrders));
    });

    it('render() no longer draws the label inline (it is deferred)', () => {
      const { canvas, ctx } = createRecordingCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });

      // Sanity: connectorHandler exposes the deferred hook.
      expect(typeof connectorHandler.renderOverlay).toBe('function');

      renderer.setShapes({ a: connector('a', 'ONLY', [-50, 0, 50, 0]) }, ['a']);
      renderer.renderNow();

      // The label is still drawn (in the overlay pass) exactly once.
      const onlyCalls = ctx.fillText.mock.calls.filter((c) => c[0] === 'ONLY');
      expect(onlyCalls).toHaveLength(1);
    });
  });

  describe('agent-change highlights (DSK-14)', () => {
    const NOW = Date.parse('2026-12-03T12:00:00Z');

    /** A context that takes any call; records the text drawn. */
    function anyCallCanvas(): { canvas: HTMLCanvasElement; texts: string[] } {
      const texts: string[] = [];
      const state: Record<string | symbol, unknown> = { canvas: { width: 800, height: 600 }, globalAlpha: 1 };
      const ctx = new Proxy(state, {
        get: (target, prop) => {
          if (prop in target) return target[prop];
          if (prop === 'fillText') return (text: unknown) => void texts.push(String(text));
          if (prop === 'measureText') return () => ({ width: 30, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 });
          if (prop === 'then' || typeof prop === 'symbol') return undefined;
          return () => undefined;
        },
        set: (target, prop, value) => {
          target[prop] = value;
          return true;
        },
      });
      const canvas = {
        width: 800,
        height: 600,
        getContext: vi.fn().mockReturnValue(ctx),
        getBoundingClientRect: vi.fn().mockReturnValue({ left: 0, top: 0, width: 800, height: 600 }),
      } as unknown as HTMLCanvasElement;
      return { canvas, texts };
    }

    function rect(id: string, at?: number): Shape {
      return {
        id, type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
        locked: false, visible: true, fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
        ...(at === undefined ? {} : { provenance: { source: 'mcp', at } }),
      } as Shape;
    }

    function setup(options?: RendererOptions) {
      const { canvas, texts } = anyCallCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false, ...options });
      const tags = () => texts.splice(0).filter((t) => t === 'Agent').length;
      return { renderer, tags };
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(NOW);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("tags a shape an agent just changed, until it's seen or selected; not a person's", () => {
      const { renderer, tags } = setup();
      renderer.setShapes({ a: rect('a', NOW - 1000), mine: rect('mine') }, ['a', 'mine']);
      renderer.renderNow();
      expect(tags()).toBe(1);

      renderer.setAgentSeen({ a: NOW - 1000 });
      renderer.renderNow();
      expect(tags()).toBe(0);

      renderer.setAgentSeen({});
      renderer.setSelection(new Set(['a']));
      renderer.renderNow();
      expect(tags()).toBe(0);

      // A later change by the agent, after the one seen, shows again.
      renderer.setSelection(new Set());
      renderer.setAgentSeen({ a: NOW - 1000 });
      renderer.setShapes({ a: rect('a', NOW) }, ['a']);
      renderer.renderNow();
      expect(tags()).toBe(1);
    });

    it("tags a diagram's worth of agent changes once, not every shape", () => {
      const { renderer, tags } = setup();
      const shapes = Object.fromEntries(
        ['a', 'b', 'c', 'd', 'e'].map((id, i) => [id, { ...rect(id, NOW - 2000 + i), x: i * 150 }])
      );
      renderer.setShapes(shapes, Object.keys(shapes));
      renderer.renderNow();
      expect(tags()).toBe(1);
    });

    it('redraws an idle canvas as the highlight fades, and stops once it is gone', () => {
      const { renderer, tags } = setup();
      renderer.setShapes({ a: rect('a', NOW) }, ['a']);
      renderer.renderNow();
      expect(tags()).toBe(1);
      const frames = () => vi.mocked(globalThis.requestAnimationFrame).mock.calls.length;

      vi.advanceTimersByTime(AGENT_FADE_STEP_MS - 1);
      expect(frames()).toBe(0);
      vi.advanceTimersByTime(1);
      expect(frames()).toBe(1);

      // Every step until the window ends, one frame each; the last draws no highlight.
      let drawn = 0;
      for (let step = 1; step <= AGENT_HIGHLIGHT_MS / AGENT_FADE_STEP_MS; step++) {
        flushRaf();
        drawn += tags();
        vi.advanceTimersByTime(AGENT_FADE_STEP_MS);
      }
      expect(drawn).toBe(AGENT_HIGHLIGHT_MS / AGENT_FADE_STEP_MS - 1);
      flushRaf();
      expect(vi.getTimerCount()).toBe(0);
      const before = frames();
      vi.advanceTimersByTime(60 * 60 * 1000);
      expect(frames()).toBe(before);
    });

    it('keeps one fade timer however often it draws, not re-arming it every frame', () => {
      const { renderer } = setup();
      renderer.setShapes({ a: rect('a', NOW), b: rect('b', NOW - 1000) }, ['a', 'b']);
      const arms = vi.spyOn(globalThis, 'setTimeout');
      for (let i = 0; i < 10; i++) renderer.renderNow();
      expect(vi.getTimerCount()).toBe(1);
      expect(arms).toHaveBeenCalledTimes(1);
    });

    it('drops its fade timer when destroyed', () => {
      const { renderer } = setup();
      renderer.setShapes({ a: rect('a', NOW) }, ['a']);
      renderer.renderNow();
      expect(vi.getTimerCount()).toBe(1);
      renderer.destroy();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('draws none, and keeps no timer, when turned off', () => {
      const { renderer, tags } = setup({ showAgentHighlights: false });
      renderer.setShapes({ a: rect('a', NOW) }, ['a']);
      renderer.renderNow();
      expect(tags()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('tool overlay callback', () => {
    it('calls tool overlay callback during render', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const overlayCallback = vi.fn();

      renderer.setToolOverlayCallback(overlayCallback);
      renderer.renderNow();

      expect(overlayCallback).toHaveBeenCalled();
      // Callback receives the 2D context
      expect(overlayCallback.mock.calls[0]?.[0]).toBeDefined();
    });

    it('saves and restores context around tool overlay', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const ctx = getMockContext(canvas);

      renderer.setToolOverlayCallback(() => {});
      renderer.renderNow();

      // save/restore is called multiple times: once for world-space, once for overlay
      expect(ctx.save.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(ctx.restore.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('can clear tool overlay callback', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const overlayCallback = vi.fn();

      renderer.setToolOverlayCallback(overlayCallback);
      renderer.setToolOverlayCallback(null);
      renderer.renderNow();

      expect(overlayCallback).not.toHaveBeenCalled();
    });
  });

  describe('FPS counter', () => {
    it('draws FPS counter when showFps is true', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, {
        showGrid: false,
        showFps: true,
      });
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      expect(ctx.fillText).toHaveBeenCalled();
    });

    it('does not draw FPS counter when showFps is false', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, {
        showGrid: false,
        showFps: false,
      });
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      expect(ctx.fillText).not.toHaveBeenCalled();
    });
  });

  describe('performance metrics', () => {
    it('returns initial metrics', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      const renderer = createRenderer(canvas, camera);

      const metrics = renderer.getMetrics();

      expect(metrics.frameCount).toBe(0);
      expect(metrics.fps).toBe(0);
      expect(metrics.frameTime).toBe(0);
    });

    it('updates frame count after render', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });

      renderer.renderNow();
      renderer.renderNow();
      renderer.renderNow();

      const metrics = renderer.getMetrics();
      expect(metrics.frameCount).toBe(3);
    });

    it('updates frame time after render', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });

      // First render establishes baseline
      renderer.requestRender();
      flushRaf(1000);

      // Second render has measurable frame time
      renderer.requestRender();
      flushRaf(1016.67); // ~60fps frame

      const metrics = renderer.getMetrics();
      expect(metrics.frameTime).toBeCloseTo(16.67, 0);
    });

    it('resets metrics', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });

      renderer.renderNow();
      renderer.renderNow();
      renderer.resetMetrics();

      const metrics = renderer.getMetrics();
      expect(metrics.frameCount).toBe(0);
      expect(metrics.fps).toBe(0);
    });
  });

  describe('setOptions', () => {
    it('updates renderer options', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const ctx = getMockContext(canvas);

      renderer.setOptions({ showGrid: true });
      renderer.renderNow();

      // Grid drawing should now occur
      expect(ctx.beginPath).toHaveBeenCalled();
    });
  });

  describe('setCamera', () => {
    it('updates camera reference', () => {
      const canvas = createMockCanvas();
      const camera1 = new Camera();
      const camera2 = new Camera({ x: 100, y: 100 });
      camera1.setViewport(800, 600);
      camera2.setViewport(800, 600);

      const renderer = createRenderer(canvas, camera1);
      renderer.setCamera(camera2);
      renderer.renderNow();

      // Render completes without error using new camera
      expect(renderer.isDestroyed).toBe(false);
    });
  });

  describe('destroy', () => {
    it('marks renderer as destroyed', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      const renderer = createRenderer(canvas, camera);

      renderer.destroy();

      expect(renderer.isDestroyed).toBe(true);
    });

    it('cancels pending animation frame on destroy', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      const renderer = createRenderer(canvas, camera);

      renderer.requestRender();
      renderer.destroy();

      expect(globalThis.cancelAnimationFrame).toHaveBeenCalled();
      expect(renderer.isPending).toBe(false);
    });

    it('is idempotent', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      const renderer = createRenderer(canvas, camera);

      renderer.destroy();
      renderer.destroy();
      renderer.destroy();

      expect(renderer.isDestroyed).toBe(true);
    });

    it('clears tool overlay callback', () => {
      const canvas = createMockCanvas();
      const camera = new Camera();
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const overlayCallback = vi.fn();

      renderer.setToolOverlayCallback(overlayCallback);
      renderer.destroy();

      // Try to trigger render (should not happen)
      renderer.renderNow();

      expect(overlayCallback).not.toHaveBeenCalled();
    });
  });

  // A read-only canvas can select (to copy), but nothing there resizes or
  // rotates: its selection is drawn as a box, without the handles that say so.
  describe('a selection without handles (read-only)', () => {
    /** A context that takes any call; counts the boxes and circles drawn. */
    function countingCanvas(): { canvas: HTMLCanvasElement; counts: { rect: number; arc: number } } {
      const counts = { rect: 0, arc: 0 };
      const state: Record<string | symbol, unknown> = { canvas: { width: 800, height: 600 }, globalAlpha: 1 };
      const ctx = new Proxy(state, {
        get: (target, prop) => {
          if (prop in target) return target[prop];
          if (prop === 'rect' || prop === 'arc') return () => void (counts[prop] += 1);
          if (prop === 'measureText') return () => ({ width: 30, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 });
          if (prop === 'then' || typeof prop === 'symbol') return undefined;
          return () => undefined;
        },
        set: (target, prop, value) => {
          target[prop] = value;
          return true;
        },
      });
      const canvas = {
        width: 800,
        height: 600,
        getContext: vi.fn().mockReturnValue(ctx),
        getBoundingClientRect: vi.fn().mockReturnValue({ left: 0, top: 0, width: 800, height: 600 }),
      } as unknown as HTMLCanvasElement;
      return { canvas, counts };
    }

    it('draws the selection box, and no resize or rotation handles', () => {
      const { canvas, counts } = countingCanvas();
      const renderer = createRenderer(canvas, new Camera());
      const shape = {
        id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, rotation: 0, opacity: 1,
        locked: false, visible: true, fill: '#ffffff', stroke: '#000000', strokeWidth: 1, cornerRadius: 0,
      } as Shape;
      renderer.setShapes({ a: shape }, ['a']);
      const frame = () => {
        counts.rect = 0;
        counts.arc = 0;
        renderer.renderNow();
        return { ...counts };
      };

      const unselected = frame();
      renderer.setSelection(new Set(['a']));
      const withHandles = frame();
      renderer.setHandlesVisible(false);
      const withoutHandles = frame();

      // The box only: one rectangle more than nothing selected, no circle.
      expect(withoutHandles).toEqual({ rect: unselected.rect + 1, arc: unselected.arc });
      // For contrast: the resize squares and the rotation circle.
      expect(withHandles.rect).toBeGreaterThanOrEqual(withoutHandles.rect + 4);
      expect(withHandles.arc).toBe(withoutHandles.arc + 1);

      renderer.setHandlesVisible(true);
      expect(frame()).toEqual(withHandles);
    });
  });

  describe('camera transform integration', () => {
    it('applies correct transform for zoomed camera', () => {
      const canvas = createMockCanvas();
      const camera = new Camera({ zoom: 2 });
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      // transform (not setTransform) is used for camera to multiply with DPI
      expect(ctx.transform).toHaveBeenCalled();
      const call = ctx.transform.mock.calls[0] as number[] | undefined;
      expect(call).toBeDefined();
      // a (horizontal scale) should be 2
      expect(call![0]).toBe(2);
      // d (vertical scale) should be 2
      expect(call![3]).toBe(2);
    });

    it('applies correct transform for panned camera', () => {
      const canvas = createMockCanvas();
      const camera = new Camera({ x: 100, y: 50 });
      camera.setViewport(800, 600);
      const renderer = createRenderer(canvas, camera, { showGrid: false });
      const ctx = getMockContext(canvas);

      renderer.renderNow();

      // transform (not setTransform) is used for camera to multiply with DPI
      expect(ctx.transform).toHaveBeenCalled();
      const call = ctx.transform.mock.calls[0] as number[] | undefined;
      expect(call).toBeDefined();
      // e (horizontal translation) = centerX + (-camX) * zoom = 400 - 100 = 300
      expect(call![4]).toBe(300);
      // f (vertical translation) = centerY + (-camY) * zoom = 300 - 50 = 250
      expect(call![5]).toBe(250);
    });
  });
});

describe('Renderer fonts (DSK-246)', () => {
  it('redraws, measuring afresh, when a font arrives or the document font changes', () => {
    setCurrentDocumentFont(DEFAULT_DOCUMENT_FONT.css);
    const renderer = createRenderer(createMockCanvas(), new Camera());
    const requestRender = vi.spyOn(renderer, 'requestRender').mockImplementation(() => {});
    let measured = 0;
    const ctx = { font: '', measureText: () => { measured++; return { width: 1 } as TextMetrics; } } as unknown as CanvasRenderingContext2D;

    measureWith(ctx, 'width', 12, 'Inter, sans-serif');
    measureWith(ctx, 'width', 12, 'Inter, sans-serif');
    expect(measured, 'cached').toBe(1);

    notifyFontLoad();
    expect(requestRender).toHaveBeenCalledTimes(1);
    measureWith(ctx, 'width', 12, 'Inter, sans-serif');
    expect(measured, 'measured again after the font arrived').toBe(2);

    setCurrentDocumentFont("'Source Serif 4', serif");
    expect(requestRender).toHaveBeenCalledTimes(2);

    renderer.destroy();
    notifyFontLoad();
    expect(requestRender, 'not after destroy').toHaveBeenCalledTimes(2);
    setCurrentDocumentFont(DEFAULT_DOCUMENT_FONT.css);
  });
});
