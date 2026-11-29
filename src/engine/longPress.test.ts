/**
 * A press and hold opens the canvas's menu on a touch screen (DSK-287), which
 * never sends `contextmenu` for it. The input layer detects the hold; the
 * engine then abandons the press's own gesture, so lifting the finger doesn't
 * click away the selection the menu acts on.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { InputHandler, LONG_PRESS_MS, type NormalizedPointerEvent } from './InputHandler';
import { Camera } from './Camera';
import { ToolManager } from './ToolManager';
import { SelectTool } from './tools/SelectTool';
import type { ToolContext } from './tools/Tool';
import { HitTester } from './HitTester';
import { SpatialIndex } from './SpatialIndex';
import { Vec2 } from '../math/Vec2';
import { useDocumentStore } from '../store/documentStore';
import { useSessionStore } from '../store/sessionStore';
import type { RectangleShape, Shape } from '../shapes/Shape';
import '../shapes/Rectangle';

/** A canvas that records its listeners, as InputHandler.test does. */
function mockCanvas() {
  const listeners: Record<string, EventListener[]> = {};
  const canvas = {
    addEventListener: vi.fn((type: string, l: EventListener) => (listeners[type] ??= []).push(l)),
    removeEventListener: vi.fn(),
    setPointerCapture: vi.fn(),
    releasePointerCapture: vi.fn(),
    focus: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {} }),
    fire: (type: string, init: PointerEventInit) =>
      (listeners[type] ?? []).forEach((l) =>
        l(new PointerEvent(type, { pointerId: 1, isPrimary: true, button: 0, pointerType: 'touch', bubbles: true, cancelable: true, ...init })),
      ),
  };
  return canvas;
}

describe('holding a finger on the canvas', () => {
  let canvas: ReturnType<typeof mockCanvas>;
  let onPointer: Mock<(a0: NormalizedPointerEvent) => void>;
  let onLongPress: Mock<(a0: number, a1: number) => boolean>;
  let handler: InputHandler;

  beforeEach(() => {
    vi.useFakeTimers();
    canvas = mockCanvas();
    const camera = new Camera();
    camera.setViewport(800, 600);
    onPointer = vi.fn<(a0: NormalizedPointerEvent) => void>();
    onLongPress = vi.fn<(a0: number, a1: number) => boolean>(() => true);
    handler = new InputHandler(canvas as unknown as HTMLCanvasElement, camera, onPointer, vi.fn(), vi.fn(), onLongPress);
  });

  afterEach(() => {
    handler.destroy();
    vi.useRealTimers();
  });

  const types = () => onPointer.mock.calls.map(([e]) => e.type);

  it('calls back after half a second with where the finger is, and swallows the rest of the press', () => {
    canvas.fire('pointerdown', { clientX: 120, clientY: 90 });
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(onLongPress).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onLongPress).toHaveBeenCalledWith(120, 90);
    canvas.fire('pointermove', { clientX: 160, clientY: 120 });
    canvas.fire('pointerup', { clientX: 160, clientY: 120 });
    expect(types()).toEqual(['down']);
    // The next press is an ordinary one.
    canvas.fire('pointerdown', { clientX: 10, clientY: 10 });
    canvas.fire('pointerup', { clientX: 10, clientY: 10 });
    expect(types()).toEqual(['down', 'down', 'up']);
  });

  it('tolerates a tremor, but not a move, an early lift, a second finger or a mouse', () => {
    canvas.fire('pointerdown', { clientX: 100, clientY: 100 });
    canvas.fire('pointermove', { clientX: 103, clientY: 102 });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(onLongPress).toHaveBeenCalledTimes(1);
    canvas.fire('pointerup', {});

    canvas.fire('pointerdown', { clientX: 100, clientY: 100 });
    canvas.fire('pointermove', { clientX: 106, clientY: 100 });
    vi.advanceTimersByTime(LONG_PRESS_MS);

    canvas.fire('pointerup', {});
    canvas.fire('pointerdown', { clientX: 100, clientY: 100 });
    vi.advanceTimersByTime(LONG_PRESS_MS / 2);
    canvas.fire('pointerup', {});
    vi.advanceTimersByTime(LONG_PRESS_MS);

    canvas.fire('pointerdown', { clientX: 100, clientY: 100 });
    canvas.fire('pointerdown', { clientX: 300, clientY: 300, pointerId: 2, isPrimary: false });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    canvas.fire('pointerup', { pointerId: 2 });
    canvas.fire('pointerup', {});

    canvas.fire('pointerdown', { clientX: 100, clientY: 100, pointerType: 'mouse' });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    canvas.fire('pointerup', { pointerType: 'mouse' });

    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it('lets a press the callback declines carry on as usual', () => {
    onLongPress.mockReturnValue(false);
    canvas.fire('pointerdown', { clientX: 100, clientY: 100 });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    canvas.fire('pointerup', { clientX: 100, clientY: 100 });
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(types()).toEqual(['down', 'up']);
  });
});

describe('abandoning the press’s own gesture', () => {
  function rect(id: string, x: number): RectangleShape {
    return {
      id, type: 'rectangle', x, y: 100, width: 100, height: 60, rotation: 0, opacity: 1, locked: false, visible: true,
      fill: '#4a90d9', stroke: '#2c5282', strokeWidth: 2, cornerRadius: 0,
    };
  }

  function harness(): ToolContext {
    const index = new SpatialIndex();
    index.rebuild(Object.values(useDocumentStore.getState().shapes));
    const docs = () => useDocumentStore.getState();
    const session = () => useSessionStore.getState();
    return {
      camera: { x: 0, y: 0, zoom: 1, screenWidth: 800, screenHeight: 600, worldToScreen: (p: Vec2) => p, screenToWorld: (p: Vec2) => p, pan: () => {} },
      hitTester: new HitTester(index),
      spatialIndex: index,
      getShapes: () => docs().shapes,
      getShapeOrder: () => docs().shapeOrder,
      getSelectedIds: () => [...session().selectedIds],
      getSelectedShapes: () => [...session().selectedIds].map((id) => docs().shapes[id]).filter(Boolean),
      select: (ids: string[]) => session().select(ids),
      addToSelection: (ids: string[]) => session().addToSelection(ids),
      removeFromSelection: (ids: string[]) => session().removeFromSelection(ids),
      clearSelection: () => session().clearSelection(),
      addShape: (shape: Shape) => docs().addShape(shape),
      updateShape: (id: string, updates: Partial<Shape>) => docs().updateShape(id, updates),
      updateShapes: (updates: Array<{ id: string; updates: Partial<Shape> }>) => docs().updateShapes(updates),
      replaceShape: (shape: Shape) => docs().replaceShape(shape),
      deleteShape: (id: string) => docs().deleteShape(id),
      deleteShapes: (ids: string[]) => docs().deleteShapes(ids),
      setCursor: () => {},
      setIsInteracting: () => {},
      setActiveTool: () => {},
      startTextEdit: () => {},
      openFileViewer: () => {},
      getSnapSettings: () => ({ enabled: false, snapToGrid: false, snapToShapes: false, gridSpacing: 20 }),
      setSnapGuides: () => {},
      clearSnapGuides: () => {},
      requestRender: () => {},
      pushHistory: () => {},
      markHistory: () => ({ kind: 'none' }),
      rollbackHistory: () => {},
    } as unknown as ToolContext;
  }

  const press = (type: 'down' | 'up', x: number, y: number) =>
    ({
      type, screenPoint: new Vec2(x, y), worldPoint: new Vec2(x, y), button: 'left',
      modifiers: { shift: false, ctrl: false, alt: false, meta: false }, pressure: 0.5, pointerId: 1, isPrimary: true,
    }) as unknown as NormalizedPointerEvent;

  beforeEach(() => {
    useDocumentStore.getState().clear();
    useDocumentStore.getState().addShape(rect('A', 100));
    useSessionStore.getState().select(['A']);
  });

  it('keeps the selection when the hold abandons a press on empty canvas; a tap there clears it', () => {
    const manager = new ToolManager(harness());
    manager.register(new SelectTool());
    manager.setActiveTool('select');

    manager.handlePointerEvent(press('down', 600, 400));
    manager.cancelGesture();
    manager.handlePointerEvent(press('up', 600, 400));
    expect([...useSessionStore.getState().selectedIds]).toEqual(['A']);
    expect(manager.getActiveToolType()).toBe('select');

    manager.handlePointerEvent(press('down', 600, 400));
    manager.handlePointerEvent(press('up', 600, 400));
    expect(useSessionStore.getState().selectedIds.size).toBe(0);
  });
});
